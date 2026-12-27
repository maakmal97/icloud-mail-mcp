// Minimal IMAP4rev1 client for Cloudflare Workers.
//
// A session is read-only unless it is opened for writing:
//  - mailboxes are opened with EXAMINE (never SELECT), so the server keeps
//    them read-only for the whole session;
//  - message bodies are fetched with BODY.PEEK, so the \Seen flag is never set;
//  - command() refuses anything that is not on READ_ONLY_COMMANDS.
//
// A write session adds WRITE_COMMANDS and nothing else. Mail is never deleted for good:
// DELETE and plain EXPUNGE are always refused, and a message may only be removed from a
// folder after the server has confirmed a copy of it in another one (see guardWrite).

import { provider } from "./provider";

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
  "STATUS",
  "ID",
]);

const WRITE_COMMANDS = new Set(["SELECT", "UID STORE", "UID MOVE", "UID COPY", "UID EXPUNGE", "APPEND", "CREATE"]);

/** Only these flags may be set or cleared; \Deleted only ever set, and only as guardWrite allows. */
const SAFE_STORE = /^UID STORE [\d,]+ (?:[+-]FLAGS\.SILENT \((?:\\Seen|\\Flagged|\\Answered|\$Forwarded)\)|\+FLAGS\.SILENT \(\\Deleted\))$/;

const uidSetOf = (text: string) => /^UID [A-Z]+ ([\d,]+)/i.exec(text)?.[1] ?? "";

const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

export class ImapClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  /** How much of `buf` has been read already. */
  private at = 0;
  private tagCounter = 0;
  private closed = false;
  /** The uids last copied out of the open folder: the only ones that may be removed from it. */
  private copied: string | null = null;

  constructor(
    private transport: Transport,
    private mode: "read" | "write" = "read",
  ) {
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
      const help = provider.signInHelp && /AUTHENTICATIONFAILED|invalid credentials/i.test(reason) ? `. ${provider.signInHelp}` : /\[LIMIT\]|rate limit/i.test(reason) ? ". Too many sign-ins in a short time: wait several minutes, then make one call at a time." : "";
      throw new ImapError(`${provider.title.replace(" Mail", "")} sign-in failed: ${reason}${help}`);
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
   * `verb` must be on the allow-list for this session.
   */
  async command(parts: (string | Uint8Array)[], verb: string): Promise<UntaggedResponse[]> {
    return (await this.run(parts, verb)).untagged;
  }

  /** As command(), with the text of the server's final OK, which carries the new uids of moved mail. */
  async run(parts: (string | Uint8Array)[], verb: string): Promise<{ untagged: UntaggedResponse[]; ok: string }> {
    const writes = WRITE_COMMANDS.has(verb);
    if (!READ_ONLY_COMMANDS.has(verb) && !(writes && this.mode === "write")) {
      throw new ImapError(`Refusing ${writes ? "to change mail in a read-only session" : "IMAP command"}: ${verb}`);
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
    if (writes) this.guardWrite(parts.filter((p) => typeof p === "string").join(""), verb);
    const untagged: UntaggedResponse[] = [];

    const tag = `A${String(++this.tagCounter).padStart(4, "0")}`;
    await this.write(encoder.encode(`${tag} `));
    for (const part of parts) {
      if (typeof part === "string") {
        await this.write(encoder.encode(part));
      } else {
        await this.write(encoder.encode(`{${part.byteLength}}\r\n`));
        for (;;) {
          const cont = await this.readResponse(tag, true);
          if (cont.kind === "continue") break;
          if (cont.kind === "tagged") throw new ImapError(`${cont.status} ${cont.text}`.trim());
          untagged.push(cont.response);
        }
        await this.write(part);
      }
    }
    await this.write(encoder.encode("\r\n"));

    for (;;) {
      const resp = await this.readResponse(tag, false);
      if (resp.kind === "untagged") untagged.push(resp.response);
      else if (resp.kind === "tagged") {
        if (resp.status !== "OK") throw new ImapError(`${resp.status} ${resp.text}`.trim());
        if (verb === "UID COPY") this.copied = uidSetOf(first);
        else if (verb === "SELECT" || verb === "EXAMINE") this.copied = null;
        return { untagged, ok: resp.text };
      }
    }
  }

  /** Refuses any write that could lose mail. */
  private guardWrite(text: string, verb: string): void {
    const removes = /\\Deleted/i.test(text) || verb === "UID EXPUNGE";
    if (removes && (this.copied === null || this.copied !== uidSetOf(text))) {
      throw new ImapError("Refusing to remove mail that has not been copied first");
    }
    if (verb === "UID STORE" && !SAFE_STORE.test(text)) {
      throw new ImapError("Refusing an unexpected change of flags");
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
      const rest = this.buf.subarray(this.at);
      const merged = new Uint8Array(rest.byteLength + value.byteLength);
      merged.set(rest, 0);
      merged.set(value, rest.byteLength);
      this.buf = merged;
      this.at = 0;
    }
  }

  /** Reads one CRLF-terminated line, without the CRLF. */
  private async readLine(): Promise<Uint8Array> {
    for (let looked = 0; ; ) {
      const idx = indexOfCrlf(this.buf, this.at + looked);
      if (idx >= 0) {
        const line = this.buf.subarray(this.at, idx);
        this.at = idx + 2;
        return line;
      }
      const have = this.buf.byteLength - this.at;
      if (have > 1_000_000) throw new ImapError("IMAP line too long");
      looked = Math.max(0, have - 1);
      await this.fill();
    }
  }

  private async readBytes(n: number): Promise<Uint8Array> {
    // Filled in place: growing one buffer per network chunk would copy a large message over and over.
    const out = new Uint8Array(n);
    let have = Math.min(n, this.buf.byteLength - this.at);
    out.set(this.buf.subarray(this.at, this.at + have));
    this.at += have;
    while (have < n) {
      const { value, done } = await this.reader.read();
      if (done) throw new ImapError("IMAP connection closed by server");
      if (!value) continue;
      const take = Math.min(n - have, value.byteLength);
      out.set(value.subarray(0, take), have);
      have += take;
      if (take < value.byteLength) {
        this.buf = value;
        this.at = take;
      }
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
  // `seg` and `pos` are the place reached; a literal is a segment of its own.
  let seg = 0;
  let pos = skip;

  function parseList(nested: boolean): ImapValue[] {
    const out: ImapValue[] = [];
    while (seg < segments.length) {
      const s = segments[seg];
      if (typeof s !== "string") {
        out.push(s);
        seg++;
        pos = 0;
        continue;
      }
      if (pos >= s.length) {
        seg++;
        pos = 0;
        continue;
      }
      const c = s[pos];
      if (c === " ") pos++;
      else if (c === "(") {
        pos++;
        out.push(parseList(true));
      } else if (c === ")") {
        pos++;
        if (nested) return out;
      } else if (c === '"') {
        pos++;
        let text = "";
        let from = pos;
        while (pos < s.length && s[pos] !== '"') {
          if (s[pos] === "\\") {
            text += s.slice(from, pos);
            from = ++pos;
          }
          pos++;
        }
        out.push(text + s.slice(from, pos));
        pos++;
      } else {
        // Atom. Square brackets (BODY[HEADER.FIELDS (A B)]) and a partial
        // <n> suffix are swallowed into the atom.
        const from = pos;
        let depth = 0;
        for (; pos < s.length; pos++) {
          const x = s[pos];
          if (depth === 0 && (x === " " || x === "(" || x === ")")) break;
          if (x === "[") depth++;
          else if (x === "]") depth = Math.max(0, depth - 1);
        }
        const atom = s.slice(from, pos);
        out.push(atom.toUpperCase() === "NIL" ? null : atom);
      }
    }
    return out;
  }

  return parseList(false);
}

// ---- helpers ----------------------------------------------------------------

function indexOfCrlf(buf: Uint8Array, from: number): number {
  for (let i = buf.indexOf(13, from); i >= 0; i = buf.indexOf(13, i + 1)) {
    if (buf[i + 1] === 10) return i;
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
