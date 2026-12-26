// Gmail-style search text ("from:amy OR from:david newer_than:7d -subject:lunch") as IMAP SEARCH keys.
import { ImapError, astring } from "./imap";

export type Parts = (string | Uint8Array)[];

export interface SearchPlan {
  /** IMAP search keys, joined with spaces; empty means everything. */
  keys: Parts;
  /** Folder named with in: or label:, or "*" for in:anywhere. */
  mailbox?: string;
  /** Exact time limits, which IMAP's whole-day SINCE cannot express. */
  after?: number;
}

type Node =
  | { t: "key"; parts: Parts }
  | { t: "and" | "or"; of: Node[] }
  | { t: "not"; of: Node };

const DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SUPPORTED =
  "from: to: cc: bcc: subject: body: after: before: newer_than: older_than: is:unread|read|starred|replied|unreplied has:attachment larger: smaller: list: rfc822msgid: in:";

export function imapDate(iso: string): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(iso);
  if (!m) throw new ImapError(`Dates must look like 2026-12-31, got "${iso}"`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) throw new ImapError(`Invalid date "${iso}"`);
  return `${day}-${MONTHS[month - 1]}-${m[1]}`;
}

const dayOf = (ms: number) => imapDate(new Date(ms).toISOString().slice(0, 10));

/** SINCE for an exact moment: a day early, because servers compare dates in their own time zone. */
export const sinceMoment = (ms: number) => `SINCE ${dayOf(ms - DAY)}`;

export function parseQuery(query: string, now = Date.now()): SearchPlan {
  const plan: SearchPlan = { keys: [] };
  const s = query;
  let pos = 0;

  const space = () => {
    while (/\s/.test(s[pos] ?? "")) pos++;
  };
  const quoted = (): string => {
    const end = s.indexOf('"', pos + 1);
    const text = s.slice(pos + 1, end < 0 ? s.length : end);
    pos = end < 0 ? s.length : end + 1;
    return text;
  };
  const word = (): string => {
    const m = /^[^\s(){}"]+/.exec(s.slice(pos));
    pos += m?.[0].length ?? 0;
    return m?.[0] ?? "";
  };
  const key = (...parts: Parts): Node => ({ t: "key", parts });
  const and = (of: Node[]): Node => (of.length === 1 ? of[0] : { t: "and", of });

  /** Terms up to a closing bracket. OR binds its two neighbours, as in Gmail. */
  function terms(close: string, top: boolean): Node[] {
    const out: Node[] = [];
    let joinNext = false;
    for (;;) {
      space();
      if (pos >= s.length || s[pos] === close) {
        pos++;
        return out;
      }
      if (s[pos] === ")" || s[pos] === "}") {
        pos++;
        continue;
      }
      if (/^OR(?=[\s(){}"]|$)/.test(s.slice(pos)) || s[pos] === "|") {
        pos += s[pos] === "|" ? 1 : 2;
        joinNext = out.length > 0;
        continue;
      }
      if (/^AND(?=[\s(){}"]|$)/.test(s.slice(pos))) {
        pos += 3;
        continue;
      }
      const alternatives = joinNext || /^\S+\s+(OR\s|\|)/.test(s.slice(pos));
      const node = term(top && !alternatives);
      if (!node) continue;
      const last = out[out.length - 1];
      if (joinNext && last) out[out.length - 1] = last.t === "or" ? { t: "or", of: [...last.of, node] } : { t: "or", of: [last, node] };
      else out.push(node);
      joinNext = false;
    }
  }

  function term(top: boolean): Node | null {
    const c = s[pos];
    if (c === "-" && /\S/.test(s[pos + 1] ?? "")) {
      pos++;
      const node = term(false);
      return node && { t: "not", of: node };
    }
    if (c === "+") pos++;
    if (c === "(") {
      pos++;
      const inner = terms(")", false);
      return inner.length ? and(inner) : null;
    }
    if (c === "{") {
      pos++;
      const inner = terms("}", false);
      return inner.length ? (inner.length === 1 ? inner[0] : { t: "or", of: inner }) : null;
    }
    if (s[pos] === '"') {
      const phrase = quoted();
      return phrase ? key("TEXT ", astring(phrase)) : null;
    }
    const op = /^([a-z0-9_]+):/i.exec(s.slice(pos));
    // "http://…" or "10:30" is text, not an operator.
    if (!op || /^\d+$/.test(op[1]) || s.startsWith("//", pos + op[0].length)) {
      const w = word();
      if (!w) pos++;
      return w ? key("TEXT ", astring(w)) : null;
    }
    pos += op[0].length;
    const name = op[1].toLowerCase();
    if (s[pos] === "(" || s[pos] === "{") {
      const any = s[pos] === "{";
      const close = any ? "}" : ")";
      pos++;
      const values: Node[] = [];
      let or = any;
      for (;;) {
        space();
        if (pos >= s.length || s[pos] === close) {
          pos++;
          break;
        }
        const v = s[pos] === '"' ? quoted() : word();
        if (!v) pos++;
        else if (v === "OR") or = true;
        else {
          const node = operator(name, v, false);
          if (node) values.push(node);
        }
      }
      if (!values.length) return null;
      return values.length === 1 ? values[0] : { t: or ? "or" : "and", of: values };
    }
    return operator(name, s[pos] === '"' ? quoted() : word(), top);
  }

  function operator(name: string, value: string, top: boolean): Node | null {
    if (!value) throw new ImapError(`"${name}:" needs a value.`);
    const text = (k: string) => key(`${k} `, astring(value));
    const v = value.toLowerCase();
    switch (name) {
      case "from": return text("FROM");
      case "to": return text("TO");
      case "cc": return text("CC");
      case "bcc": return text("BCC");
      case "subject": return text("SUBJECT");
      case "body": return text("BODY");
      case "list": return text("HEADER List-Id");
      case "rfc822msgid": return text("HEADER Message-ID");
      case "after": case "newer": case "since": return key(`SINCE ${imapDate(value)}`);
      case "before": case "older": return key(`BEFORE ${imapDate(value)}`);
      case "larger": case "smaller": {
        const m = /^(\d+)([km]?)b?$/.exec(v);
        if (!m) throw new ImapError(`"${name}:${value}" should look like ${name}:5M.`);
        return key(`${name.toUpperCase()} ${Number(m[1]) * (m[2] === "m" ? 1_048_576 : m[2] === "k" ? 1024 : 1)}`);
      }
      case "newer_than": case "older_than": {
        const m = /^(\d+)([hdwmy])$/.exec(v);
        if (!m) throw new ImapError(`"${name}:${value}" should look like ${name}:7d (h, d, w, m or y).`);
        const at = now - Number(m[1]) * { h: DAY / 24, d: DAY, w: 7 * DAY, m: 30 * DAY, y: 365 * DAY }[m[2] as "h"]!;
        if (!Number.isFinite(new Date(at).getTime())) throw new ImapError(`"${name}:${value}" goes too far back.`);
        if (m[2] !== "h") return key(`${name === "newer_than" ? "SINCE" : "BEFORE"} ${dayOf(at)}`);
        if (name === "older_than" || !top) throw new ImapError("Hours work only as a plain newer_than:12h, not with older_than, OR, - or brackets.");
        plan.after = Math.max(plan.after ?? 0, at);
        return key(sinceMoment(at));
      }
      case "is": {
        const flags: Record<string, string> = {
          unread: "UNSEEN", read: "SEEN", starred: "FLAGGED", flagged: "FLAGGED",
          replied: "ANSWERED", answered: "ANSWERED", unreplied: "UNANSWERED", unanswered: "UNANSWERED",
        };
        if (!flags[v]) throw new ImapError(`iCloud Mail has no "is:${value}". Use is:unread, read, starred, replied or unreplied.`);
        return key(flags[v]);
      }
      case "has":
        if (v !== "attachment") throw new ImapError(`iCloud Mail has no "has:${value}". Use has:attachment.`);
        // IMAP can't search for files; mail that carries them is multipart/mixed.
        return key('HEADER Content-Type "multipart/mixed"');
      case "in": case "label": case "mailbox": case "folder":
        if (!top) throw new ImapError(`"${name}:" can only be used on its own, not with OR, - or brackets.`);
        if (plan.mailbox && plan.mailbox !== value) throw new ImapError("Name one folder only, or in:anywhere.");
        plan.mailbox = v === "anywhere" ? "*" : value;
        return null;
      default:
        throw new ImapError(`iCloud Mail search has no "${name}:". It knows ${SUPPORTED}. Put quotes round text that holds a colon.`);
    }
  }

  plan.keys = join(terms("", true).map(render));
  return plan;
}

function join(list: Parts[]): Parts {
  return list.flatMap((p, i) => (i ? [" ", ...p] : p));
}

function render(n: Node): Parts {
  if (n.t === "key") return n.parts;
  if (n.t === "not") return ["NOT (", ...render(n.of), ")"];
  if (n.t === "and") return ["(", ...join(n.of.map(render)), ")"];
  const [first, ...rest] = n.of;
  if (!rest.length) return render(first);
  return ["OR (", ...render(first), ") (", ...render({ t: "or", of: rest }), ")"];
}
