// A small stand-in for iCloud Mail, or with PROVIDER=yahoo for Yahoo Mail and its oddities: IMAP on plain TCP with folders that really change, and SMTP
// with real STARTTLS. Every IMAP command is logged so tests can assert what was and wasn't sent.
import net from "node:net";
import fs from "node:fs";
import tls from "node:tls";
import { conversation, richMessage } from "./fixtures.mjs";

const YAHOO = process.env.PROVIDER === "yahoo";
const PORT = Number(process.env.FAKE_IMAP_PORT || 1143);
const LOG = process.env.FAKE_IMAP_LOG || "/tmp/fake-imap.log";
const USER = "test@example.com";
const PASS = "test-app-password";

const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
const SMTP_PORT = Number(process.env.FAKE_SMTP_PORT || 1587);
const SMTP_LOG = process.env.FAKE_SMTP_LOG || "/tmp/fake-smtp.json";

/** What a folder shows through this connection: Yahoo hides all but the newest from its usual server. */
const FOLDER_LIMIT = 10_000;
const PER_COMMAND = 1000;
const PER_MOVE = 60;
/** XBUSY a b: after a more moves, b moves fail. */
let busy = [0, 0];
const YAHOO_NAMES = { INBOX: "Inbox", "Deleted Messages": "Trash", "Sent Messages": "Sent", Drafts: "Draft", Junk: "Bulk" };
const YAHOO_USE = { Trash: "\\Trash", Sent: "\\Sent", Draft: "\\Drafts", Bulk: "\\Junk", Archive: "\\Archive" };

const seedMail = () => ({
  INBOX: [
    { uid: 101, flags: "\\Seen", date: "01-Dec-2026 09:00:00 +0800", raw: crlf(`From: Hotel Majestic <billing@majestic.example>
To: Owner <test@example.com>
Subject: Your invoice for stay 12-14 Nov
Date: Tue, 01 Dec 2026 09:00:00 +0800
Message-ID: <inv-101@majestic.example>
Content-Type: text/plain; charset=utf-8

Thank you for staying with us. Total: MYR 1,234.00
`) },
    { uid: 102, flags: "", date: "10-Dec-2026 18:30:00 +0800", raw: crlf(`From: =?UTF-8?B?Q2Fmw6kgQmFyaXN0YQ==?= <hello@cafe.example>
To: test@example.com
Subject: =?UTF-8?Q?Caf=C3=A9_receipt?=
Date: Thu, 10 Dec 2026 18:30:00 +0800
MIME-Version: 1.0
Content-Type: text/html; charset=utf-8

<html><head><style>p{color:red}</style></head><body><p>Hello &amp; welcome</p><p>Paid <b>MYR 18.50</b> <a href="https://cafe.example/r/1">view</a></p></body></html>
`) },
    { uid: 105, flags: "", date: "18-Dec-2026 07:15:00 +0800", raw: crlf(`From: Salt Supplier <ops@supplier.example>
To: test@example.com
Subject: December statement
Date: Fri, 18 Dec 2026 07:15:00 +0800
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8

Statement attached.
--b1
Content-Type: application/pdf; name="statement.pdf"
Content-Disposition: attachment; filename="statement.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcfsj6IK
--b1--
`) },
  ],
  // Deleted in the opposite order to their dates: the newest message has the lower uid.
  "Deleted Messages": [
    { uid: 8, flags: "", date: "19-Dec-2026 08:00:00 +0800", raw: crlf(richMessage) },
    { uid: 9, flags: "", date: "03-Nov-2026 08:00:00 +0800", raw: crlf(`From: Trip Stays <noreply@trip.example>
To: test@example.com
Subject: Older trip mail
Date: Tue, 03 Nov 2026 08:00:00 +0800

Old.
`) },
  ],
  "R&AOk-sum&AOk-": [
    { uid: 7, flags: "\\Seen", date: "02-Jul-2026 10:00:00 +0800", raw: crlf(`From: Recruiter <r@jobs.example>
To: test@example.com
Subject: Old CV thread
Date: Thu, 02 Jul 2026 10:00:00 +0800

Hello.
`) },
  ],
  "Sent Messages": conversation.sent.map(plain),
  Drafts: [],
  Archive: [],
  Junk: [],
});
const plain = (m) => ({ ...m, raw: crlf(m.raw) });
const withInbox = () => {
  const mail = seedMail();
  mail.INBOX.unshift(...conversation.inbox.map(plain));
  mail["Deleted Messages"].push(...conversation.trash.map(plain));
  if (!YAHOO) return mail;
  const renamed = Object.fromEntries(Object.entries(mail).map(([k, v]) => [YAHOO_NAMES[k] ?? k, v]));
  renamed.Adverts = adverts(12_000);
  return renamed;
};

/** Years of mail: three shops, a few receipts, a friend, some of it starred or answered. */
function adverts(n) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const shops = [["Shop A", "news@shop-a.example"], ["Shop B", "deals@mail.shop-b.example"], ["Shop C", "hello@shop-c.example"]];
  return Array.from({ length: n }, (_, i) => {
    const uid = i + 1;
    const d = new Date(Date.UTC(2015, 0, 1) + i * 8 * 3_600_000);
    const date = `${d.getUTCDate()}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, "0")}:00:00 +0000`;
    const [name, from] = uid % 500 === 0 ? ["Ali", "ali@builder.example"] : shops[i % 3];
    const subject = uid % 500 === 0 ? "Lunch?" : uid % 400 === 0 ? `Your receipt ${uid}` : `Sale number ${uid}`;
    const list = uid % 500 === 0 ? "" : `List-Unsubscribe: <mailto:leave@shop.example?subject=out>, <https://shop.example/u/${uid}>\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\n`;
    return { uid, date, flags: uid % 700 === 0 ? "\\Flagged" : uid % 900 === 0 ? "\\Seen \\Answered" : uid % 2 ? "\\Seen" : "", raw: crlf(`From: ${name} <${from}>\nTo: test@example.com\nSubject: ${subject}\nDate: ${d.toUTCString()}\n${list}\nBuy ${uid % 3 ? "shoes" : "hats"}.\n`) };
  });
}


let mail = withInbox();
const CAPS = YAHOO ? "IMAP4rev1 MOVE UIDPLUS OBJECTID MESSAGELIMIT=1000" : "IMAP4rev1 MOVE UIDPLUS";
let caps = CAPS;
const nextUid = {};
let validity = 1;
const uidFor = (box) => (nextUid[box] = Math.max(nextUid[box] ?? 0, mail[box].reduce((n, m) => Math.max(n, m.uid), 0), 1000) + 1);

const log = (line) => fs.appendFileSync(LOG, line + "\n");

// ---- commands ---------------------------------------------------------------

/** Atoms are strings; quoted strings and literals are { s }; brackets are arrays. */
function tokens(segments) {
  const items = segments.flatMap((x) => (typeof x === "string" ? [...x] : [x]));
  let i = 0;
  const list = () => {
    const out = [];
    while (i < items.length) {
      const c = items[i];
      if (typeof c === "object") { out.push(c); i++; }
      else if (c === " ") i++;
      else if (c === "(") { i++; out.push(list()); }
      else if (c === ")") { i++; return out; }
      else if (c === '"') {
        let s = "";
        for (i++; items[i] !== '"'; i++) { if (items[i] === "\\") i++; s += items[i]; }
        i++;
        out.push({ s });
      } else {
        let s = "";
        let depth = 0;
        for (; i < items.length && typeof items[i] === "string"; i++) {
          if (!depth && " ()".includes(items[i])) break;
          if (items[i] === "[") depth++;
          if (items[i] === "]") depth--;
          s += items[i];
        }
        out.push(s);
      }
    }
    return out;
  };
  return list();
}
const str = (t) => (typeof t === "object" ? t.s : t);
const utf8 = (t) => Buffer.from(str(t), "latin1").toString("utf8").toLowerCase();

const unfolded = (raw) => raw.split("\r\n\r\n")[0].replace(/\r\n[ \t]+/g, " ").split("\r\n");
const field = (raw, name) => unfolded(raw).filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`)).map((l) => l.slice(name.length + 1).trim()).join(" ");
const words = (v) => v.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_m, e, t) => (e.toLowerCase() === "b" ? Buffer.from(t, "base64") : Buffer.from(t.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_x, h) => String.fromCharCode(parseInt(h, 16))), "latin1")).toString("utf8")).toLowerCase();
const day = (d) => Date.parse(`${d.replace(/^(\d+)-(\w+)-(\d+).*/, "$1 $2 $3")} UTC`);

/** "1:5,9,12:*" as a test. */
function uidSet(text) {
  const single = new Set();
  const ranges = [];
  for (const p of String(text).split(",")) {
    const [a, b] = p.split(":").map((x) => (x === "*" ? Infinity : Number(x)));
    if (b === undefined) single.add(a);
    else ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  return (uid) => single.has(uid) || ranges.some(([a, b]) => uid >= a && uid <= b);
}
const threadOf = (m) => (/^Subject: (Re: )?Site visit/m.test(m.raw) ? "T-1" : `U-${m.uid}`);

function matcher(t) {
  let i = 0;
  const one = () => {
    const k = t[i++];
    if (Array.isArray(k)) return matcher(k);
    const has = (name) => { const v = utf8(t[i++]); return (m) => words(field(m.raw, name)).includes(v); };
    const flag = (f, on) => (m) => m.flags.includes(f) === on;
    switch (k.toUpperCase()) {
      case "ALL": return () => true;
      case "OR": { const a = one(); const b = one(); return (m) => a(m) || b(m); }
      case "NOT": { const a = one(); return YAHOO ? () => true : (m) => !a(m); } // Yahoo ignores NOT.
      case "THREADID": { const v = t[i++]; return (m) => threadOf(m) === v; }
      case "FROM": case "TO": case "CC": case "BCC": case "SUBJECT": return has(k);
      case "HEADER": return has(str(t[i++]));
      case "TEXT": case "BODY": { const v = utf8(t[i++]); return (m) => (words(m.raw) + m.raw.toLowerCase()).includes(v); }
      case "SINCE": { const v = day(t[i++]); return (m) => day(m.date) >= v; }
      case "BEFORE": { const v = day(t[i++]); return (m) => day(m.date) < v; }
      case "LARGER": { const v = Number(t[i++]); return (m) => m.raw.length > v; }
      case "SMALLER": { const v = Number(t[i++]); return (m) => m.raw.length < v; }
      case "UID": { const v = uidSet(t[i++]); return (m) => v(m.uid); }
      case "SEEN": return flag("\\Seen", true);
      case "UNSEEN": return flag("\\Seen", false);
      case "FLAGGED": return flag("\\Flagged", true);
      case "ANSWERED": return flag("\\Answered", true);
      case "UNANSWERED": return flag("\\Answered", false);
      default: throw new Error(`BAD search key ${k}`);
    }
  };
  const all = [];
  while (i < t.length) all.push(one());
  return (m) => all.every((f) => f(m));
}

/** Just enough BODYSTRUCTURE: types, names and dispositions, nested as the message is. */
function structure(raw) {
  const type = field(raw, "Content-Type") || "text/plain";
  const [, main, sub] = /^([\w-]+)\/([\w.+-]+)/.exec(type);
  const boundary = /boundary="([^"]+)"/.exec(type)?.[1];
  if (main === "multipart" && boundary) {
    const parts = raw.slice(raw.indexOf("\r\n\r\n") + 2).split(`\r\n--${boundary}`).slice(1).filter((p) => !p.startsWith("--"));
    return `(${parts.map((p) => structure(p.slice(2))).join("")} "${sub}" ("BOUNDARY" "${boundary}") NIL NIL)`;
  }
  const disposition = field(raw, "Content-Disposition");
  const param = (v, n) => { const m = new RegExp(`${n}="([^"]+)"`).exec(v); return m ? `("${n.toUpperCase()}" "${m[1]}")` : "NIL"; };
  const d = disposition ? `("${disposition.split(";")[0]}" ${param(disposition, "filename")})` : "NIL";
  return `("${main}" "${sub}" ${param(type, "name")} NIL NIL "7BIT" ${raw.length}${main === "text" ? " 1" : ""} NIL ${d} NIL)`;
}

function fetchItems(msg, seq, spec) {
  const parts = [`UID ${msg.uid}`];
  if (spec.includes("THREADID")) parts.push(`THREADID (${threadOf(msg)})`);
  const lit = (name, v) => parts.push(`${name} {${Buffer.byteLength(v)}}\r\n${v}`);
  if (spec.includes("FLAGS")) parts.push(`FLAGS (${msg.flags})`);
  if (spec.includes("INTERNALDATE")) parts.push(`INTERNALDATE "${msg.date}"`);
  // As Yahoo does for old mail: asked for the size alone, it gives another one than beside the headers.
  const off = msg.uid <= 6000 && !spec.includes("BODY") ? 917 : 0;
  if (spec.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${Buffer.byteLength(msg.raw) + off}`);
  if (spec.includes("BODYSTRUCTURE")) parts.push(`BODYSTRUCTURE ${structure(msg.raw)}`);
  const hf = /BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]/.exec(spec);
  if (hf) {
    // Yahoo gives no header it doesn't know, and doesn't say so.
    const want = hf[1].split(" ").filter((h) => !YAHOO || !h.startsWith("X-"));
    const lines = msg.raw.split("\r\n\r\n")[0].split(/\r\n(?![ \t])/).filter((l) => want.includes(l.split(":")[0].toUpperCase()));
    lit(`BODY[HEADER.FIELDS (${hf[1]})]`, `${lines.join("\r\n")}\r\n\r\n`);
  }
  const text = /BODY\.PEEK\[TEXT\]<0\.(\d+)>/.exec(spec);
  if (text) lit("BODY[TEXT]<0>", Buffer.from(msg.raw.slice(msg.raw.indexOf("\r\n\r\n") + 4)).subarray(0, Number(text[1])).toString("latin1").replace(/[^\x00-\x7f]/g, "?"));
  if (/BODY\.PEEK\[\]/.test(spec)) lit("BODY[]", msg.raw);
  return `* ${seq} FETCH (${parts.join(" ")})\r\n`;
}

const listener = (deep) => (sock) => {
  let buf = Buffer.alloc(0);
  let segments = [];
  let need = 0;
  let selected = null;
  let writable = false;
  let authed = false;
  const seen = (box) => (YAHOO && !deep ? mail[box].slice(-FOLDER_LIMIT) : mail[box]);
  sock.write("* OK [CAPABILITY IMAP4rev1] fake ready\r\n");

  function handle(segs) {
    const [tag, first, ...more] = tokens(segs);
    const uid = first?.toUpperCase() === "UID";
    const verb = uid ? `UID ${more.shift().toUpperCase()}` : first?.toUpperCase();
    const shown = segs.map((x) => (typeof x === "string" ? x : `{${x.s.length}}`)).join("").slice(tag.length + 1);
    log(verb === "LOGIN" ? "LOGIN ***" : shown);
    const say = (t) => sock.write(`* ${t}\r\n`);
    const ok = (t = "done") => sock.write(`${tag} OK ${t}\r\n`);
    const no = (t) => sock.write(`${tag} NO ${t}\r\n`);
    const boxOf = (t) => (str(t).toUpperCase() === "INBOX" ? (YAHOO ? "Inbox" : "INBOX") : str(t));
    const picked = (most = Infinity) => { const want = uidSet(more[0]); const all = seen(selected).filter((m) => want(m.uid)); return YAHOO ? all.slice(-most) : all; };
    const copyTo = (msgs, box) => {
      // Yahoo takes the draft mark off what goes to Trash. It names the right new numbers, but files the messages in another order than it says.
      const filed = YAHOO ? [...msgs.slice(1), ...msgs.slice(0, 1)] : msgs;
      const pairs = filed.map((m, i) => { const n = uidFor(box); mail[box].push({ ...m, uid: n, ...(YAHOO && box === "Trash" ? { flags: m.flags.replace("\\Draft", "").trim() } : {}) }); return [msgs[i].uid, n]; });
      return `[COPYUID 1 ${pairs.map((p) => p[0]).join(",")} ${pairs.length > 1 ? `${pairs[0][1]}:${pairs.at(-1)[1]}` : pairs[0][1]}]`;
    };

    // Two commands for the tests themselves.
    if (verb === "XRESET") { mail = withInbox(); caps = CAPS; return ok(); }
    if (verb === "XVALIDITY") { validity++; return ok(); }
    if (verb === "XBUSY") { busy = [Number(more[0]), Number(more[1])]; return ok(); }
    if (verb === "XSTAR") { mail[str(more[0])].find((m) => m.uid === Number(more[1])).flags += " \\Flagged"; return ok(); }
    if (verb === "XDRAFT") { mail[YAHOO ? "Draft" : "Drafts"].push({ uid: 900, flags: "\\Draft", date: "20-Dec-2026 12:00:00 +0800", raw: `From: ${more[1] ? str(more[1]) : USER}\r\nReply-To: ${USER}\r\nFCC: imap://${USER}/Sent\r\nDisposition-Notification-To: Test Owner <${USER}>\r\nTo: ann@friend.example\r\nSubject: ${more[2] ? str(more[2]) : "Odd id"}\r\nMessage-ID: ${str(more[0])}\r\n\r\nx\r\n` }); return ok(); }
    if (verb === "XCAPS") { caps = more.join(" "); return ok(); }

    if (verb === "LOGIN") {
      if (str(more[0]) === USER && str(more[1]) === PASS) { authed = true; return ok("LOGIN completed"); }
      return no("[AUTHENTICATIONFAILED] Authentication failed.");
    }
    if (verb === "LOGOUT") { say("BYE"); ok(); return sock.end(); }
    if (!authed) return sock.write(`${tag} BAD not authenticated\r\n`);
    switch (verb) {
      case "CAPABILITY": say(`CAPABILITY ${caps}`); return ok();
      case "LIST":
        say('LIST (\\Noselect \\HasChildren) "/" "Parent"');
        for (const name of Object.keys(mail)) if (YAHOO) say(`LIST (\\HasNoChildren${YAHOO_USE[name] ? ` ${YAHOO_USE[name]}` : ""}) "/" "${name}"`); else say(`LIST (\\HasNoChildren${name === "Deleted Messages" ? " \\Trash" : name === "Sent Messages" ? " \\Sent" : ""}) "/" "${name}"`);
        return ok();
      case "STATUS": {
        const box = seen(boxOf(more[0]));
        say(`STATUS "${str(more[0])}" (MESSAGES ${box.length} UNSEEN ${box.filter((m) => !m.flags.includes("\\Seen")).length})`);
        return ok();
      }
      case "EXAMINE": case "SELECT":
        selected = boxOf(more[0]);
        writable = verb === "SELECT";
        if (!mail[selected]) return no("Mailbox does not exist");
        say(`${seen(selected).length} EXISTS`);
        say(`OK [UIDVALIDITY ${validity}] UIDs valid`);
        return ok(`[READ-${writable ? "WRITE" : "ONLY"}] done`);
      case "CREATE": mail[str(more[0])] = []; return ok();
      case "APPEND": {
        const box = boxOf(more[0]);
        if (YAHOO && !str(more.at(-1)).endsWith("\r\n")) return no("[CLIENTBUG] Additional arguments found");
        const n = uidFor(box);
        mail[box].push({ uid: n, flags: more[1].join(" "), date: "20-Dec-2026 12:00:00 +0800", raw: str(more.at(-1)) });
        return ok(`[APPENDUID 1 ${n}] APPEND completed`);
      }
      case "UID SEARCH": {
        const keys = str(more[0]).toUpperCase?.() === "CHARSET" ? more.slice(2) : more;
        try {
          const hits = seen(selected).filter(matcher(keys)).map((m) => m.uid);
          // Yahoo gives the newest 1,000, newest first, and here says nothing of the rest.
          say(`SEARCH ${(YAHOO ? hits.slice(-PER_COMMAND).reverse() : hits).join(" ")}`);
          return ok();
        } catch (err) {
          return sock.write(`${tag} BAD ${err.message}\r\n`);
        }
      }
      case "FETCH": case "UID FETCH": {
        const [a, b] = more[0].split(":").map(Number);
        const wanted = uid ? picked(PER_COMMAND) : seen(selected).filter((_, i) => i + 1 >= a && i + 1 <= (b || a));
        const spec = shown.toUpperCase();
        sock.write(wanted.map((m, i) => fetchItems(m, i + 1, spec)).join(""));
        return ok();
      }
    }
    if (!writable) return no("[READ-ONLY] folder was opened read-only");
    switch (verb) {
      case "UID STORE":
        for (const m of picked()) {
          const flags = new Set(m.flags.split(" ").filter(Boolean));
          for (const f of more[2]) more[1].startsWith("+") ? flags.add(f) : flags.delete(f);
          m.flags = [...flags].join(" ");
        }
        return ok();
      case "UID COPY": return ok(`${copyTo(picked(), boxOf(more[1]))} copied`);
      case "UID MOVE": {
        if (busy[0]) busy[0]--;
        else if (busy[1]) { busy[1]--; return no("[SERVERBUG] UID MOVE Server error - Please try again later"); }
        const msgs = picked(PER_MOVE);
        if (!msgs.length) return ok();
        say(`OK ${copyTo(msgs, boxOf(more[1]))} moved`);
        const gone = new Set(msgs);
        mail[selected] = mail[selected].filter((m) => !gone.has(m));
        return ok("Move completed");
      }
      case "UID EXPUNGE": {
        const gone = picked().filter((m) => m.flags.includes("\\Deleted"));
        mail[selected] = mail[selected].filter((m) => !gone.includes(m));
        return ok();
      }
      default: return sock.write(`${tag} BAD unsupported in fake: ${verb}\r\n`);
    }
  }

  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (need) {
        if (buf.length < need) return;
        segments.push({ s: buf.subarray(0, need).toString("latin1") });
        buf = buf.subarray(need);
        need = 0;
      }
      const at = buf.indexOf("\r\n");
      if (at < 0) return;
      const line = buf.subarray(0, at).toString("latin1");
      buf = buf.subarray(at + 2);
      const lit = /\{(\d+)\}$/.exec(line);
      if (lit) {
        segments.push(line.slice(0, lit.index));
        need = Number(lit[1]);
        sock.write("+ go ahead\r\n");
        continue;
      }
      segments.push(line);
      const whole = segments;
      segments = [];
      handle(whole);
    }
  });
  sock.on("error", () => {});
};

// ---- SMTP with STARTTLS -----------------------------------------------------

const sent = [];
const secure = process.env.FAKE_CERT ? tls.createSecureContext({ cert: fs.readFileSync(process.env.FAKE_CERT), key: fs.readFileSync(process.env.FAKE_KEY) }) : null;

function smtp(sock, encrypted) {
  let buf = "";
  let envelope = { encrypted, authed: false, from: null, to: [] };
  let data = false;
  const say = (t) => sock.write(`${t}\r\n`);
  const onData = (d) => {
    buf += d.toString("latin1");
    for (;;) {
      if (data) {
        const end = buf.indexOf("\r\n.\r\n");
        if (end < 0) return;
        const raw = buf.slice(0, end + 2).replace(/^\.\./gm, ".");
        buf = buf.slice(end + 5);
        data = false;
        sent.push({ ...envelope, raw });
        fs.writeFileSync(SMTP_LOG, JSON.stringify(sent));
        if (/^Subject: vanish/m.test(raw)) return sock.destroy();
        // Yahoo may file sent mail itself, a moment later.
        if (YAHOO) setTimeout(() => mail.Sent.push({ uid: uidFor("Sent"), flags: "\\Seen", date: "20-Dec-2026 12:00:00 +0800", raw }), 1000);
        say("250 2.0.0 Ok: queued");
        continue;
      }
      const at = buf.indexOf("\r\n");
      if (at < 0) return;
      const line = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const verb = line.split(/[ :]/)[0].toUpperCase();
      if (verb === "EHLO") { say("250-fake"); if (!encrypted) say("250-STARTTLS"); say("250 AUTH PLAIN"); }
      else if (verb === "STARTTLS") {
        sock.off("data", onData);
        sock.write("220 go ahead\r\n");
        smtp(new tls.TLSSocket(sock, { isServer: true, secureContext: secure }), true);
        return;
      } else if (verb === "AUTH") {
        const [, user, pass] = Buffer.from(line.split(" ")[2], "base64").toString().split("\0");
        envelope.authed = encrypted && user === USER && pass === PASS;
        say(envelope.authed ? "235 ok" : "535 5.7.8 bad credentials");
      } else if (!envelope.authed) say("530 authenticate first");
      else if (verb === "MAIL") { envelope.from = /<(.*)>/.exec(line)[1]; say("250 ok"); }
      else if (verb === "RCPT") { const to = /<(.*)>/.exec(line)[1]; if (to.startsWith("reject")) say("550 5.1.1 no such user"); else { envelope.to.push(to); say("250 ok"); } }
      else if (verb === "DATA") { data = true; say("354 go"); }
      else if (verb === "QUIT") { say("221 bye"); sock.end(); }
      else say("500 what");
    }
  };
  sock.on("data", onData);
  sock.on("error", () => {});
}

fs.writeFileSync(LOG, "");
fs.writeFileSync(SMTP_LOG, "[]");
// Each answer goes out at once. Left to itself a socket holds a small one back until the last was acknowledged, 40 ms a command.
net.createServer({ noDelay: true }, listener(false)).listen(PORT, "127.0.0.1", () => console.log(`fake imap on ${PORT}`));
if (process.env.FAKE_DEEP_PORT) net.createServer({ noDelay: true }, listener(true)).listen(Number(process.env.FAKE_DEEP_PORT), "127.0.0.1");
net.createServer({ noDelay: true }, (sock) => { sock.write("220 fake ESMTP\r\n"); smtp(sock, false); }).listen(SMTP_PORT, "127.0.0.1", () => console.log(`fake smtp on ${SMTP_PORT}`));
