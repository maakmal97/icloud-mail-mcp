// High-level, read-only mail operations on top of the IMAP client.
import PostalMime, { type Email } from "postal-mime";
import { ImapClient, ImapError, type ImapValue, type Transport, astring, asText } from "./imap";
import { type AttachmentKind, attachmentText, kindOf } from "./attachments";
import { htmlToText, pageOf, shortenLinks, structuredData, tidy } from "./text";
import { decodeMailbox, encodeMailbox } from "./utf7";

export interface MailConfig {
  user: string;
  password: string;
  connect: () => Transport;
  timeoutMs?: number;
}

export interface MailboxInfo {
  name: string;
  special_use?: string;
}

export interface MessageSummary {
  mailbox: string;
  uid: number;
  date: string | null;
  from: string;
  to: string;
  subject: string;
  unread: boolean;
  size_bytes: number | null;
}

export interface MessageDetail extends MessageSummary {
  cc: string;
  reply_to: string;
  message_id: string | null;
  body: string;
  body_format: "text" | "html-converted" | "html" | "none";
  body_total_chars: number;
  /** Pass as `offset` to read on, or null when the whole body has been returned. */
  next_offset: number | null;
  message_truncated: boolean;
  structured_data?: unknown[];
  attachments: AttachmentInfo[];
}

export interface AttachmentInfo {
  index: number;
  filename: string | null;
  mime_type: string;
  size_bytes: number;
  kind: AttachmentKind;
  /** True for pictures shown inside the message, such as logos. */
  inline: boolean;
  /** The document's text, when read along with the message. */
  text?: string;
  text_truncated?: boolean;
  note?: string;
}

export interface ReadOptions {
  offset: number;
  maxChars: number;
  format: "auto" | "text" | "html_text" | "html";
  fullLinks: boolean;
  attachmentText: boolean;
}

export interface AttachmentContent extends AttachmentInfo {
  bytes: Uint8Array;
}

export interface SearchResult {
  total_matches: number;
  next_offset: number | null;
  messages: MessageSummary[];
}

export interface SearchCriteria {
  mailbox?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string; // YYYY-MM-DD
  before?: string; // YYYY-MM-DD
  unread_only?: boolean;
  limit?: number;
  offset?: number;
}

const SUMMARY_ITEMS =
  "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])";
// iCloud Mail accepts messages up to 20 MB; attachments grow by a third when encoded.
const MAX_FETCH_BYTES = 30 * 1024 * 1024;
/** Most matches per folder whose dates are compared to find the newest. */
const MAX_DATED = 3000;
const FETCH_CHUNK = 400;
/** Attachment text returned along with a message; read_attachment pages through the rest. */
const MAX_TEXT_PER_FILE = 15_000;
const MAX_TEXT_ALL_FILES = 45_000;
const READABLE: AttachmentKind[] = ["pdf", "word", "excel", "powerpoint", "html", "email", "text"];
const ALL_MAILBOXES = "*";

/** Opens a session, runs `fn`, and always logs out. */
export async function withMail<T>(cfg: MailConfig, fn: (s: MailSession) => Promise<T>): Promise<T> {
  const client = new ImapClient(cfg.connect());
  const session = new MailSession(client);
  const timeoutMs = cfg.timeoutMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      client.close();
      reject(new ImapError("iCloud Mail took too long to answer"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        await client.greeting();
        await client.login(cfg.user, cfg.password);
        return fn(session);
      })(),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await client.logout();
  }
}

export class MailSession {
  private current: string | null = null;
  private mailboxCache: MailboxInfo[] | null = null;

  constructor(private client: ImapClient) {}

  async listMailboxes(): Promise<MailboxInfo[]> {
    if (this.mailboxCache) return this.mailboxCache;
    const rows = await this.client.command(['LIST "" "*"'], "LIST");
    const out: MailboxInfo[] = [];
    for (const r of rows) {
      const [kind, flags, , rawName] = r.tokens;
      if (asText(kind).toUpperCase() !== "LIST") continue;
      const flagList = Array.isArray(flags) ? flags.map((f) => asText(f)) : [];
      if (flagList.some((f) => f.toLowerCase() === "\\noselect" || f.toLowerCase() === "\\nonexistent")) continue;
      const special = flagList.find((f) =>
        ["\\sent", "\\trash", "\\junk", "\\drafts", "\\archive", "\\all", "\\flagged"].includes(f.toLowerCase()),
      );
      const raw = asText(rawName as ImapValue);
      out.push({ name: decodeMailbox(raw), ...(special ? { special_use: special.slice(1) } : {}) });
    }
    this.mailboxCache = out;
    return out;
  }

  /** Opens a mailbox read-only and returns its message count. */
  async examine(mailbox: string): Promise<number> {
    const rows = await this.client.command(["EXAMINE ", astring(encodeMailbox(mailbox))], "EXAMINE");
    this.current = mailbox;
    for (const r of rows) {
      const [n, word] = r.tokens;
      if (asText(word).toUpperCase() === "EXISTS") return Number(asText(n));
    }
    return 0;
  }

  async listRecent(mailbox: string, limit: number, offset = 0): Promise<MessageSummary[]> {
    const exists = await this.examine(mailbox);
    const last = exists - offset;
    if (last < 1) return [];
    const from = Math.max(1, last - limit + 1);
    const rows = await this.client.command([`FETCH ${from}:${last} ${SUMMARY_ITEMS}`], "FETCH");
    return sortNewest(await this.parseSummaries(rows, mailbox));
  }

  async search(c: SearchCriteria): Promise<SearchResult> {
    const limit = clamp(c.limit ?? 20, 1, 200);
    const offset = Math.max(0, Math.floor(c.offset ?? 0));
    const mailbox = c.mailbox ?? "INBOX";
    const mailboxes =
      mailbox === ALL_MAILBOXES ? (await this.listMailboxes()).map((m) => m.name) : [mailbox];

    const parts: (string | Uint8Array)[] = [];
    const add = (key: string, value: string) => parts.push(` ${key} `, astring(value));
    if (c.from) add("FROM", c.from);
    if (c.to) add("TO", c.to);
    if (c.subject) add("SUBJECT", c.subject);
    if (c.text) add("TEXT", c.text);
    if (c.since) parts.push(` SINCE ${imapDate(c.since)}`);
    if (c.before) parts.push(` BEFORE ${imapDate(c.before)}`);
    if (c.unread_only) parts.push(" UNSEEN");
    if (!parts.length) parts.push(" ALL");
    const needsUtf8 = parts.some((p) => p instanceof Uint8Array);
    const head = needsUtf8 ? "UID SEARCH CHARSET UTF-8" : "UID SEARCH";

    // First find every match and its date, then fetch headers only for the page asked for.
    // Message numbers follow the order of arrival in a folder, so in Deleted Messages the
    // highest number is the last one deleted, not the newest message.
    let total = 0;
    const found: { box: string; uid: number; time: number }[] = [];
    for (const box of mailboxes) {
      await this.examine(box);
      const rows = await this.client.command([head, ...parts], "UID SEARCH");
      const uids: number[] = [];
      for (const r of rows) {
        if (asText(r.tokens[0]).toUpperCase() !== "SEARCH") continue;
        for (const t of r.tokens.slice(1)) {
          const n = Number(asText(t));
          if (Number.isInteger(n) && n > 0) uids.push(n);
        }
      }
      total += uids.length;
      const dated = uids.sort((a, b) => b - a).slice(0, MAX_DATED);
      for (let i = 0; i < dated.length; i += FETCH_CHUNK) {
        const set = dated.slice(i, i + FETCH_CHUNK).join(",");
        const fetched = await this.client.command([`UID FETCH ${set} (UID INTERNALDATE)`], "UID FETCH");
        for (const r of fetched) {
          const m = fetchMap(r);
          const uid = Number(asText(m?.get("UID")));
          if (uid) found.push({ box, uid, time: Date.parse(internalDate(m?.get("INTERNALDATE")) ?? "") || 0 });
        }
      }
    }
    found.sort((a, b) => b.time - a.time || b.uid - a.uid);
    const wanted = found.slice(offset, offset + limit);

    const messages: MessageSummary[] = [];
    for (const box of new Set(wanted.map((f) => f.box))) {
      if (this.current !== box) await this.examine(box);
      const uids = wanted.filter((f) => f.box === box).map((f) => f.uid);
      const fetched = await this.client.command([`UID FETCH ${uids.join(",")} ${SUMMARY_ITEMS}`], "UID FETCH");
      messages.push(...(await this.parseSummaries(fetched, box)));
    }
    const end = offset + wanted.length;
    return {
      total_matches: total,
      next_offset: end < found.length && wanted.length ? end : null,
      messages: sortNewest(messages),
    };
  }

  /** Fetches and parses one whole message, without marking it as read. */
  private async load(mailbox: string, uid: number) {
    await this.examine(mailbox);
    const sizeRows = await this.client.command(
      [`UID FETCH ${uid} (UID FLAGS INTERNALDATE RFC822.SIZE)`],
      "UID FETCH",
    );
    const meta = sizeRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    if (!meta) return null;
    const size = Number(asText(meta.get("RFC822.SIZE"))) || 0;
    const truncated = size > MAX_FETCH_BYTES;
    const item = truncated ? `BODY.PEEK[]<0.${MAX_FETCH_BYTES}>` : "BODY.PEEK[]";
    const bodyRows = await this.client.command([`UID FETCH ${uid} (UID ${item})`], "UID FETCH");
    const map = bodyRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    const raw = map ? findBody(map) : null;
    if (!raw) return null;
    return { meta, size, truncated, email: await PostalMime.parse(raw) };
  }

  async read(mailbox: string, uid: number, opts: ReadOptions): Promise<MessageDetail | null> {
    const loaded = await this.load(mailbox, uid);
    if (!loaded) return null;
    const { meta, size, truncated, email } = loaded;
    const { text, format } = bodyOf(email, opts);
    const { part, total_chars, next_offset } = pageOf(text, opts.offset, opts.maxChars);
    const data = email.html && opts.offset === 0 ? structuredData(email.html) : [];

    return {
      mailbox,
      uid,
      date: email.date ? safeIso(email.date) : internalDate(meta.get("INTERNALDATE")),
      from: addr(email.from ? [email.from] : []),
      to: addr(email.to ?? []),
      cc: addr(email.cc ?? []),
      reply_to: addr(email.replyTo ?? []),
      subject: email.subject ?? "",
      message_id: email.messageId ?? null,
      unread: !hasSeen(meta.get("FLAGS")),
      size_bytes: size || null,
      body: part,
      body_format: format,
      body_total_chars: total_chars,
      next_offset,
      message_truncated: truncated,
      ...(data.length ? { structured_data: data } : {}),
      attachments: await describeAttachments(attachmentsOf(email), opts.attachmentText && opts.offset === 0),
    };
  }

  /** One attachment with its bytes; null when the message or the attachment does not exist. */
  async attachment(mailbox: string, uid: number, index: number): Promise<AttachmentContent | null> {
    const loaded = await this.load(mailbox, uid);
    return loaded ? (attachmentsOf(loaded.email)[index] ?? null) : null;
  }

  private async parseSummaries(rows: { tokens: ImapValue[] }[], mailbox: string): Promise<MessageSummary[]> {
    const out: MessageSummary[] = [];
    for (const r of rows) {
      const m = fetchMap(r);
      if (!m) continue;
      const uid = Number(asText(m.get("UID")));
      if (!uid) continue;
      const header = findBody(m);
      let from = "";
      let to = "";
      let subject = "";
      let date: string | null = null;
      if (header) {
        // A header block ends with an empty line; add one so the parser sees a complete message.
        const withEnd = new Uint8Array(header.byteLength + 2);
        withEnd.set(header);
        withEnd.set([13, 10], header.byteLength);
        const email = await PostalMime.parse(withEnd);
        from = addr(email.from ? [email.from] : []);
        to = addr(email.to ?? []);
        subject = email.subject ?? "";
        date = email.date ? safeIso(email.date) : null;
      }
      out.push({
        mailbox,
        uid,
        date: date ?? internalDate(m.get("INTERNALDATE")),
        from,
        to,
        subject,
        unread: !hasSeen(m.get("FLAGS")),
        size_bytes: Number(asText(m.get("RFC822.SIZE"))) || null,
      });
    }
    return out;
  }
}

// ---- helpers ----------------------------------------------------------------

/** Turns `* n FETCH (K V K V ...)` into a map of upper-cased keys. */
export function fetchMap(r: { tokens: ImapValue[] }): Map<string, ImapValue> | null {
  const [, word, list] = r.tokens;
  if (asText(word).toUpperCase() !== "FETCH" || !Array.isArray(list)) return null;
  const m = new Map<string, ImapValue>();
  for (let i = 0; i + 1 < list.length; i += 2) {
    m.set(asText(list[i]).toUpperCase(), list[i + 1]);
  }
  return m;
}

function findBody(m: Map<string, ImapValue>): Uint8Array | null {
  for (const [k, v] of m) {
    if (k.startsWith("BODY[")) {
      if (v instanceof Uint8Array) return v;
      if (typeof v === "string") return new TextEncoder().encode(v);
    }
  }
  return null;
}

function hasSeen(flags: ImapValue | undefined): boolean {
  return Array.isArray(flags) && flags.some((f) => asText(f).toLowerCase() === "\\seen");
}

type Addr = { name?: string; address?: string; group?: Addr[] };
function addr(list: Addr[]): string {
  const flat: Addr[] = [];
  for (const a of list) {
    if (a.group) flat.push(...a.group);
    else flat.push(a);
  }
  return flat
    .map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address || a.name || ""))
    .filter(Boolean)
    .join(", ");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function imapDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new ImapError(`Dates must look like 2026-12-31, got "${iso}"`);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new ImapError(`Invalid date "${iso}"`);
  return `${day}-${MONTHS[month - 1]}-${m[1]}`;
}

function internalDate(v: ImapValue | undefined): string | null {
  const s = asText(v);
  const m = /^\s*(\d{1,2})-(\w{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})$/.exec(s);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]) + 1;
  if (!month) return null;
  const iso = `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}T${m[4]}:${m[5]}:${m[6]}${m[7].slice(0, 3)}:${m[7].slice(3)}`;
  return safeIso(iso);
}

function safeIso(s: string): string | null {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sortNewest(list: MessageSummary[]): MessageSummary[] {
  return list.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

function toBytes(c: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof c === "string") return new TextEncoder().encode(c);
  return c instanceof Uint8Array ? c : new Uint8Array(c);
}

function attachmentsOf(email: Email): AttachmentContent[] {
  return (email.attachments ?? []).map((a, index) => {
    const bytes = toBytes(a.content);
    const filename = a.filename ?? null;
    return {
      index,
      filename,
      mime_type: a.mimeType,
      size_bytes: bytes.byteLength,
      kind: kindOf(filename, a.mimeType, bytes),
      inline: a.disposition === "inline" || a.related === true,
      bytes,
    };
  });
}

async function describeAttachments(files: AttachmentContent[], withText: boolean): Promise<AttachmentInfo[]> {
  const out: AttachmentInfo[] = [];
  let left = MAX_TEXT_ALL_FILES;
  for (const { bytes, ...info } of files) {
    if (withText && READABLE.includes(info.kind)) {
      try {
        const { text, note } = await attachmentText(info.kind, bytes);
        const shown = text.slice(0, Math.min(left, MAX_TEXT_PER_FILE));
        left -= shown.length;
        info.text = shown;
        info.text_truncated = shown.length < text.length;
        if (note) info.note = note;
      } catch (err) {
        // One unreadable file must not hide the message or the other files.
        info.note = err instanceof Error ? err.message : String(err);
      }
    }
    out.push(info);
  }
  return out;
}

function bodyOf(email: Email, opts: ReadOptions): { text: string; format: MessageDetail["body_format"] } {
  const links = (s: string) => (opts.fullLinks ? s : shortenLinks(s));
  if (opts.format === "html") return { text: email.html ?? "", format: email.html ? "html" : "none" };
  const plain = email.text ? links(tidy(email.text)) : "";
  const converted = email.html ? links(htmlToText(email.html)) : "";
  let useHtml = opts.format === "html_text";
  // Some senders put only a stub in the plain-text part, so take the HTML when it says much more.
  if (opts.format === "auto") useHtml = plain.length < converted.length * 0.6;
  if (useHtml && converted) return { text: converted, format: "html-converted" };
  if (plain) return { text: plain, format: "text" };
  return converted ? { text: converted, format: "html-converted" } : { text: "", format: "none" };
}
