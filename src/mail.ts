// High-level, read-only mail operations on top of the IMAP client.
import PostalMime from "postal-mime";
import { ImapClient, ImapError, type ImapValue, type Transport, astring, asText } from "./imap";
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
  body_format: "text" | "html-converted" | "none";
  body_truncated: boolean;
  message_truncated: boolean;
  attachments: { filename: string | null; mime_type: string; size_bytes: number }[];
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
}

const SUMMARY_ITEMS =
  "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])";
const MAX_FETCH_BYTES = 8 * 1024 * 1024;
const ALL_MAILBOXES = "*";

/** Opens a session, runs `fn`, and always logs out. */
export async function withMail<T>(cfg: MailConfig, fn: (s: MailSession) => Promise<T>): Promise<T> {
  const client = new ImapClient(cfg.connect());
  const session = new MailSession(client);
  const timeoutMs = cfg.timeoutMs ?? 25_000;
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

  async listRecent(mailbox: string, limit: number): Promise<MessageSummary[]> {
    const exists = await this.examine(mailbox);
    if (exists === 0) return [];
    const from = Math.max(1, exists - limit + 1);
    const rows = await this.client.command([`FETCH ${from}:${exists} ${SUMMARY_ITEMS}`], "FETCH");
    return sortNewest(await this.parseSummaries(rows, mailbox));
  }

  async search(c: SearchCriteria): Promise<MessageSummary[]> {
    const limit = clamp(c.limit ?? 20, 1, 50);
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

    const results: MessageSummary[] = [];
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
      // Higher UIDs arrived later; keep the newest `limit` per mailbox.
      const pick = uids.sort((a, b) => b - a).slice(0, limit);
      if (!pick.length) continue;
      const fetched = await this.client.command(
        [`UID FETCH ${pick.join(",")} ${SUMMARY_ITEMS}`],
        "UID FETCH",
      );
      results.push(...(await this.parseSummaries(fetched, box)));
    }
    return sortNewest(results).slice(0, limit);
  }

  async read(mailbox: string, uid: number, maxChars: number): Promise<MessageDetail | null> {
    await this.examine(mailbox);
    const sizeRows = await this.client.command(
      [`UID FETCH ${uid} (UID FLAGS INTERNALDATE RFC822.SIZE)`],
      "UID FETCH",
    );
    const meta = sizeRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    if (!meta) return null;
    const size = Number(asText(meta.get("RFC822.SIZE"))) || 0;
    const truncatedFetch = size > MAX_FETCH_BYTES;
    const item = truncatedFetch ? `BODY.PEEK[]<0.${MAX_FETCH_BYTES}>` : "BODY.PEEK[]";
    const bodyRows = await this.client.command([`UID FETCH ${uid} (UID ${item})`], "UID FETCH");
    const map = bodyRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    const raw = map ? findBody(map) : null;
    if (!raw) return null;

    const email = await PostalMime.parse(raw);
    let body = "";
    let body_format: MessageDetail["body_format"] = "none";
    if (email.text && email.text.trim()) {
      body = email.text;
      body_format = "text";
    } else if (email.html) {
      body = htmlToText(email.html);
      body_format = "html-converted";
    }
    const body_truncated = body.length > maxChars;
    if (body_truncated) body = body.slice(0, maxChars);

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
      body,
      body_format,
      body_truncated,
      message_truncated: truncatedFetch,
      attachments: (email.attachments ?? []).map((a) => ({
        filename: a.filename ?? null,
        mime_type: a.mimeType,
        size_bytes: byteLength(a.content),
      })),
    };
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

function byteLength(c: ArrayBuffer | Uint8Array | string): number {
  if (typeof c === "string") return new TextEncoder().encode(c).byteLength;
  return c.byteLength;
}

export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
    const text = String(label).replace(/<[^>]+>/g, "").trim();
    return text && text !== href ? `${text} (${href})` : String(href);
  });
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/table)\b[^>]*>/gi, "\n");
  s = s.replace(/<(td|th)\b[^>]*>/gi, " ");
  s = s.replace(/<li\b[^>]*>/gi, "- ");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  s = s.replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return named[e.toLowerCase()] ?? m;
  });
}
