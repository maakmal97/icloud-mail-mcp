// Minimal, read-only IMAP4rev1 client for Cloudflare Workers.
//
// Read-only by construction:
//  - mailboxes are opened with EXAMINE (never SELECT), so the server keeps
//    them read-only for the whole session;
//  - message bodies are fetched with BODY.PEEK, so the \Seen flag is never set;
//  - send() refuses any command that is not on READ_ONLY_COMMANDS, so a future
//    edit cannot add STORE, COPY, MOVE, EXPUNGE, APPEND or DELETE by accident.

export interface Transport {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void> | void;
}

/** A parsed IMAP value: atom/number (string), quoted string, literal bytes, list, or NIL. */
export type ImapValue = string | Uint8Array | ImapValue[] | null;

export interface UntaggedResponse {
  /** The raw first line, for logging-free debugging and simple prefix checks. */
  text: string;
  /** Tokens of the whole response, literals included in place. */
  tokens: ImapValue[];
}

export class ImapError extends Error {}

const READ_ONLY_COMMANDS = new Set([
  "CAPABILITY",
  "NOOP",
  "LOGIN",
  "LOGOUT",
  "LIST",
  "EXAMINE",
  "FETCH",
  "UID SEARCH",
  "UID FETCH",
]);

const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

export class ImapClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf = new Uint8Array(0);
  private tagCounter = 0;
  private closed = false;

  constructor(private transport: Transport) {
    this.reader = transport.readable.getReader();
    this.writer = transport.writable.getWriter();
  }

  /** Reads the server greeting. Must be called once, first. */
  async greeting(): Promise<string> {
    const line = latin1.decode(await this.readLine());
    if (!line.startsWith("* OK") && !line.startsWith("* PREAUTH")) {
      throw new ImapError(`Unexpected IMAP greeting: ${line.slice(0, 80)}`);
    }
    return line;
  }

  async login(user: string, password: string): Promise<void> {
    try {
      await this.command(["LOGIN", " ", quote(user), " ", quote(password)], "LOGIN");
    } catch (err) {
      // Never echo the command (it holds the password); keep only the server's reason.
      const reason = err instanceof Error ? err.message : String(err);
      throw new ImapError(`iCloud sign-in failed: ${reason}`);
    }
  }

  async logout(): Promise<void> {
    if (this.closed) return;
    try {
      await this.command(["LOGOUT"], "LOGOUT");
    } catch {
      /* ignore */
    }
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.transport.close();
    } catch {
      /* ignore */
    }
  }

  /**
   * Sends one command and returns its untagged responses.
   * `parts` are joined; a Uint8Array part is sent as a synchronising literal.
   * `verb` must be on the read-only allow-list.
   */
  async command(parts: (string | Uint8Array)[], verb: string): Promise<UntaggedResponse[]> {
    if (!READ_ONLY_COMMANDS.has(verb)) {
      throw new ImapError(`Refusing non read-only IMAP command: ${verb}`);
    }
    const first = parts[0];
    if (typeof first !== "string" || !first.toUpperCase().startsWith(verb)) {
      throw new ImapError(`Command does not start with its declared verb: ${verb}`);
    }
    if (verb === "UID FETCH" || verb === "FETCH") {
      const text = parts.filter((p) => typeof p === "string").join("").toUpperCase();
      // Only PEEK fetches of bodies are allowed; plain BODY[...] or RFC822 would set \Seen.
      if (/\bBODY\[/.test(text) || /\bRFC822(?!\.SIZE)\b/.test(text)) {
        throw new ImapError("Refusing a FETCH that could mark messages as read");
      }
    }

    const tag = `A${String(++this.tagCounter).padStart(4, "0")}`;
    await this.write(encoder.encode(`${tag} `));
    for (const part of parts) {
      if (typeof part === "string") {
        await this.write(encoder.encode(part));
      } else {
        await this.write(encoder.encode(`{${part.byteLength}}\r\n`));
        const cont = await this.readResponse(tag, true);
        if (cont.kind !== "continue") throw new ImapError("Server refused literal");
        await this.write(part);
      }
    }
    await this.write(encoder.encode("\r\n"));

    const untagged: UntaggedResponse[] = [];
    for (;;) {
      const resp = await this.readResponse(tag, false);
      if (resp.kind === "untagged") untagged.push(resp.response);
      else if (resp.kind === "tagged") {
        if (resp.status !== "OK") throw new ImapError(`${resp.status} ${resp.text}`.trim());
        return untagged;
      }
    }
  }

  // ---- wire handling ------------------------------------------------------

  private async write(bytes: Uint8Array) {
    await this.writer.write(bytes);
  }

  private async fill(): Promise<void> {
    const { value, done } = await this.reader.read();
    if (done) throw new ImapError("IMAP connection closed by server");
    if (value && value.byteLength) {
      const merged = new Uint8Array(this.buf.byteLength + value.byteLength);
      merged.set(this.buf, 0);
      merged.set(value, this.buf.byteLength);
      this.buf = merged;
    }
  }

  /** Reads one CRLF-terminated line, without the CRLF. */
  private async readLine(): Promise<Uint8Array> {
    for (;;) {
      const idx = indexOfCrlf(this.buf);
      if (idx >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 2);
        return line;
      }
      if (this.buf.byteLength > 1_000_000) throw new ImapError("IMAP line too long");
      await this.fill();
    }
  }

  private async readBytes(n: number): Promise<Uint8Array> {
    // Filled in place: growing one buffer per network chunk would copy a large message over and over.
    const out = new Uint8Array(n);
    let have = Math.min(n, this.buf.byteLength);
    out.set(this.buf.subarray(0, have));
    this.buf = this.buf.slice(have);
    while (have < n) {
      const { value, done } = await this.reader.read();
      if (done) throw new ImapError("IMAP connection closed by server");
      if (!value) continue;
      const take = Math.min(n - have, value.byteLength);
      out.set(value.subarray(0, take), have);
      have += take;
      if (take < value.byteLength) this.buf = value.slice(take);
    }
    return out;
  }

  /**
   * Reads one full response (a line plus any literals it announces).
   */
  private async readResponse(
    tag: string,
    expectContinue: boolean,
  ): Promise<
    | { kind: "untagged"; response: UntaggedResponse }
    | { kind: "tagged"; status: string; text: string }
    | { kind: "continue" }
  > {
    // Collect segments: text pieces and literal byte arrays, in order.
    const segments: (string | Uint8Array)[] = [];
    let firstLine = "";
    for (;;) {
      const line = latin1.decode(await this.readLine());
      if (!segments.length) firstLine = line;
      const m = /\{(\d+)\+?\}$/.exec(line);
      if (m) {
        segments.push(line.slice(0, m.index));
        segments.push(await this.readBytes(Number(m[1])));
        continue;
      }
      segments.push(line);
      break;
    }

    if (firstLine.startsWith("+")) {
      if (expectContinue) return { kind: "continue" };
      throw new ImapError("Unexpected continuation from server");
    }
    if (firstLine.startsWith(`${tag} `)) {
      const rest = firstLine.slice(tag.length + 1);
      const sp = rest.indexOf(" ");
      const status = (sp < 0 ? rest : rest.slice(0, sp)).toUpperCase();
      return { kind: "tagged", status, text: sp < 0 ? "" : rest.slice(sp + 1) };
    }
    if (firstLine.startsWith("* ")) {
      const tokens = tokenize(segments, 2);
      return { kind: "untagged", response: { text: firstLine, tokens } };
    }
    if (expectContinue) {
      // A tagged failure while we waited for "+".
      throw new ImapError(`Server refused command: ${firstLine.slice(0, 120)}`);
    }
    throw new ImapError(`Unexpected IMAP line: ${firstLine.slice(0, 80)}`);
  }
}

// ---- tokenizer --------------------------------------------------------------

/**
 * Tokenizes a response made of text segments with literals between them.
 * `skip` drops leading characters of the first segment (e.g. "* ").
 */
export function tokenize(segments: (string | Uint8Array)[], skip = 0): ImapValue[] {
  // Flatten into a char stream where a literal is a single special marker.
  type Item = { ch: string } | { lit: Uint8Array };
  const items: Item[] = [];
  segments.forEach((seg, i) => {
    if (typeof seg === "string") {
      const s = i === 0 ? seg.slice(skip) : seg;
      for (const ch of s) items.push({ ch });
    } else items.push({ lit: seg });
  });

  let pos = 0;
  const peek = () => items[pos];
  const isCh = (it: Item | undefined, c?: string): it is { ch: string } =>
    !!it && "ch" in it && (c === undefined || it.ch === c);

  function parseList(close: string | null): ImapValue[] {
    const out: ImapValue[] = [];
    while (pos < items.length) {
      const it = peek();
      if (isCh(it, " ")) {
        pos++;
        continue;
      }
      if (close && isCh(it, close)) {
        pos++;
        return out;
      }
      if ("lit" in it!) {
        out.push((it as { lit: Uint8Array }).lit);
        pos++;
        continue;
      }
      const c = (it as { ch: string }).ch;
      if (c === "(") {
        pos++;
        out.push(parseList(")"));
      } else if (c === '"') {
        pos++;
        let s = "";
        while (pos < items.length) {
          const x = peek();
          pos++;
          if (!isCh(x)) continue;
          if (x.ch === "\\") {
            const nx = peek();
            pos++;
            if (isCh(nx)) s += nx.ch;
            continue;
          }
          if (x.ch === '"') break;
          s += x.ch;
        }
        out.push(s);
      } else {
        // Atom. Square brackets (BODY[HEADER.FIELDS (A B)]) and a partial
        // <n> suffix are swallowed into the atom.
        let s = "";
        let depth = 0;
        while (pos < items.length) {
          const x = peek();
          if (!isCh(x)) break;
          if (depth === 0 && (x.ch === " " || x.ch === "(" || x.ch === ")")) break;
          if (x.ch === "[") depth++;
          if (x.ch === "]") depth = Math.max(0, depth - 1);
          s += x.ch;
          pos++;
        }
        if (!s) {
          pos++;
          continue;
        }
        out.push(s.toUpperCase() === "NIL" ? null : s);
      }
    }
    return out;
  }

  return parseList(null);
}

// ---- helpers ----------------------------------------------------------------

function indexOfCrlf(buf: Uint8Array): number {
  for (let i = 0; i + 1 < buf.byteLength; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

/** Quotes an ASCII string for IMAP. Throws on characters that need a literal. */
export function quote(s: string): string {
  if (/[\r\n\0]/.test(s)) throw new ImapError("Invalid character in IMAP string");
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** Returns an IMAP string argument: quoted if ASCII, else a literal. */
export function astring(s: string): string | Uint8Array {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return quote(s);
  return encoder.encode(s);
}

export function asText(v: ImapValue | undefined): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  return "";
}
