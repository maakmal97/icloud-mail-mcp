// A tiny scripted IMAP server for local tests. Plain TCP, read-only behaviour,
// logs every command so tests can assert nothing writes.
import net from "node:net";
import fs from "node:fs";
import { richMessage } from "./fixtures.mjs";

const PORT = Number(process.env.FAKE_IMAP_PORT || 1143);
const LOG = process.env.FAKE_IMAP_LOG || "/tmp/fake-imap.log";
const USER = "test@example.com";
const PASS = "test-app-password";

const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
const MESSAGES = {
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
};

function log(line) {
  fs.appendFileSync(LOG, line + "\n");
}

function headerFields(raw, fields) {
  const head = raw.split("\r\n\r\n")[0].split("\r\n");
  const out = [];
  let keep = false;
  for (const l of head) {
    if (/^\s/.test(l)) { if (keep) out.push(l); continue; }
    const name = l.split(":")[0].toUpperCase();
    keep = fields.includes(name);
    if (keep) out.push(l);
  }
  return out.join("\r\n") + "\r\n\r\n";
}

function fetchItems(msg, seq, spec) {
  const parts = [];
  const lits = [];
  const s = spec.toUpperCase();
  parts.push(`UID ${msg.uid}`);
  if (s.includes("FLAGS")) parts.push(`FLAGS (${msg.flags})`);
  if (s.includes("INTERNALDATE")) parts.push(`INTERNALDATE "${msg.date}"`);
  if (s.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${Buffer.byteLength(msg.raw)}`);
  const hf = /BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]/.exec(s);
  if (hf) {
    const fields = hf[1].split(" ");
    const h = headerFields(msg.raw, fields);
    parts.push(`BODY[HEADER.FIELDS (${hf[1]})] {${Buffer.byteLength(h)}}\r\n${h}`);
  } else if (/BODY\.PEEK\[\]/.test(s)) {
    parts.push(`BODY[] {${Buffer.byteLength(msg.raw)}}\r\n${msg.raw}`);
  }
  return `* ${seq} FETCH (${parts.join(" ")})\r\n`;
}

const server = net.createServer((sock) => {
  let buf = "";
  let selected = null;
  let authed = false;
  let pendingLiteral = null; // {needed, tagLine}
  sock.write("* OK [CAPABILITY IMAP4rev1] fake ready\r\n");

  function handle(line) {
    const m = /^(\S+) (.*)$/.exec(line);
    if (!m) return;
    const [, tag, rest] = m;
    const upper = rest.toUpperCase();
    log(upper.startsWith("LOGIN") ? "LOGIN ***" : rest);
    const ok = (t = "done") => sock.write(`${tag} OK ${t}\r\n`);
    const no = (t) => sock.write(`${tag} NO ${t}\r\n`);
    if (upper.startsWith("LOGIN")) {
      const q = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);
      if (q[0] === USER && q[1] === PASS) { authed = true; return ok("LOGIN completed"); }
      return no("[AUTHENTICATIONFAILED] Authentication failed.");
    }
    if (upper === "LOGOUT") { sock.write("* BYE\r\n"); ok(); return sock.end(); }
    if (!authed) return sock.write(`${tag} BAD not authenticated\r\n`);
    if (upper.startsWith("LIST")) {
      sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
      sock.write('* LIST (\\HasNoChildren \\Trash) "/" "Deleted Messages"\r\n');
      sock.write('* LIST (\\Noselect \\HasChildren) "/" "Parent"\r\n');
      sock.write('* LIST (\\HasNoChildren) "/" "R&AOk-sum&AOk-"\r\n');
      return ok();
    }
    if (upper.startsWith("EXAMINE")) {
      const name = rest.slice(8).replace(/^"|"$/g, "");
      const box = name.toUpperCase() === "INBOX" ? "INBOX" : name;
      selected = MESSAGES[box] ?? null;
      if (!selected) return no("Mailbox does not exist");
      sock.write(`* ${selected.length} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n`);
      return ok("[READ-ONLY] EXAMINE completed");
    }
    if (upper.startsWith("UID SEARCH")) {
      let hits = selected;
      const from = /FROM "([^"]*)"/i.exec(rest);
      if (from) hits = hits.filter((x) => x.raw.toLowerCase().split("\r\n\r\n")[0].includes(`from: `) && x.raw.split("\r\n").find((l) => l.startsWith("From:")).toLowerCase().includes(from[1].toLowerCase()));
      const subj = /SUBJECT "([^"]*)"/i.exec(rest);
      if (subj) hits = hits.filter((x) => x.raw.split("\r\n").find((l) => l.startsWith("Subject:")).toLowerCase().includes(subj[1].toLowerCase()));
      if (/UNSEEN/i.test(rest)) hits = hits.filter((x) => !x.flags.includes("\\Seen"));
      sock.write(`* SEARCH ${hits.map((x) => x.uid).join(" ")}\r\n`);
      return ok();
    }
    if (upper.startsWith("UID FETCH") || upper.startsWith("FETCH")) {
      const isUid = upper.startsWith("UID");
      const mm = /FETCH (\S+) (.*)$/i.exec(rest);
      const set = mm[1];
      const spec = mm[2];
      let picks;
      if (isUid) {
        const wanted = set.split(",").map(Number);
        picks = selected.map((x, i) => [x, i + 1]).filter(([x]) => wanted.includes(x.uid));
      } else {
        const [a, b] = set.split(":").map(Number);
        picks = selected.map((x, i) => [x, i + 1]).filter(([, i]) => i >= a && i <= (b || a));
      }
      for (const [msg, seq] of picks) sock.write(fetchItems(msg, seq, spec));
      return ok();
    }
    return sock.write(`${tag} BAD unsupported in fake: ${rest.split(" ")[0]}\r\n`);
  }

  sock.on("data", (d) => {
    buf += d.toString("latin1");
    for (;;) {
      if (pendingLiteral) {
        if (buf.length < pendingLiteral.needed) return;
        pendingLiteral.line += buf.slice(0, pendingLiteral.needed) + "\"";
        buf = buf.slice(pendingLiteral.needed);
        const carry = pendingLiteral.line;
        pendingLiteral = null;
        buf = carry + buf; // continue reading rest of line
        continue;
      }
      const idx = buf.indexOf("\r\n");
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      const lit = /\{(\d+)\}$/.exec(line);
      if (lit) {
        buf = buf.slice(idx + 2);
        pendingLiteral = { needed: Number(lit[1]), line: line.slice(0, lit.index) + '"' };
        // close the quote after the literal for our simple matcher
        const n = Number(lit[1]);
        sock.write("+ go ahead\r\n");
        pendingLiteral.needed = n;
        pendingLiteral.close = true;
        continue;
      }
      buf = buf.slice(idx + 2);
      handle(line);
    }
  });
  sock.on("error", () => {});
});

fs.writeFileSync(LOG, "");
server.listen(PORT, "127.0.0.1", () => console.log(`fake imap on ${PORT}`));
