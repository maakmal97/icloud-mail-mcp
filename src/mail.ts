// High-level mail operations on top of the IMAP client.
import PostalMime, { type Email, decodeWords } from "postal-mime";
import { ImapClient, ImapError, type ImapValue, type Transport, astring, asText, quote } from "./imap";
import { type AttachmentKind, attachmentText, kindOf } from "./attachments";
import { type Protection, ROW_FIELDS, type Row, type WayOut, groupSenders, headerFields, isBulkHeader, peopleIn, senderKey, signed, sortOut, summarise, wayOut, words } from "./cleanup";
import { DRAFT_ID, provider } from "./provider";
import { type Node, type Parts, fits, hasNot, imapDate, onlyTheServerKnows, parseQuery, render, sinceMoment } from "./query";
import { htmlToText, pageOf, shortenLinks, structuredData, tidy } from "./text";
import { type Threadable, baseSubject, groupThreads, idsIn, withoutQuoted } from "./threads";
import { decodeMailbox, encodeMailbox } from "./utf7";

export interface MailConfig {
  user: string;
  password: string;
  /** The owner's own address, to tell sent mail from received. */
  address: string;
  connect: () => Transport;
  timeoutMs?: number;
  /** Talking to the slower server that reaches older mail. */
  deep?: boolean;
}

export interface MailboxInfo {
  name: string;
  special_use?: string;
  total?: number;
  unread?: number;
  /** The folder may hold older mail that this server does not show. */
  older_mail_not_shown?: true;
}

export interface MessageSummary {
  mailbox: string;
  uid: number;
  date: string | null;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  unread: boolean;
  flagged: boolean;
  /** Answered, from this connector or from another mail app. */
  replied: boolean;
  /** A newsletter or other automatic mailing. */
  bulk?: boolean;
  size_bytes: number | null;
  attachments?: string[];
  snippet?: string;
}

/** A message as conversations need it. */
interface Head extends Threadable {
  mailbox: string;
  role: string;
  uid: number;
  date: string | null;
  from: string;
  to: string;
  unread: boolean;
  replied: boolean;
  /** Written as a draft: moved to Trash it keeps the server's mark or this connector's id, and was never sent from there. */
  draft: boolean;
  automatic: boolean;
}

export interface Conversation {
  subject: string;
  with: string[];
  message_count: number;
  last_date: string | null;
  /** Who has to write next: "you", "them", or "nobody" for automatic, answered or deleted mail. */
  waiting_on: "you" | "them" | "nobody";
  last_message: MessageSummary;
  /** A reply already drafted for this conversation. */
  draft?: { mailbox: string; uid: number };
}

export interface ThreadMessage {
  mailbox: string;
  uid: number;
  date: string | null;
  from: string;
  to: string;
  cc: string;
  sent_by_you: boolean;
  is_draft?: true;
  unread: boolean;
  body: string;
  body_truncated: boolean;
  attachments: { index: number; filename: string | null; mime_type: string; size_bytes: number }[];
}

export interface MessageDetail extends Omit<MessageSummary, "attachments" | "snippet" | "bulk"> {
  cc: string;
  reply_to: string;
  message_id: string | null;
  in_reply_to: string | null;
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
  /** How the HTML refers to a picture inside the message. */
  content_id?: string;
}

export interface SearchResult {
  total_matches: number;
  next_offset: number | null;
  messages: MessageSummary[];
  /** Matches left out because they are in Trash or Junk. */
  also_in_trash_or_junk?: number;
  note?: string;
}

/** The messages a clean-up will move, and nothing else about them. */
export interface CleanUpPlan {
  mailbox: string;
  to: string;
  deep: boolean;
  validity: string;
  /** uid and size of each, so that only the very same messages are moved. */
  items: [number, number][];
  /** How many of the items have been dealt with. */
  done: number;
  include: Protection[];
  /** How many were moved so far, and whether a call broke off in between. */
  moved: number;
  broke_off?: true;
  /** The batch in hand, when a call stopped inside it: records written, and uids moved. */
  part?: number;
  part_moved?: number[];
}

/** Enough to tell whether two servers number a folder alike. */
export interface FolderPrint {
  mailbox: string;
  validity: string;
  uid: number;
  size: number;
}

export interface CleanUpQuery {
  mailbox?: string;
  query?: string;
  senders?: string[];
  except_senders?: string[];
  except_uids?: number[];
  to?: string;
  include?: Protection[];
  /** Look only below this uid, to go on from an earlier plan. */
  below?: number;
}

export interface SearchCriteria {
  mailbox?: string;
  query?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string; // YYYY-MM-DD, or an exact date and time
  before?: string; // YYYY-MM-DD
  unread_only?: boolean;
  has_attachment?: boolean;
  limit?: number;
  offset?: number;
}

const HEAD_FIELDS =
  "BODY.PEEK[HEADER.FIELDS (FROM REPLY-TO TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES LIST-ID LIST-UNSUBSCRIBE PRECEDENCE AUTO-SUBMITTED CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]";
/** Enough of the body to show how a message starts. */
const SNIPPET_BYTES = 8000;
const SNIPPET_CHARS = 200;
const HEAD_ITEMS = `(UID FLAGS INTERNALDATE ${HEAD_FIELDS})`;
const SUMMARY_ITEMS = `(UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE ${HEAD_FIELDS} BODY.PEEK[TEXT]<0.${SNIPPET_BYTES}>)`;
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
/** Most messages looked at per folder when putting conversations together. */
const MAX_HEADS = 500;
/** Uids sent in one command when changing or listing mail in bulk. */
export const BATCH = 400;
/** Messages in one MOVE. Yahoo moved 200 of 400 and then failed, so ask for less. */
const MOVE_STEP = 100;
/** Where a server that cuts long search results may do so. */
const SHORT_RESULT = 500;
const MAX_PLAN = 10_000;
/**
 * What is read of each message for a clean-up. Sizes that are compared are always asked for like
 * this: for old mail Yahoo gives another size when asked for the size alone.
 */
const ROW_ITEMS = `(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${ROW_FIELDS})])`;
const THREAD_LOOKBACK = 21 * 86_400_000;
/** Most bytes read of each message in a conversation; read_message gives the whole of one. */
const MAX_THREAD_BYTES = 3 * 1024 * 1024;

/** What iCloud's own folders are for. It marks only some of them itself. */
const ROLES: Record<string, string> = {
  inbox: "Inbox",
  "sent messages": "Sent",
  sent: "Sent",
  "deleted messages": "Trash",
  trash: "Trash",
  junk: "Junk",
  spam: "Junk",
  drafts: "Drafts",
  archive: "Archive",
  notes: "Notes",
};

/** Opens a session, runs `fn`, and always logs out. */
export async function withMail<T>(cfg: MailConfig, fn: (s: MailSession) => Promise<T>, mode: "read" | "write" = "read"): Promise<T> {
  const client = new ImapClient(cfg.connect(), mode);
  const session = new MailSession(client, cfg.address, !!cfg.deep);
  const timeoutMs = cfg.timeoutMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      client.close();
      reject(new ImapError(cfg.deep ? `${provider.title}'s server for older mail took too long to answer. It is often slow: try again later, or leave older_mail out.` : `${provider.title} took too long to answer`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        await client.greeting();
        await client.login(cfg.user, cfg.password);
        if (provider.sendsId) await client.command(['ID ("name" "mail-connector" "version" "1.0" "os" "Workers" "os-version" "1" "vendor" "private")'], "ID").catch(ignoreRefusal);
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
  private capabilities: string[] | null = null;
  /** The open folder's UIDVALIDITY: uids mean nothing once it changes. */
  private validity = "";
  /** Folders opened so far that hold more than this server shows. */
  readonly cut = new Set<string>();

  constructor(
    private client: ImapClient,
    private address: string,
    private deep = false,
  ) {}

  /** Said when some mail was out of reach. */
  private olderNote(): { note?: string } {
    if (!this.cut.size) return {};
    const limit = (provider.folderLimit ?? 0).toLocaleString("en");
    return { note: `${provider.title} shows apps only the newest ${limit} messages of ${[...this.cut].join(", ")}. Pass older_mail: true to reach the rest.` };
  }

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
      const decoded = decodeMailbox(raw);
      const name = decoded.toUpperCase() === "INBOX" ? "INBOX" : decoded;
      const use = special?.slice(1) ?? roleOf(name);
      out.push({ name, ...(use ? { special_use: use } : {}) });
    }
    this.mailboxCache = out;
    return out;
  }

  /** The folders with how many messages each holds and how many are unread. */
  async countMailboxes(): Promise<MailboxInfo[]> {
    const boxes = await this.listMailboxes();
    const out: MailboxInfo[] = [];
    for (const box of boxes) {
      const counts: Partial<MailboxInfo> = {};
      const rows = await this.client
        .command(["STATUS ", astring(encodeMailbox(box.name)), " (MESSAGES UNSEEN)"], "STATUS")
        .catch(ignoreRefusal);
      for (const r of rows) {
        const list = r.tokens.find(Array.isArray) as ImapValue[] | undefined;
        if (asText(r.tokens[0]).toUpperCase() !== "STATUS" || !list) continue;
        const map = pairs(list);
        counts.total = Number(asText(map.get("MESSAGES")));
        counts.unread = Number(asText(map.get("UNSEEN")));
        if (this.isCut(counts.total)) counts.older_mail_not_shown = true;
      }
      out.push({ ...box, ...counts });
    }
    return out;
  }

  /** The folder's real name, from its name in any case or from what it is for ("trash", "sent"). */
  async resolve(mailbox: string): Promise<string> {
    if (mailbox.toUpperCase() === "INBOX") return "INBOX";
    const boxes = await this.listMailboxes();
    const want = mailbox.trim().toLowerCase();
    const found =
      boxes.find((b) => b.name === mailbox) ??
      boxes.find((b) => b.name.toLowerCase() === want) ??
      boxes.find((b) => b.special_use && b.special_use === roleOf(want));
    if (!found) throw new ImapError(`There is no folder "${mailbox}". The folders are: ${boxes.map((b) => b.name).join(", ")}.`);
    return found.name;
  }

  private async withRole(...roles: string[]): Promise<MailboxInfo[]> {
    return (await this.listMailboxes()).filter((b) => roles.includes(b.special_use ?? ""));
  }

  private async withoutRole(...roles: string[]): Promise<MailboxInfo[]> {
    return (await this.listMailboxes()).filter((b) => !roles.includes(b.special_use ?? ""));
  }

  /** Opens a mailbox read-only and returns its message count. */
  examine(mailbox: string): Promise<number> {
    return this.open(mailbox, "EXAMINE");
  }

  private async open(mailbox: string, verb: "EXAMINE" | "SELECT"): Promise<number> {
    const rows = await this.client.command([`${verb} `, astring(encodeMailbox(mailbox))], verb);
    this.current = mailbox;
    this.validity = "";
    let exists = 0;
    for (const r of rows) {
      const [n, word] = r.tokens;
      if (asText(word).toUpperCase() === "EXISTS") exists = Number(asText(n));
      this.validity ||= /\[UIDVALIDITY (\d+)\]/i.exec(r.text)?.[1] ?? "";
    }
    if (this.isCut(exists)) this.cut.add(mailbox);
    return exists;
  }

  /** A folder filled exactly to a limit probably holds more. */
  private isCut(total: number): boolean {
    return !this.deep && !!provider.folderLimit && (total >= provider.folderLimit || (total >= 1000 && total % 1000 === 0));
  }

  async listRecent(name: string, limit: number, offset = 0): Promise<MessageSummary[]> {
    const mailbox = await this.resolve(name);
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
    const plan = c.query ? parseQuery(c.query) : { keys: [] as Parts, tree: null };
    if (c.mailbox && plan.mailbox) throw new ImapError("Name the folder either in `mailbox` or in the query, not both.");
    const mailbox = c.mailbox ?? plan.mailbox;
    const everywhere = mailbox === undefined;
    const mailboxes = everywhere
      ? (await this.withoutRole("Trash", "Junk", "Drafts", "Notes", "All")).map((m) => m.name)
      : mailbox === ALL_MAILBOXES
        ? (await this.withoutRole("All")).map((m) => m.name)
        : [await this.resolve(mailbox)];

    const parts: Parts = [];
    const add = (key: string, value: string) => parts.push(` ${key} `, astring(value));
    let after = plan.after ?? 0;
    if (c.from) add("FROM", c.from);
    if (c.to) add("TO", c.to);
    if (c.subject) add("SUBJECT", c.subject);
    if (c.text) add("TEXT", c.text);
    if (c.since) {
      const { key, exact } = sinceKey(c.since);
      parts.push(` ${key}`);
      after = Math.max(after, exact);
    }
    if (c.before) parts.push(` BEFORE ${imapDate(c.before)}`);
    if (c.unread_only) parts.push(" UNSEEN");
    if (c.has_attachment) parts.push(' HEADER Content-Type "multipart/mixed"');
    const matches = () => this.matches(plan, parts);

    // First find every match and its date, then fetch headers only for the page asked for.
    // Message numbers follow the order of arrival in a folder, so in Deleted Messages the
    // highest number is the last one deleted, not the newest message.
    let total = 0;
    const found: { box: string; uid: number; time: number }[] = [];
    for (const box of mailboxes) {
      await this.examine(box);
      const uids = await matches();
      total += uids.length;
      const dated = uids.sort((a, b) => b - a).slice(0, MAX_DATED);
      for (let i = 0; i < dated.length; i += FETCH_CHUNK) {
        const set = dated.slice(i, i + FETCH_CHUNK).join(",");
        const fetched = await this.client.command([`UID FETCH ${set} (UID INTERNALDATE)`], "UID FETCH");
        for (const r of fetched) {
          const m = fetchMap(r);
          const uid = Number(asText(m?.get("UID")));
          const time = Date.parse(internalDate(m?.get("INTERNALDATE")) ?? "") || 0;
          if (uid && time < after) total--;
          else if (uid) found.push({ box, uid, time });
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
    let hidden = 0;
    if (everywhere && offset === 0 && !after) {
      for (const box of await this.withRole("Trash", "Junk")) {
        await this.examine(box.name);
        hidden += (await matches()).length;
      }
    }
    return {
      total_matches: total,
      next_offset: end < found.length && wanted.length ? end : null,
      messages: sortNewest(messages),
      ...(hidden ? { also_in_trash_or_junk: hidden } : {}),
      ...this.olderNote(),
    };
  }

  /** The uids in the open folder that match a search and the extra keys. */
  private async matches(plan: { keys: Parts; tree: Node | null }, extra: Parts): Promise<number[]> {
    if (provider.weakSearch && plan.tree && hasNot(plan.tree)) return [...(await this.pick(plan.tree, extra))];
    const all: Parts = plan.keys.length ? [" ", ...plan.keys, ...extra] : extra;
    return this.find(all.length ? all : [" ALL"]);
  }

  /** The same, for a server that ignores NOT: it finds what to leave out, and we leave it out. */
  private async pick(n: Node, extra: Parts): Promise<Set<number>> {
    const find = async (keys: Parts) => new Set(await this.find(keys.length ? keys : [" ALL"]));
    if (!hasNot(n)) return find([" ", ...render(n), ...extra]);
    if (n.t === "or") {
      const out = new Set<number>();
      for (const x of n.of) for (const uid of await this.pick(x, extra)) out.add(uid);
      return out;
    }
    const of = n.t === "and" ? n.of : [n];
    const out = await find([...of.filter((x) => !hasNot(x)).flatMap((x) => [" ", ...render(x)]), ...extra]);
    for (const x of of.filter(hasNot)) {
      const other = await this.pick(x.t === "not" ? x.of : x, extra);
      for (const uid of [...out]) if (other.has(uid) === (x.t === "not")) out.delete(uid);
    }
    return out;
  }

  /** The uids in the open folder that match the search keys. */
  private async find(parts: Parts): Promise<number[]> {
    const first = await this.findOnce(parts);
    if (!provider.weakSearch || first.length < SHORT_RESULT) return first;
    // The server may have cut the list at either end without saying so: ask again beyond both.
    const all = new Set(first);
    for (const below of [true, false]) {
      for (;;) {
        let edge = below ? Infinity : 0;
        for (const uid of all) edge = below ? Math.min(edge, uid) : Math.max(edge, uid);
        if (edge <= 1) break;
        const more = (await this.findOnce([` UID ${below ? `1:${edge - 1}` : `${edge + 1}:*`}`, ...parts])).filter((uid) => !all.has(uid));
        if (!more.length) break;
        for (const uid of more) all.add(uid);
      }
    }
    return [...all];
  }

  private async findOnce(parts: Parts): Promise<number[]> {
    const head = parts.some((p) => p instanceof Uint8Array) ? "UID SEARCH CHARSET UTF-8" : "UID SEARCH";
    const rows = await this.client.command([head, ...parts], "UID SEARCH");
    return rows
      .filter((r) => asText(r.tokens[0]).toUpperCase() === "SEARCH")
      .flatMap((r) => r.tokens.slice(1).map((t) => Number(asText(t))))
      .filter((n) => Number.isInteger(n) && n > 0);
  }

  // ---- conversations --------------------------------------------------------

  /** The newest matches in one folder, with just the headers that conversations are made from. */
  private async heads(box: MailboxInfo, parts: Parts): Promise<Head[]> {
    await this.examine(box.name);
    const uids = (await this.find(parts)).sort((a, b) => b - a).slice(0, MAX_HEADS);
    const out: Head[] = [];
    for (let i = 0; i < uids.length; i += FETCH_CHUNK) {
      const rows = await this.client.command([`UID FETCH ${uids.slice(i, i + FETCH_CHUNK).join(",")} ${HEAD_ITEMS}`], "UID FETCH");
      for (const r of rows) {
        const m = fetchMap(r);
        const uid = Number(asText(m?.get("UID")));
        if (!m || !uid) continue;
        const email = await parseHead(m);
        const own = this.address.toLowerCase();
        const from = addresses(email.from ? [email.from] : []);
        const mine = box.special_use === "Sent" || box.special_use === "Drafts" || from.includes(own);
        const people = mine
          ? addresses([...(email.to ?? []), ...(email.cc ?? [])])
          : [...from, ...addresses(email.replyTo ?? []), ...addresses([...(email.to ?? []), ...(email.cc ?? [])])];
        const date = (email.date && safeIso(email.date)) || internalDate(m.get("INTERNALDATE"));
        const id = idsIn(email.messageId)[0] ?? null;
        // A draft of ours in Trash: under the id it is sent with, it meets its copy in Sent.
        const ours = mine && box.special_use === "Trash" && !!id?.startsWith(DRAFT_ID);
        out.push({
          mailbox: box.name,
          role: box.special_use ?? "",
          uid,
          date,
          time: Date.parse(date ?? "") || 0,
          from: addr(email.from ? [email.from] : []),
          to: addr(email.to ?? []),
          subject: email.subject ?? "",
          message_id: ours ? id!.replace(DRAFT_ID, "<") : id,
          refs: refsOf(email),
          mine,
          others: [...new Set(people)].filter((a) => a !== own),
          unread: !hasFlag(m.get("FLAGS"), "\\Seen"),
          replied: hasFlag(m.get("FLAGS"), "\\Answered"),
          draft: hasFlag(m.get("FLAGS"), "\\Draft") || ours,
          automatic: isBulk(email) || [...from, ...addresses(email.replyTo ?? [])].some((a) => AUTOMATIC.test(a)),
        });
      }
    }
    return out;
  }

  /** Which of these say, somewhere in their text, that nobody reads replies. */
  private async unanswerable(list: Head[]): Promise<Set<Head>> {
    const out = new Set<Head>();
    const says = NO_REPLY_WORDS.map((w) => `BODY ${quote(w)}`).reduceRight((rest, k) => `OR ${k} ${rest}`);
    for (const box of new Set(list.map((m) => m.mailbox))) {
      const here = list.filter((m) => m.mailbox === box);
      await this.examine(box);
      // Only a refinement: without it the message simply counts as waiting.
      const found = await this.find([` UID ${here.map((m) => m.uid).join(",")} ${says}`]).catch((err) => {
        if (err instanceof ImapError) return [] as number[];
        throw err;
      });
      for (const m of here) if (found.includes(m.uid)) out.add(m);
    }
    return out;
  }

  /** Recent conversations and whose turn it is in each. */
  async conversations(opts: { since: string; waitingOn: "you" | "them" | "any"; limit: number }): Promise<{ total: number; conversations: Conversation[]; note?: string }> {
    const from = sinceKey(opts.since).exact || Date.parse(opts.since);
    // Look further back than asked: a new message may answer an older one, or have a draft waiting.
    const parts: Parts = [` ${sinceMoment(from - THREAD_LOOKBACK)}`];
    const all: Head[] = [];
    let cut = false;
    // Trash counts: a conversation answered and then deleted is still answered.
    for (const box of await this.withoutRole("Junk", "Notes", "All")) {
      const heads = await this.heads(box, parts);
      cut ||= heads.length === MAX_HEADS && heads.every((h) => h.time > from);
      all.push(...heads);
    }
    const groups = groupThreads(dedupe(all));
    const unanswerable = await this.unanswerable(
      groups.map((g) => g.filter((m) => m.role !== "Drafts")).filter((g) => !g.some((m) => m.mine)).flatMap((g) => g.slice(-1)).filter((m) => m.time >= from && !m.automatic && !m.replied && m.role !== "Trash"),
    );
    const picked: { c: Omit<Conversation, "last_message">; last: Head }[] = [];
    for (const group of groups) {
      const draft = group.find((m) => m.role === "Drafts");
      const sent = group.filter((m) => m.role !== "Drafts");
      const last = sent[sent.length - 1];
      if (!last || last.time < from) continue;
      const deleted = last.role === "Trash" || !last.others.length;
      const done = deleted || (last.mine ? last.others.every((o) => AUTOMATIC.test(o)) : last.automatic || last.replied || unanswerable.has(last));
      const waiting_on = done ? "nobody" : last.mine ? "them" : "you";
      if (opts.waitingOn !== "any" && opts.waitingOn !== waiting_on) continue;
      picked.push({
        c: {
          subject: baseSubject(last.subject) || "(no subject)",
          with: [...new Set(sent.flatMap((m) => m.others))].slice(0, 10),
          message_count: sent.length,
          last_date: last.date,
          waiting_on,
          ...(draft ? { draft: { mailbox: draft.mailbox, uid: draft.uid } } : {}),
        },
        last,
      });
    }
    picked.sort((a, b) => b.last.time - a.last.time);
    const shown = picked.slice(0, opts.limit);
    const summaries = new Map<string, MessageSummary>();
    for (const box of new Set(shown.map((p) => p.last.mailbox))) {
      await this.examine(box);
      const uids = shown.filter((p) => p.last.mailbox === box).map((p) => p.last.uid);
      const rows = await this.client.command([`UID FETCH ${uids.join(",")} ${SUMMARY_ITEMS}`], "UID FETCH");
      for (const m of await this.parseSummaries(rows, box)) summaries.set(`${box}\n${m.uid}`, m);
    }
    return {
      total: picked.length,
      conversations: shown.flatMap(({ c, last }) => {
        const last_message = summaries.get(`${last.mailbox}\n${last.uid}`);
        return last_message ? [{ ...c, last_message }] : [];
      }),
      ...(cut ? { note: `A folder holds more than ${MAX_HEADS} messages since then, so only its newest were looked at. Use a later since.` } : {}),
    };
  }

  /** The whole conversation a message belongs to, oldest first, from every folder but Junk. */
  async thread(name: string, uid: number, opts: { limit: number; maxChars: number }): Promise<{ subject: string; message_count: number; messages: ThreadMessage[] } | null> {
    const mailbox = await this.resolve(name);
    const boxes = await this.listMailboxes();
    const [seed] = await this.heads(boxes.find((b) => b.name === mailbox) ?? { name: mailbox }, [` UID ${uid}`]);
    if (!seed) return null;
    const keys: Parts[] = [];
    const base = baseSubject(seed.subject);
    if (base) keys.push(["SUBJECT ", astring(base)]);
    const ids = [seed.message_id, seed.refs[0], ...seed.refs.slice(-3)].filter((v): v is string => !!v);
    for (const id of new Set(ids)) keys.push([`HEADER References ${quote(id)}`], [`HEADER Message-ID ${quote(id)}`]);
    const any = keys.reduceRight<Parts | null>((rest, k) => (rest ? ["OR (", ...k, ") (", ...rest, ")"] : k), null);
    // Should the server refuse to search those headers, the subject alone still finds most of it.
    const search = (box: MailboxInfo) =>
      this.heads(box, [" ", ...any!]).catch((err) => (base ? this.heads(box, [" SUBJECT ", astring(base)]) : Promise.reject(err)));

    const found: Head[] = [seed];
    const byServer = provider.threadIds ? await this.sameThread(mailbox, uid, boxes) : [];
    if (any) {
      for (const box of boxes) {
        if (["Junk", "Notes", "All"].includes(box.special_use ?? "") && box.name !== mailbox) continue;
        for (const h of await search(box)) if (h.mailbox !== seed.mailbox || h.uid !== seed.uid) found.push(h);
      }
    }
    const linked = groupThreads(dedupe(found, seed)).find((g) => g.some((h) => h === seed || (!!h.message_id && h.message_id === seed.message_id))) ?? [seed];
    const group = byServer.length ? dedupe([...linked, ...byServer], seed).sort((a, b) => a.time - b.time) : linked;
    const messages: ThreadMessage[] = [];
    for (const h of group.slice(-opts.limit)) {
      const loaded = await this.load(h.mailbox, h.uid, MAX_THREAD_BYTES);
      if (!loaded) continue;
      const { email } = loaded;
      const whole = bodyOf(email, { format: "auto", fullLinks: false }).text;
      const text = group.length > 1 && !/^\s*fwd?:/i.test(h.subject) ? withoutQuoted(whole) : whole;
      messages.push({
        mailbox: h.mailbox,
        uid: h.uid,
        date: h.date,
        from: h.from,
        to: h.to,
        cc: addr(email.cc ?? []),
        sent_by_you: h.mine,
        ...(h.role === "Drafts" || (h.draft && h.role === "Trash") ? { is_draft: true as const } : {}),
        unread: h.unread,
        body: text.slice(0, opts.maxChars),
        body_truncated: text.length > opts.maxChars || loaded.truncated,
        attachments: attachmentsOf(email)
          .filter((a) => !a.inline)
          .map(({ index, filename, mime_type, size_bytes }) => ({ index, filename, mime_type, size_bytes })),
      });
    }
    return { subject: base || "(no subject)", message_count: group.length, messages };
  }

  /** What the server itself puts in the same conversation; nothing where it can't say. */
  private async sameThread(mailbox: string, uid: number, boxes: MailboxInfo[]): Promise<Head[]> {
    if (!(await this.capable("OBJECTID"))) return [];
    await this.examine(mailbox);
    const rows = await this.client.command([`UID FETCH ${uid} (UID THREADID)`], "UID FETCH").catch(ignoreRefusal);
    const value = rows.map(fetchMap).find((m) => Number(asText(m?.get("UID"))) === uid)?.get("THREADID");
    const id = asText(Array.isArray(value) ? value[0] : value);
    if (!/^[\w-]{1,255}$/.test(id)) return [];
    const out: Head[] = [];
    for (const box of boxes) {
      if (["Junk", "Notes", "All"].includes(box.special_use ?? "") && box.name !== mailbox) continue;
      const heads = await this.heads(box, [` THREADID ${id}`]).catch(ignoreRefusal);
      // A server that doesn't know the key may answer with the whole folder.
      if (heads.length <= 100) out.push(...heads);
    }
    return out;
  }

  // ---- clearing out ----------------------------------------------------------

  /** The messages with these uids, headers only, until time runs out. Highest uid first. */
  private async rows(uids: number[], deadline: number): Promise<{ rows: Row[]; left: number[] }> {
    const order = [...uids].sort((a, b) => b - a);
    const rows: Row[] = [];
    let i = 0;
    for (; i < order.length && Date.now() < deadline; i += BATCH) {
      const got = await this.client.command([`UID FETCH ${order.slice(i, i + BATCH).join(",")} ${ROW_ITEMS}`], "UID FETCH");
      for (const r of got) {
        const m = fetchMap(r);
        const uid = Number(asText(m?.get("UID")));
        const block = m && findBody(m, "BODY[HEADER");
        if (!m || !uid || !block) continue;
        const h = headerFields(block);
        const from = peopleIn(h.get("from"));
        const out = wayOut(h.get("list-unsubscribe"), h.get("list-unsubscribe-post"));
        const filed = asText(m.get("INTERNALDATE"));
        rows.push({
          uid,
          from: from.addresses[0] ?? "",
          name: from.name,
          to: words(h.get("to")),
          cc: words(h.get("cc")),
          subject: words(h.get("subject")),
          day: Date.parse(`${/\d{1,2}-\w{3}-\d{4}/.exec(filed)?.[0].replace(/-/g, " ")} UTC`),
          time: Date.parse(internalDate(filed) ?? "") || 0,
          size: Number(asText(m.get("RFC822.SIZE"))) || 0,
          unread: !hasFlag(m.get("FLAGS"), "\\Seen"),
          starred: hasFlag(m.get("FLAGS"), "\\Flagged"),
          replied: hasFlag(m.get("FLAGS"), "\\Answered"),
          bulk: isBulkHeader(h),
          files: /^\s*multipart\/mixed/i.test(h.get("content-type") ?? ""),
          ...(out.oneClick ? { leave: "one_click" as const } : out.email ? { leave: "email" as const } : out.link ? { leave: "link" as const } : {}),
        });
      }
    }
    return { rows, left: order.slice(i) };
  }

  /** Everyone the owner has written to, and the owner; `gap` says what could not be read. */
  private async peopleWrittenTo(): Promise<{ known: Set<string>; gap?: string }> {
    const out = new Set([this.address.toLowerCase()]);
    const sent = await this.withRole("Sent");
    for (const box of sent) {
      await this.examine(box.name);
      const uids = await this.find([" ALL"]);
      for (let i = 0; i < uids.length; i += BATCH) {
        const got = await this.client.command([`UID FETCH ${uids.slice(i, i + BATCH).join(",")} (UID BODY.PEEK[HEADER.FIELDS (TO CC BCC)])`], "UID FETCH");
        for (const r of got) {
          const m = fetchMap(r);
          const h = headerFields((m && findBody(m, "BODY[HEADER")) ?? new Uint8Array());
          for (const k of ["to", "cc", "bcc"]) for (const a of peopleIn(h.get(k)).addresses) out.add(a);
        }
      }
    }
    const cut = sent.filter((b) => this.cut.has(b.name)).map((b) => b.name);
    const gap = !sent.length
      ? "There is no Sent folder, so people the owner has written to could not be told apart."
      : cut.length
        ? `Only the newest part of ${cut.join(", ")} could be read, so people the owner last wrote to long ago are not known. Pass older_mail: true to include them.`
        : undefined;
    return { known: out, ...(gap ? { gap } : {}) };
  }

  /** Reads a search for the clean-up tools: one folder, and what a message must be like. */
  private async cleanUpSearch(c: Pick<CleanUpQuery, "mailbox" | "query">) {
    const plan = c.query ? parseQuery(c.query) : { keys: [] as Parts, tree: null };
    if (c.mailbox && plan.mailbox) throw new ImapError("Name the folder either in `mailbox` or in the query, not both.");
    const name = c.mailbox ?? plan.mailbox ?? "INBOX";
    if (name === ALL_MAILBOXES) throw new ImapError("Look at one folder at a time.");
    const mailbox = await this.resolve(name);
    const really = (r: Row) => (!plan.tree || fits(plan.tree, r) !== false) && (!plan.after || r.time >= plan.after);
    return { plan, mailbox, really };
  }

  /** Who fills a folder. `below` goes on from where an earlier call ran out of time. */
  async senders(c: { mailbox?: string; query?: string; by: "address" | "domain"; limit: number; below?: number }, workMs: number) {
    const { plan, mailbox, really } = await this.cleanUpSearch(c);
    const { known } = await this.peopleWrittenTo();
    const total = await this.examine(mailbox);
    const uids = (await this.matches(plan, [])).filter((u) => !c.below || u < c.below);
    const { rows, left } = await this.rows(uids, Date.now() + workMs);
    const list = rows.filter(really);
    const groups = groupSenders(list, c.by, known);
    return {
      mailbox,
      messages_in_folder: total,
      messages_looked_at: rows.length,
      ...(list.length < rows.length ? { messages_that_match: list.length } : {}),
      ...(left.length ? { messages_not_looked_at_yet: left.length, continue_with_below_uid: left[0] + 1 } : {}),
      senders_found: groups.length,
      senders: groups.slice(0, c.limit),
      ...this.olderNote(),
    };
  }

  /** Works out exactly which messages a clean-up would move. Changes nothing. */
  async planCleanUp(c: CleanUpQuery, workMs: number): Promise<{ plan: CleanUpPlan; summary: object }> {
    const senders = (c.senders ?? []).map(senderKey);
    const except = (c.except_senders ?? []).map(senderKey);
    const { plan, mailbox, really } = await this.cleanUpSearch(c);
    if (!plan.tree && !senders.length) throw new ImapError("Say what to clear out: a query, senders, or both.");
    const role = (await this.listMailboxes()).find((b) => b.name === mailbox)?.special_use;
    if (role === "Trash" || role === "Drafts") throw new ImapError(`Nothing is cleared out of ${mailbox} from here.`);
    const to = await this.resolve(c.to ?? "trash");
    if (to === mailbox) throw new ImapError(`Those messages are already in ${to}.`);
    if (to === "INBOX") throw new ImapError("A clean-up can't fill the Inbox.");

    const { known, gap } = await this.peopleWrittenTo();
    await this.examine(mailbox);
    const validity = this.validity;
    const uids = new Set<number>();
    if (senders.length) {
      for (const s of senders) for (const uid of await this.matches(plan, [" FROM ", astring(s)])) uids.add(uid);
    } else {
      for (const uid of await this.matches(plan, [])) uids.add(uid);
    }
    for (const uid of c.except_uids ?? []) uids.delete(uid);
    const wanted = [...uids].filter((u) => !c.below || u < c.below).sort((a, b) => b - a);
    const { rows, left } = await this.rows(wanted.slice(0, MAX_PLAN), Date.now() + workMs);
    // The server's search is only a first cut: every message is checked against what was asked.
    const from = (r: Row, list: string[]) => list.some((s) => (s.includes("@") ? r.from === s : r.from.endsWith(`@${s}`) || r.from.endsWith(`.${s}`)));
    const verdict = sortOut(rows.filter((r) => really(r) && (!senders.length || from(r, senders)) && !from(r, except)), known, c.include ?? []);
    const later = [...left, ...wanted.slice(MAX_PLAN)];
    const unsure = plan.tree ? [...new Set(onlyTheServerKnows(plan.tree))] : [];
    return {
      plan: { mailbox, to, deep: this.deep, validity, items: verdict.go.map((r) => [r.uid, r.size]), done: 0, moved: 0, include: c.include ?? [] },
      summary: {
        from: mailbox,
        to,
        ...summarise(verdict),
        ...(gap ? { people_note: gap } : {}),
        ...(unsure.length ? { search_note: `Whether a message holds ${unsure.map((u) => `"${u}"`).join(", ")} somewhere in its text rests on ${provider.title}'s own search, which can miss some.` } : {}),
        ...(later.length ? { not_looked_at_yet: later.length, continue_with_below_uid: later[0] + 1 } : {}),
        ...this.olderNote(),
      },
    };
  }

  /**
   * Moves the messages of a plan, batch by batch, until done or out of time. A message that
   * is gone, is not the one planned, or has been starred or answered since, stays where it is.
   */
  async runCleanUp(plan: CleanUpPlan, deadline: number, record: (at: number, part: number, moved: [number, number][]) => Promise<unknown>) {
    await this.open(plan.mailbox, "SELECT");
    if (this.validity !== plan.validity) throw new ImapError("The folder has been rebuilt since this plan was made, so nothing was moved. Make the plan again.");
    if (!(await this.capable("MOVE"))) throw new ImapError("This server cannot move messages in one step, so nothing was moved.");
    let [moved, gone, canUndo] = [0, 0, 0];
    const stay = { marked: 0, changed: 0, refused: 0 };
    let paused = false;
    while (plan.done < plan.items.length && Date.now() < deadline) {
      const whole = plan.items.slice(plan.done, plan.done + BATCH);
      const before = new Set(plan.part_moved);
      const batch = new Map(whole.filter(([uid]) => !before.has(uid)));
      const now = batch.size ? await this.sizes([...batch.keys()]) : new Map<number, { size: number; flags: ImapValue | undefined }>();
      const go: number[] = [];
      const held = { marked: 0, changed: 0 };
      for (const [uid, m] of now) {
        if ((!plan.include.includes("starred") && hasFlag(m.flags, "\\Flagged")) || (!plan.include.includes("replied") && hasFlag(m.flags, "\\Answered"))) held.marked++;
        else if (m.size !== batch.get(uid)) held.changed++;
        else go.push(uid);
      }
      const { left, todo } = await this.moveAll(go, plan.to, deadline, async (uids, there) => {
        // Written down after each step, so that a lost connection loses as little as possible.
        moved += uids.length;
        plan.moved += uids.length;
        plan.part_moved = [...(plan.part_moved ?? []), ...uids];
        const back = [...there].flatMap(([uid, now]): [number, number][] => (batch.has(uid) ? [[now, batch.get(uid)!]] : []));
        canUndo += back.length;
        if (!back.length) return;
        // Counted first: a number used twice would lose the earlier record.
        const part = plan.part ?? 0;
        plan.part = part + 1;
        await record(plan.done, part, back);
      });
      if (todo.length) {
        paused = Date.now() < deadline;
        break;
      }
      gone += batch.size - now.size;
      stay.marked += held.marked;
      stay.changed += held.changed;
      stay.refused += left.length;
      plan.done += whole.length;
      delete plan.part;
      delete plan.part_moved;
    }
    const kept = stay.marked + stay.changed + stay.refused;
    const why = [
      ...(stay.marked ? [`${stay.marked} starred or answered since the plan`] : []),
      ...(stay.changed ? [`${stay.changed} no longer the size they had in the plan`] : []),
      ...(stay.refused ? [`${stay.refused} that ${provider.title} did not move`] : []),
    ];
    return {
      from: plan.mailbox,
      to: plan.to,
      moved,
      ...(kept ? { left_in_place: kept, left_why: why.join(", ") } : {}),
      ...(gone ? { no_longer_there: gone } : {}),
      ...(gone && plan.broke_off ? { note: `An earlier call of this plan broke off, so some of those no longer there may be in ${plan.to}, where undo_clean_up may not find them.` } : {}),
      remaining: plan.items.length - Math.min(plan.done, plan.items.length) - (plan.part_moved?.length ?? 0),
      ...(paused ? { paused: `${provider.title} would not move more just now. Wait a few minutes, then call again.` } : {}),
      ...(canUndo < moved ? { cannot_be_undone_from_here: moved - canUndo } : {}),
    };
  }

  /**
   * Moves messages out of the open folder, a few at a time. `left` are those the server would not
   * move, `todo` those it was not asked about because the time was up or it stopped answering well.
   */
  private async moveAll(uids: number[], to: string, until: number, tell: (moved: number[], there: Map<number, number>) => Promise<void> = async () => {}) {
    const dest = astring(encodeMailbox(to));
    const left: number[] = [];
    let todo = uids;
    for (let failed = 0; todo.length && Date.now() < until; ) {
      const step = todo.slice(0, MOVE_STEP);
      let there = new Map<number, number>();
      let no = false;
      try {
        const { untagged, ok } = await this.client.run([`UID MOVE ${step.join(",")} `, dest], "UID MOVE");
        there = copyUids([ok, ...untagged.map((u) => u.text)]);
      } catch (err) {
        // A server that is busy says NO and stays on the line; anything else is a lost connection.
        if (!(err instanceof ImapError) || !err.message.startsWith("NO ")) throw err;
        no = true;
      }
      // Whatever it answered, go by what is still in the folder.
      const still = await this.present(step);
      const moved = step.filter((uid) => !still.has(uid));
      if (moved.length) await tell(moved, there);
      if (no) {
        todo = todo.filter((uid) => !step.includes(uid) || still.has(uid));
        if (++failed > 2) break;
        await new Promise((r) => setTimeout(r, failed * 2000));
      } else {
        failed = 0;
        // Moved in part: ask again for the rest. Not at all: those stay.
        if (!moved.length) left.push(...step);
        todo = todo.filter((uid) => !step.includes(uid) || (moved.length > 0 && still.has(uid)));
      }
    }
    return { left, todo };
  }

  /**
   * Moves messages of an earlier clean-up back, if they are still the same ones. The record pairs
   * numbers and sizes as the server named them, and Yahoo names them in the wrong order, so a
   * message counts as ours when its size is anywhere in the record, each size used once.
   */
  async putBack(from: string, to: string, items: [number, number][], until: number) {
    await this.open(from, "SELECT");
    const now = await this.sizes(items.map(([uid]) => uid));
    const sizes = new Map<number, number>();
    for (const [, size] of items) sizes.set(size, (sizes.get(size) ?? 0) + 1);
    const go = items.flatMap(([uid]) => {
      const size = now.get(uid)?.size;
      const n = size === undefined ? 0 : (sizes.get(size) ?? 0);
      if (!n) return [];
      sizes.set(size!, n - 1);
      return [uid];
    });
    const { left, todo } = await this.moveAll(go, to, until);
    const later = new Set(todo);
    return { put_back: go.length - left.length - todo.length, todo: go.filter((uid) => later.has(uid)).map((uid): [number, number] => [uid, now.get(uid)!.size]) };
  }

  /** The newest message this server shows in a folder, to recognise the folder by on another server. */
  async print(name: string): Promise<FolderPrint | null> {
    const mailbox = await this.resolve(name);
    const exists = await this.examine(mailbox);
    if (!exists) return null;
    const rows = await this.client.command([`FETCH ${exists} ${ROW_ITEMS}`], "FETCH");
    const m = rows.map(fetchMap).find(Boolean);
    const [uid, size] = [Number(asText(m?.get("UID"))), Number(asText(m?.get("RFC822.SIZE")))];
    return uid && size && this.validity ? { mailbox, validity: this.validity, uid, size } : null;
  }

  /** Whether uids of that folder mean the same messages here. */
  async numbersAlike(p: FolderPrint): Promise<boolean> {
    await this.examine(p.mailbox);
    return this.validity === p.validity && (await this.sizes([p.uid])).get(p.uid)?.size === p.size;
  }

  private async sizes(uids: number[]): Promise<Map<number, { size: number; flags: ImapValue | undefined }>> {
    if (!uids.length) return new Map();
    const rows = await this.client.command([`UID FETCH ${uids.join(",")} ${ROW_ITEMS}`], "UID FETCH");
    const want = new Set(uids);
    const out = new Map<number, { size: number; flags: ImapValue | undefined }>();
    for (const r of rows) {
      const m = fetchMap(r);
      const uid = Number(asText(m?.get("UID")));
      if (want.has(uid)) out.set(uid, { size: Number(asText(m?.get("RFC822.SIZE"))) || 0, flags: m?.get("FLAGS") });
    }
    return out;
  }

  /** What tells messages of the open folder apart: size and main headers. */
  private async looks(uids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (!uids.length) return out;
    for (const r of await this.client.command([`UID FETCH ${uids.join(",")} ${ROW_ITEMS}`], "UID FETCH")) {
      const m = fetchMap(r);
      const uid = Number(asText(m?.get("UID")));
      const block = m && findBody(m, "BODY[HEADER");
      if (uids.includes(uid) && block) out.set(uid, `${asText(m.get("RFC822.SIZE"))} ${new TextDecoder("latin1").decode(block)}`);
    }
    return out;
  }

  /** Finds out which new number each moved message got, where the server's own answer mixes them up. */
  private async pairUp(old: Map<number, string>, fresh: number[], to: string): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    try {
      await this.examine(to);
      const there = await this.looks(fresh);
      for (const [uid, look] of old) {
        const hit = [...there].find(([, l]) => l === look);
        if (!hit) continue;
        out.set(uid, hit[0]);
        there.delete(hit[0]);
      }
    } catch {
      // The messages have moved all the same; better no new number than a wrong one.
      return new Map();
    }
    return out;
  }

  /** How to leave the mailing list a message came from. */
  async waysOut(name: string, uid: number): Promise<{ from: string; subject: string; junk: boolean; signed: boolean; ways: WayOut } | null> {
    const mailbox = await this.resolve(name);
    const junk = (await this.withRole("Junk")).some((b) => b.name === mailbox);
    await this.examine(mailbox);
    const rows = await this.client.command([`UID FETCH ${uid} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT AUTHENTICATION-RESULTS LIST-UNSUBSCRIBE LIST-UNSUBSCRIBE-POST)])`], "UID FETCH");
    const m = rows.map(fetchMap).find((x) => Number(asText(x?.get("UID"))) === uid);
    const block = m && findBody(m, "BODY[HEADER");
    if (!block) return null;
    const h = headerFields(block);
    return {
      from: words(h.get("from")),
      subject: words(h.get("subject")),
      junk,
      signed: signed(h.get("authentication-results")),
      ways: wayOut(h.get("list-unsubscribe"), h.get("list-unsubscribe-post")),
    };
  }

  // ---- changing mail (write sessions only) -----------------------------------

  /** Which of these uids exist in the open folder. */
  private async present(uids: number[]): Promise<Map<number, ImapValue | undefined>> {
    const rows = await this.client.command([`UID FETCH ${uids.join(",")} (UID FLAGS)`], "UID FETCH");
    const out = new Map<number, ImapValue | undefined>();
    for (const r of rows) {
      const m = fetchMap(r);
      const uid = Number(asText(m?.get("UID")));
      if (uids.includes(uid)) out.set(uid, m?.get("FLAGS"));
    }
    return out;
  }

  private async capable(name: string): Promise<boolean> {
    this.capabilities ??= (await this.client.command(["CAPABILITY"], "CAPABILITY")).flatMap((r) => r.tokens.map((t) => asText(t).toUpperCase()));
    return this.capabilities.includes(name);
  }

  /** Sets or clears flags and returns how the messages now stand. */
  async setFlags(name: string, uids: number[], change: { read?: boolean; flagged?: boolean; replied?: true; forwarded?: true }) {
    const mailbox = await this.resolve(name);
    await this.open(mailbox, "SELECT");
    const before = await this.present(uids);
    const set = [...before.keys()].join(",");
    const store = async (flag: string, on: boolean | undefined) => {
      if (set && on !== undefined) await this.client.command([`UID STORE ${set} ${on ? "+" : "-"}FLAGS.SILENT (${flag})`], "UID STORE");
    };
    await store("\\Seen", change.read);
    await store("\\Flagged", change.flagged);
    await store("\\Answered", change.replied);
    await store("$Forwarded", change.forwarded);
    const after = set ? await this.present([...before.keys()]) : before;
    return {
      mailbox,
      messages: [...after].map(([uid, flags]) => ({ uid, unread: !hasFlag(flags, "\\Seen"), flagged: hasFlag(flags, "\\Flagged") })),
      ...notFound(uids, before),
    };
  }

  /** Marks the message with this Message-ID as answered, wherever it is. */
  async markReplied(messageId: string): Promise<void> {
    for (const box of await this.withoutRole("Junk", "Notes", "Drafts", "Sent", "All")) {
      await this.examine(box.name);
      const [uid] = await this.find([` HEADER Message-ID ${quote(messageId)}`]);
      if (uid) {
        await this.setFlags(box.name, [uid], { replied: true });
        return;
      }
    }
  }

  /** Moves messages to another folder. They get new uids there, which are returned when the server says. */
  async move(name: string, uids: number[], to: string) {
    const mailbox = await this.resolve(name);
    const target = await this.resolve(to);
    if (mailbox === target) throw new ImapError(`Those messages are already in ${target}.`);
    await this.open(mailbox, "SELECT");
    const before = await this.present(uids);
    const set = [...before.keys()].join(",");
    let moved = new Map<number, number>();
    const looks = provider.loosePairs && before.size > 1 ? await this.looks([...before.keys()]) : null;
    if (set) {
      const dest = astring(encodeMailbox(target));
      if (await this.capable("MOVE")) {
        const { untagged, ok } = await this.client.run([`UID MOVE ${set} `, dest], "UID MOVE");
        moved = copyUids([ok, ...untagged.map((u) => u.text)]);
      } else if (await this.capable("UIDPLUS")) {
        const { ok } = await this.client.run([`UID COPY ${set} `, dest], "UID COPY");
        moved = copyUids([ok]);
        await this.client.command([`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`], "UID STORE");
        await this.client.command([`UID EXPUNGE ${set}`], "UID EXPUNGE");
      } else {
        throw new ImapError("This server cannot move single messages safely, so nothing was moved.");
      }
    }
    if (looks) moved = await this.pairUp(looks, [...moved.values()], target);
    return {
      from: mailbox,
      to: target,
      moved: [...before.keys()].map((uid) => ({ uid, ...(moved.has(uid) ? { new_uid: moved.get(uid) } : {}) })),
      ...notFound(uids, before),
    };
  }

  async trash(name: string, uids: number[]) {
    return this.move(name, uids, await this.folderFor("Trash"));
  }

  async createMailbox(name: string) {
    const clean = name.trim();
    if (!clean || /[\r\n\0*%"\\]/.test(clean)) throw new ImapError("That folder name can't be used.");
    if ((await this.listMailboxes()).some((b) => b.name.toLowerCase() === clean.toLowerCase())) throw new ImapError(`There is already a folder "${clean}".`);
    await this.client.command(["CREATE ", astring(encodeMailbox(clean))], "CREATE");
    this.mailboxCache = null;
    return { created: clean };
  }

  private async folderFor(role: "Trash" | "Sent" | "Drafts"): Promise<string> {
    const [box] = await this.withRole(role);
    if (!box) throw new ImapError(`${provider.title} shows no ${role} folder.`);
    return box.name;
  }

  /** Files a message in Drafts or Sent and returns where it went. */
  async file(role: "Sent" | "Drafts", raw: Uint8Array, messageId: string): Promise<{ mailbox: string; uid: number | null }> {
    const mailbox = await this.folderFor(role);
    const byId = async () => {
      await this.examine(mailbox);
      return (await this.find([` HEADER Message-ID ${quote(messageId)}`]))[0] ?? null;
    };
    // Some servers file sent mail themselves, so look before adding a second copy.
    if (role === "Sent") {
      for (let i = 0; i < (provider.mayFileSent ? 3 : 1); i++) {
        if (i) await new Promise((r) => setTimeout(r, 1500));
        const there = provider.mayFileSent ? await this.newestWithId(mailbox, messageId) : await byId();
        if (there) return { mailbox, uid: there };
      }
    }
    const flags = role === "Drafts" ? "(\\Draft \\Seen)" : "(\\Seen)";
    // Some servers refuse a message that doesn't end in a line break.
    const ended = raw[raw.byteLength - 1] === 10;
    if (!ended) {
      const whole = new Uint8Array(raw.byteLength + 2);
      whole.set(raw);
      whole.set([13, 10], raw.byteLength);
      raw = whole;
    }
    const { ok } = await this.client.run(["APPEND ", astring(encodeMailbox(mailbox)), ` ${flags} `, raw], "APPEND");
    const uid = Number(/\[APPENDUID \d+ (\d+)\]/i.exec(ok)?.[1]) || (await byId());
    return { mailbox, uid };
  }

  /** Looks for a Message-ID among the last few messages of a folder, where a search may lag behind. */
  private async newestWithId(mailbox: string, messageId: string): Promise<number | null> {
    const exists = await this.examine(mailbox);
    if (!exists) return null;
    const rows = await this.client.command([`FETCH ${Math.max(1, exists - 9)}:${exists} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])`], "FETCH");
    for (const r of rows) {
      const m = fetchMap(r);
      if (m && headerFields(findBody(m, "BODY[HEADER") ?? new Uint8Array()).get("message-id") === messageId) return Number(asText(m.get("UID"))) || null;
    }
    return null;
  }

  /** The original message behind a reply or a forward, or the draft about to be sent. */
  async original(name: string, uid: number): Promise<{ mailbox: string; role: string; raw: Uint8Array; email: Email; text: string; mine: boolean; files: AttachmentContent[] } | null> {
    const mailbox = await this.resolve(name);
    const loaded = await this.load(mailbox, uid);
    if (!loaded) return null;
    if (loaded.truncated) throw new ImapError("That message is too large to reply to, forward or send from here.");
    const role = (await this.listMailboxes()).find((b) => b.name === mailbox)?.special_use ?? "";
    const { email, raw } = loaded;
    const from = addresses(email.from ? [email.from] : []);
    return {
      mailbox,
      role,
      raw,
      email,
      text: bodyOf(email, { format: "auto", fullLinks: true }).text,
      mine: role === "Sent" || from.includes(this.address.toLowerCase()),
      files: attachmentsOf(email),
    };
  }

  /** Fetches and parses one whole message, without marking it as read. */
  private async load(mailbox: string, uid: number, maxBytes = MAX_FETCH_BYTES) {
    await this.examine(mailbox);
    const sizeRows = await this.client.command(
      [`UID FETCH ${uid} (UID FLAGS INTERNALDATE RFC822.SIZE)`],
      "UID FETCH",
    );
    const meta = sizeRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    if (!meta) return null;
    const size = Number(asText(meta.get("RFC822.SIZE"))) || 0;
    const truncated = size > maxBytes;
    const item = truncated ? `BODY.PEEK[]<0.${maxBytes}>` : "BODY.PEEK[]";
    const bodyRows = await this.client.command([`UID FETCH ${uid} (UID ${item})`], "UID FETCH");
    const map = bodyRows.map(fetchMap).find((m) => m && Number(asText(m.get("UID"))) === uid);
    const raw = map ? findBody(map) : null;
    if (!raw) return null;
    return { meta, size, truncated, raw, email: await PostalMime.parse(raw) };
  }

  async read(name: string, uid: number, opts: ReadOptions): Promise<MessageDetail | null> {
    const mailbox = await this.resolve(name);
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
      in_reply_to: email.inReplyTo ?? null,
      unread: !hasFlag(meta.get("FLAGS"), "\\Seen"),
      flagged: hasFlag(meta.get("FLAGS"), "\\Flagged"),
      replied: hasFlag(meta.get("FLAGS"), "\\Answered"),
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
  async attachment(name: string, uid: number, index: number): Promise<AttachmentContent | null> {
    const loaded = await this.load(await this.resolve(name), uid);
    return loaded ? (attachmentsOf(loaded.email)[index] ?? null) : null;
  }

  private async parseSummaries(rows: { tokens: ImapValue[] }[], mailbox: string): Promise<MessageSummary[]> {
    const out: MessageSummary[] = [];
    for (const r of rows) {
      const m = fetchMap(r);
      if (!m) continue;
      const uid = Number(asText(m.get("UID")));
      if (!uid) continue;
      const email = await parseHead(m);
      const structure = m.get("BODYSTRUCTURE");
      const files = Array.isArray(structure) ? fileNames(structure) : [];
      const cc = addr(email.cc ?? []);
      const snippet = snippetOf(email);
      out.push({
        mailbox,
        uid,
        date: (email.date && safeIso(email.date)) || internalDate(m.get("INTERNALDATE")),
        from: addr(email.from ? [email.from] : []),
        to: addr(email.to ?? []),
        ...(cc ? { cc } : {}),
        subject: email.subject ?? "",
        unread: !hasFlag(m.get("FLAGS"), "\\Seen"),
        flagged: hasFlag(m.get("FLAGS"), "\\Flagged"),
        replied: hasFlag(m.get("FLAGS"), "\\Answered"),
        ...(isBulk(email) ? { bulk: true } : {}),
        size_bytes: Number(asText(m.get("RFC822.SIZE"))) || null,
        ...(files.length ? { attachments: files } : {}),
        ...(snippet ? { snippet } : {}),
      });
    }
    return out;
  }
}

// ---- helpers ----------------------------------------------------------------

const roleOf = (name: string): string | undefined => provider.roles?.[name.toLowerCase()] ?? ROLES[name.toLowerCase()];

/** Turns `* n FETCH (K V K V ...)` into a map of upper-cased keys. */
export function fetchMap(r: { tokens: ImapValue[] }): Map<string, ImapValue> | null {
  const [, word, list] = r.tokens;
  if (asText(word).toUpperCase() !== "FETCH" || !Array.isArray(list)) return null;
  return pairs(list);
}

function pairs(list: ImapValue[]): Map<string, ImapValue> {
  const m = new Map<string, ImapValue>();
  for (let i = 0; i + 1 < list.length; i += 2) {
    m.set(asText(list[i]).toUpperCase(), list[i + 1]);
  }
  return m;
}

function findBody(m: Map<string, ImapValue>, prefix = "BODY["): Uint8Array | null {
  for (const [k, v] of m) {
    if (k.startsWith(prefix)) {
      if (v instanceof Uint8Array) return v;
      if (typeof v === "string") return new TextEncoder().encode(v);
    }
  }
  return null;
}

/** The fetched headers, with the start of the body when that was fetched too. */
async function parseHead(m: Map<string, ImapValue>): Promise<Email> {
  const head = findBody(m, "BODY[HEADER") ?? new Uint8Array();
  const text = findBody(m, "BODY[TEXT]") ?? new Uint8Array();
  // A header block should end with an empty line; make sure of it so the parser sees where the body starts.
  const ended = head.byteLength >= 4 && new TextDecoder("latin1").decode(head.subarray(-4)) === "\r\n\r\n";
  const gap = ended ? 0 : 2;
  const whole = new Uint8Array(head.byteLength + gap + text.byteLength);
  whole.set(head);
  if (gap) whole.set([13, 10], head.byteLength);
  whole.set(text, head.byteLength + gap);
  return PostalMime.parse(whole);
}

function snippetOf(email: Email): string {
  const plain = tidy(email.text ?? "");
  const html = email.html ? htmlToText(email.html) : "";
  const text = shortenLinks(plain.length < 80 && html.length > plain.length ? html : plain || html).replace(/\s+/g, " ").trim();
  return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS)}…` : text;
}

/** Names of the files in a BODYSTRUCTURE: parts sent as attachments, not pictures inside the text. */
export function fileNames(node: ImapValue[]): string[] {
  const out: string[] = [];
  const nameIn = (params: ImapValue | undefined): string | null => {
    if (!Array.isArray(params)) return null;
    for (let i = 0; i + 1 < params.length; i += 2) {
      const key = asText(params[i]).toLowerCase();
      if (/^(file)?name\*?$/.test(key)) return decodeName(asText(params[i + 1]));
    }
    return null;
  };
  const walk = (n: ImapValue[]) => {
    if (Array.isArray(n[0])) {
      for (const c of n) if (Array.isArray(c) && (Array.isArray(c[0]) || typeof c[1] === "string")) walk(c);
      return;
    }
    const disposition = n.slice(3).find((v) => Array.isArray(v) && /^(attachment|inline)$/i.test(asText(v[0]))) as ImapValue[] | undefined;
    const kind = asText(disposition?.[0]).toLowerCase();
    const type = asText(n[0]).toLowerCase();
    const name = nameIn(disposition?.[1]) ?? nameIn(n[2]);
    if (kind === "attachment" || (name && kind !== "inline" && type !== "text")) out.push(name ?? `${type}/${asText(n[1]).toLowerCase()}`);
  };
  walk(node);
  return out;
}

function decodeName(s: string): string {
  const ext = /^[\w-]+'[^']*'(.*)$/.exec(s);
  if (ext) {
    try {
      return decodeURIComponent(ext[1]);
    } catch {
      return ext[1];
    }
  }
  return s.includes("=?") ? decodeWords(s) : s;
}

function hasFlag(flags: ImapValue | undefined, flag: string): boolean {
  return Array.isArray(flags) && flags.some((f) => asText(f).toLowerCase() === flag.toLowerCase());
}

/** Senders nobody answers. */
const AUTOMATIC = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|noreply|donotreply|mailer-daemon|postmaster|notifications?|alerts?)\b|[._+-]no[._-]?reply@/i;

/** How banks, shops and the like say it in the text. */
const NO_REPLY_WORDS = ["not reply to this", "not reply this", "not reply directly", "system generated", "system-generated", "automatically generated", "auto-generated", "computer generated", "computer-generated"];

function isBulk(email: Email): boolean {
  return (email.headers ?? []).some(
    ({ key, value }) =>
      key === "list-unsubscribe" ||
      key === "list-id" ||
      (key === "precedence" && /bulk|list|junk/i.test(value)) ||
      (key === "auto-submitted" && !/^\s*no\b/i.test(value)),
  );
}

/** The ids a message answers, oldest first. */
export function refsOf(email: Email): string[] {
  return [...new Set([...idsIn(email.references), ...idsIn(email.inReplyTo)])];
}

/**
 * The same message can be in two folders, such as Sent and Inbox: keep the copy that isn't in Trash.
 * A draft in Trash was replaced, sent or thrown away: it says nothing, unless it is the one asked for.
 */
function dedupe(list: Head[], asked?: Head): Head[] {
  const best = new Map<string, Head>();
  for (const h of list) {
    if (h.draft && h.role === "Trash" && h !== asked) continue;
    const key = h.message_id ?? `${h.mailbox}\n${h.uid}`;
    const old = best.get(key);
    if (!old || (old.role === "Trash" && h.role !== "Trash")) best.set(key, h);
  }
  return [...best.values()];
}

function notFound(uids: number[], present: Map<number, unknown>) {
  const missing = uids.filter((u) => !present.has(u));
  return missing.length ? { not_found: missing } : {};
}

/** Old uid to new uid, from the server's COPYUID code. */
export function copyUids(texts: string[]): Map<number, number> {
  const expand = (set: string) =>
    set.split(",").flatMap((r) => {
      const [a, b = a] = r.split(":").map(Number);
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      return hi - lo > 5000 ? [] : Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
    });
  const out = new Map<number, number>();
  for (const t of texts) {
    const m = /\[COPYUID \d+ ([\d:,]+) ([\d:,]+)\]/i.exec(t);
    if (!m) continue;
    const [from, to] = [expand(m[1]), expand(m[2])];
    if (from.length === to.length) from.forEach((uid, i) => out.set(uid, to[i]));
  }
  return out;
}

function ignoreRefusal(err: unknown): [] {
  // The server said no to this one command; a lost connection still has to surface.
  if (err instanceof ImapError && /^(NO|BAD)\b/.test(err.message)) return [];
  throw err;
}

/** A search key for a day, or for an exact moment that the caller must also check. */
function sinceKey(since: string): { key: string; exact: number } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) return { key: `SINCE ${imapDate(since)}`, exact: 0 };
  const exact = Date.parse(since);
  if (Number.isNaN(exact)) throw new ImapError(`"${since}" is not a date or a date and time.`);
  return { key: sinceMoment(exact), exact };
}

type Addr = { name?: string; address?: string; group?: Addr[] };
const flatten = (list: Addr[]): Addr[] => list.flatMap((a) => a.group ?? [a]);

export function addresses(list: Addr[]): string[] {
  return flatten(list).flatMap((a) => (a.address ? [a.address.toLowerCase()] : []));
}

function addr(list: Addr[]): string {
  return flatten(list)
    .map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address || a.name || ""))
    .filter(Boolean)
    .join(", ");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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
      ...(a.contentId ? { content_id: a.contentId } : {}),
      bytes,
    };
  });
}

async function describeAttachments(files: AttachmentContent[], withText: boolean): Promise<AttachmentInfo[]> {
  const out: AttachmentInfo[] = [];
  let left = MAX_TEXT_ALL_FILES;
  for (const { bytes, content_id: _id, ...info } of files) {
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

function bodyOf(email: Email, opts: Pick<ReadOptions, "format" | "fullLinks">): { text: string; format: MessageDetail["body_format"] } {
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
