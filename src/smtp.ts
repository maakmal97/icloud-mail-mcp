// Sending one message through the mail service's SMTP server (port 587, STARTTLS).
import type { Transport } from "./imap";
import { provider } from "./provider";

export interface SmtpTransport extends Transport {
  /** Upgrades the connection to TLS. Absent only for the local test server. */
  startTls?: () => Transport;
}

export interface SmtpConfig {
  user: string;
  password: string;
  connect: () => SmtpTransport;
  timeoutMs?: number;
}

export class SmtpError extends Error {
  /** True when the message had been handed over and the answer never came. */
  constructor(message: string, readonly maybeSent = false) {
    super(message);
  }
}

const encoder = new TextEncoder();
const b64 = (s: string) => btoa(String.fromCharCode(...encoder.encode(s)));

class Wire {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private decoder = new TextDecoder();
  private buf = "";

  constructor(t: Transport) {
    this.reader = t.readable.getReader();
    this.writer = t.writable.getWriter();
  }

  send(data: string | Uint8Array): Promise<void> {
    return this.writer.write(typeof data === "string" ? encoder.encode(data) : data);
  }

  /** One reply, which may run over several lines. */
  async reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const at = this.buf.indexOf("\n");
      if (at < 0) {
        const { value, done } = await this.reader.read();
        if (done) throw new SmtpError("the connection was closed");
        this.buf += this.decoder.decode(value, { stream: true });
        if (this.buf.length > 100_000) throw new SmtpError("the reply was too long");
        continue;
      }
      const line = this.buf.slice(0, at).replace(/\r$/, "");
      this.buf = this.buf.slice(at + 1);
      lines.push(line.slice(4));
      if (!/^\d{3}-/.test(line)) return { code: Number(line.slice(0, 3)) || 0, text: lines.join(" ") };
    }
  }

  async ask(line: string, want: number, what: string): Promise<string> {
    await this.send(`${line}\r\n`);
    const r = await this.reply();
    // Never echo the line itself: one of them holds the password.
    if (r.code !== want) throw new SmtpError(`${what}: ${r.code} ${r.text}`);
    return r.text;
  }

  /** Lets go of the streams, refusing to carry on if the server spoke out of turn before TLS. */
  release(): void {
    if (this.buf) throw new SmtpError("unexpected data before encryption");
    this.reader.releaseLock();
    this.writer.releaseLock();
  }
}

/** CRLF line ends, and a second dot before any line that starts with one. */
export function dotStuff(raw: Uint8Array): Uint8Array {
  // Counted first, so the copy is as long as the answer: twice the message is too much to hold for a large one.
  let size = 3;
  let lineStart = true;
  for (let i = 0; i < raw.byteLength; i++) {
    const b = raw[i];
    if (b === 13 || b === 10) {
      if (b === 13 && raw[i + 1] === 10) i++;
      size += 2;
      lineStart = true;
    } else {
      size += lineStart && b === 46 ? 2 : 1;
      lineStart = false;
    }
  }
  if (!lineStart) size += 2;
  const out = new Uint8Array(size);
  let n = 0;
  lineStart = true;
  for (let i = 0; i < raw.byteLength; i++) {
    const b = raw[i];
    if (b === 13) {
      if (raw[i + 1] === 10) i++;
      out[n++] = 13;
      out[n++] = 10;
      lineStart = true;
      continue;
    }
    if (b === 10) {
      out[n++] = 13;
      out[n++] = 10;
      lineStart = true;
      continue;
    }
    if (lineStart && b === 46) out[n++] = 46;
    out[n++] = b;
    lineStart = false;
  }
  if (!lineStart) {
    out[n++] = 13;
    out[n++] = 10;
  }
  out.set([46, 13, 10], n);
  return out;
}

/** Sends to every recipient or to none. */
export async function sendMail(cfg: SmtpConfig, from: string, recipients: string[], raw: Uint8Array): Promise<void> {
  const plain = cfg.connect();
  let live: Transport = plain;
  let handedOver = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const talk = async () => {
    let wire = new Wire(plain);
    const hello = await wire.reply();
    if (hello.code !== 220) throw new SmtpError(`greeting: ${hello.code} ${hello.text}`);
    await wire.ask(`EHLO ${provider.id}-mail-mcp`, 250, "hello");
    if (plain.startTls) {
      // The password is only ever sent once the connection is encrypted.
      await wire.ask("STARTTLS", 220, "encryption");
      wire.release();
      live = plain.startTls();
      wire = new Wire(live);
      await wire.ask(`EHLO ${provider.id}-mail-mcp`, 250, "hello");
    }
    await wire.ask(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.password}`)}`, 235, "sign-in");
    await wire.ask(`MAIL FROM:<${from}>`, 250, "sender refused");
    for (const to of recipients) await wire.ask(`RCPT TO:<${to}>`, 250, `recipient ${to} refused`);
    await wire.ask("DATA", 354, "message refused");
    const data = dotStuff(raw);
    // Without its last line the message is incomplete, so until that is written nothing can be sent.
    await wire.send(data.subarray(0, data.byteLength - 3));
    handedOver = true;
    await wire.send(data.subarray(data.byteLength - 3));
    const done = await wire.reply();
    handedOver = false;
    if (done.code !== 250) throw new SmtpError(`message refused: ${done.code} ${done.text}`);
    void wire.send("QUIT\r\n").catch(() => {});
  };
  try {
    await Promise.race([
      talk(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SmtpError(`${provider.title} took too long to answer`)), cfg.timeoutMs ?? 60_000);
      }),
    ]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // The copy in Sent is written after a send that answered, so here only a service that files sent mail itself has one.
    const next = provider.mayFileSent
      ? "It may have been sent: check with the recipient or your Sent folder before sending it again."
      : "It may have been sent. No copy was saved in Sent, so Sent cannot tell you: ask the recipient before sending it again.";
    throw handedOver
      ? new SmtpError(`The connection failed just as the message was handed over (${why}). ${next}`, true)
      : new SmtpError(`Not sent. ${why}`);
  } finally {
    clearTimeout(timer);
    try {
      await live.close();
    } catch {
      /* ignore */
    }
  }
}
