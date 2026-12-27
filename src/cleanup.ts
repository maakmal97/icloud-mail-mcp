// Clearing out a full mailbox: who fills it, what may go, and leaving a mailing list.
// Everything here only decides; mail.ts does the moving.
import { addressParser, decodeWords } from "postal-mime";

/** One message as a clean-up sees it: headers only, no text. */
export interface Row {
  uid: number;
  from: string;
  name: string;
  to: string;
  cc: string;
  subject: string;
  /** The day the server filed it, as written, for whole-day comparisons. */
  day: number;
  time: number;
  size: number;
  unread: boolean;
  starred: boolean;
  replied: boolean;
  bulk: boolean;
  /** Carries files, as far as its type says. */
  files: boolean;
  leave?: "one_click" | "email" | "link";
}

export const ROW_FIELDS = "FROM TO CC SUBJECT CONTENT-TYPE LIST-ID LIST-UNSUBSCRIBE LIST-UNSUBSCRIBE-POST PRECEDENCE AUTO-SUBMITTED";

/** Header fields by lower-case name, first one wins; much lighter than parsing whole messages. */
export function headerFields(block: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of new TextDecoder().decode(block).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    const name = line.slice(0, at).trim().toLowerCase();
    if (at > 0 && !out.has(name)) out.set(name, line.slice(at + 1).trim());
  }
  return out;
}

export const words = (v: string | undefined) => (v?.includes("=?") ? decodeWords(v) : (v ?? ""));

/** Every address in a header, lower case, with the name of the first. */
export function peopleIn(header: string | undefined): { addresses: string[]; name: string } {
  if (!header) return { addresses: [], name: "" };
  const list = addressParser(header).flatMap((a) => ("group" in a && a.group ? a.group : [a]));
  return { addresses: list.flatMap((a) => (a.address ? [a.address.toLowerCase()] : [])), name: words(list[0]?.name).trim() };
}

export function isBulkHeader(h: Map<string, string>): boolean {
  return h.has("list-unsubscribe") || h.has("list-id") || /bulk|list|junk/i.test(h.get("precedence") ?? "") || !/^\s*(no\b|$)/i.test(h.get("auto-submitted") ?? "");
}

// ---- leaving a mailing list --------------------------------------------------

export interface WayOut {
  /** Takes the owner off the list with one request (RFC 8058). */
  oneClick?: string;
  email?: { to: string; subject: string; body: string };
  /** A page for the owner to open. */
  link?: string;
}

/** An address on the open internet: no bare numbers, no local names, no odd ports. */
export function publicHttps(link: string): boolean {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return u.protocol === "https:" && !u.port && !u.username && !u.password && /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(host) && !/(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(host);
}

export function wayOut(listUnsubscribe: string | undefined, post: string | undefined): WayOut {
  const out: WayOut = {};
  for (const [, raw] of (listUnsubscribe ?? "").matchAll(/<([^<>]+)>/g)) {
    const link = raw.replace(/\s+/g, "");
    if (/^https?:/i.test(link)) {
      out.link ??= link;
      if (/^\s*List-Unsubscribe\s*=\s*One-Click\s*$/i.test(post ?? "") && publicHttps(link)) out.oneClick ??= link;
    } else if (/^mailto:/i.test(link) && !out.email) {
      try {
        const u = new URL(link);
        const to = decodeURIComponent(u.pathname);
        if (/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to)) out.email = { to, subject: u.searchParams.get("subject") || "unsubscribe", body: u.searchParams.get("body") || "unsubscribe" };
      } catch {
        /* not an address */
      }
    }
  }
  return out;
}

/** Whether the mail service itself vouches that the sender signed this message. */
export const signed = (results: string | undefined) => /^\s*(?:[\w-]+\.)*(?:yahoo|aol)\.(?:com|net)\b[^;]*;/i.test(results ?? "") && /\bdkim=pass\b/i.test(results ?? "");

/** The one request RFC 8058 defines. Follows nothing and reads nothing back. */
export async function oneClick(link: string, send: typeof fetch = fetch): Promise<{ ok: boolean; status: number }> {
  if (!publicHttps(link)) throw new Error("That unsubscribe link does not go to a public website, so it was not used.");
  const res = await send(link, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
    signal: AbortSignal.timeout(20_000),
  });
  await res.body?.cancel().catch(() => {});
  return { ok: res.status >= 200 && res.status < 300, status: res.status };
}

/** What a sender list may hold: a whole address, also as "Name <address>", or a domain. */
export function senderKey(text: string): string {
  const s = text.trim().toLowerCase();
  const key = (/<([^<>]+)>\s*$/.exec(s)?.[1] ?? s).trim().replace(/^@/, "");
  if (!/^(?:[^\s@<>,;"]+@)?(?:[a-z0-9_-]+\.)+[a-z0-9-]{2,}$/.test(key)) throw new Error(`"${text}" is not an address or a domain such as shop.com.`);
  return key;
}

// ---- who fills the mailbox ----------------------------------------------------

/** "mail.shop.com.my" and "shop.com.my" are one sender when grouped by domain. */
export function mainDomain(address: string): string {
  const parts = address.slice(address.lastIndexOf("@") + 1).split(".");
  const two = parts.length > 2 && parts[parts.length - 1].length === 2 && /^(com|co|org|net|gov|edu|ac|name)$/.test(parts[parts.length - 2]);
  return parts.slice(two ? -3 : -2).join(".");
}

const mb = (bytes: number) => Math.round(bytes / 104_857.6) / 10;
const iso = (time: number) => (time ? new Date(time).toISOString().slice(0, 10) : null);

export function groupSenders(rows: Row[], by: "address" | "domain", known: Set<string>) {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = r.from ? (by === "domain" ? mainDomain(r.from) : r.from) : "(no sender)";
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  return [...groups]
    .map(([sender, list]) => {
      list.sort((a, b) => b.time - a.time);
      const out = list.find((r) => r.leave);
      return {
        sender,
        name: list[0].name,
        messages: list.length,
        unread: list.filter((r) => r.unread).length,
        newsletters: list.filter((r) => r.bulk).length,
        size_mb: mb(list.reduce((n, r) => n + r.size, 0)),
        oldest: iso(list[list.length - 1].time),
        newest: iso(list[0].time),
        subjects: [...new Set(list.map((r) => r.subject))].slice(0, 3),
        ...(list.some((r) => known.has(r.from)) ? { you_have_written_to_them: true } : {}),
        ...(out ? { unsubscribe: { how: out.leave, uid: out.uid } } : {}),
      };
    })
    .sort((a, b) => b.messages - a.messages || a.sender.localeCompare(b.sender));
}

// ---- what may go --------------------------------------------------------------

export type Protection = "starred" | "replied" | "people";

/** Mail that is often wanted later, whoever sent it. */
const KEEPSAKES =
  /\b(order (?:received|confirmed|confirmation|placed|processed|dispatched|shipped|delivered|update|summary|number|no\b|#)|your (?:[\w.]+ )?order (?:has|is|was|from|of|no\b|number|#)|(?:dispatched|shipped)|(?:thanks|thank you) for (?:your |the )?(?:[\w.]+ )?(?:order|purchase|payment|booking)|payment (?:received|confirmation|successful)|pesanan|pembelian|invoices?|receipts?|statements?|contracts?|agreements?|warranty|insurance|policy|tax|refunds?|bookings?|reservations?|itinerary|e-?tickets?|boarding|payslip|salary|offer letter|licen[cs]e|passwords?|recovery|verify|verification|security alert|price change|renew(?:al|s)?|expir(?:es|ing|y)|invois|resit|penyata|cukai|tempahan|insurans|perjanjian|kata laluan)\b/i;

export interface Verdict {
  go: Row[];
  held: Record<Protection, Row[]>;
}

export function sortOut(rows: Row[], known: Set<string>, include: Protection[]): Verdict {
  const held: Verdict["held"] = { starred: [], replied: [], people: [] };
  const go = rows.filter((r) => {
    // One reason lifted does not lift the others.
    const reasons: Protection[] = [...(r.starred ? ["starred" as const] : []), ...(r.replied ? ["replied" as const] : []), ...(known.has(r.from) ? ["people" as const] : [])];
    const why = reasons.find((x) => !include.includes(x));
    if (!why) return true;
    held[why].push(r);
    return false;
  });
  return { go, held };
}

export function summarise({ go, held }: Verdict) {
  const senders = groupSenders(go, "address", new Set());
  const byTime = [...go].sort((a, b) => a.time - b.time);
  const personal = go.filter((r) => !r.bulk);
  const look = go.filter((r) => KEEPSAKES.test(r.subject)).sort((a, b) => b.time - a.time);
  const brief = (r: Row) => ({ uid: r.uid, date: iso(r.time), from: r.from, subject: r.subject.slice(0, 120) });
  const kept = Object.values(held).flat().length;
  return {
    messages: go.length,
    size_mb: mb(go.reduce((n, r) => n + r.size, 0)),
    oldest: iso(byTime[0]?.time ?? 0),
    newest: iso(byTime[byTime.length - 1]?.time ?? 0),
    senders: senders.slice(0, 40).map(({ sender, name, messages, newsletters, subjects }) => ({ sender, name, messages, newsletters, subjects })),
    ...(senders.length > 40 ? { more_senders: senders.length - 40 } : {}),
    not_marked_as_newsletters: personal.length,
    ...(look.length ? { worth_a_look: { messages: look.length, note: "Subjects that suggest a receipt, booking, account or contract. Leave any out with except_uids or except_senders.", examples: look.slice(0, 25).map(brief) } } : {}),
    held_back: {
      messages: kept,
      starred: held.starred.length,
      replied: held.replied.length,
      from_people_you_have_written_to: held.people.length,
      ...(held.people.length ? { people: [...new Set(held.people.map((r) => r.from))].slice(0, 20) } : {}),
    },
  };
}
