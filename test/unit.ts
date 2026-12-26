import assert from "node:assert/strict";
import { ImapClient, tokenize } from "../src/imap";
import { encodeMailbox, decodeMailbox } from "../src/utf7";
import { copyUids, fileNames, fetchMap } from "../src/mail";
import { buildMessage, encodeWords, parseAddress, quotedPrintable, rewriteHeader, uniqueAddresses } from "../src/compose";
import { imapDate, parseQuery } from "../src/query";
import { dotStuff, sendMail } from "../src/smtp";
import { baseSubject, groupThreads, withoutQuoted } from "../src/threads";
import PostalMime from "postal-mime";
import { toBase64 } from "../src/attachments";
import { htmlToText, shortenLinks, tidy } from "../src/text";

const enc = new TextEncoder();
// Tokenizer: brackets with spaces and literals
const toks = tokenize(['* 3 FETCH (UID 9 FLAGS (\\Seen) BODY[HEADER.FIELDS (FROM TO)] ', enc.encode("From: a\r\n"), ")"], 2);
assert.equal(toks[1], "FETCH");
const list = toks[2] as unknown[];
assert.deepEqual(list.slice(0, 4), ["UID", "9", "FLAGS", ["\\Seen"]]);
assert.equal(list[4], "BODY[HEADER.FIELDS (FROM TO)]");
assert.ok(list[5] instanceof Uint8Array);
assert.deepEqual(tokenize(['* LIST (\\HasNoChildren) "/" "My \\"Box\\""'], 2), ["LIST", ["\\HasNoChildren"], "/", 'My "Box"']);
assert.deepEqual(tokenize(["* OK NIL"], 2), ["OK", null]);

// UTF-7
for (const s of ["INBOX", "Résumé", "A&B", "日本語", "Sent Messages"]) assert.equal(decodeMailbox(encodeMailbox(s)), s);
assert.equal(encodeMailbox("Résumé"), "R&AOk-sum&AOk-");

// Dates and HTML
assert.equal(imapDate("2026-07-01"), "1-Jul-2026");
assert.throws(() => imapDate("2026-13-01"));
assert.equal(htmlToText("<p>a&nbsp;&amp;&#39;b</p><script>x</script>"), "a &'b");

assert.equal(htmlToText("<!--<![endif]-->x<!-- a > b -->y<img alt='Paid'>"), "xy [image: Paid]");
assert.equal(tidy("1\u200c433\u034f \u200c \u034f x"), "1433 x");
assert.equal(shortenLinks("see https://a.example/short"), "see https://a.example/short");
assert.equal(shortenLinks(`(https://a.example/${"x".repeat(200)})`), "(https://a.example/…)");
const blob = new Uint8Array(100_000).map((_, i) => i % 251);
assert.equal(toBase64(blob), Buffer.from(blob).toString("base64"));

// A large literal arriving in small pieces, with the next line in the last piece
{
  const body = "z".repeat(50_000);
  const wire = enc.encode(`* OK hi\r\n* 1 FETCH (UID 1 BODY[] {${body.length}}\r\n${body})\r\nA0001 OK done\r\n`);
  const c = new ImapClient({
    readable: new ReadableStream({
      start(ctl) {
        for (let i = 0; i < wire.length; i += 777) ctl.enqueue(wire.slice(i, i + 777));
      },
    }),
    writable: new WritableStream(),
    close: () => {},
  });
  await c.greeting();
  const rows = await c.command(["UID FETCH 1 (UID BODY.PEEK[])"], "UID FETCH");
  const got = (rows[0].tokens[2] as unknown[])[3] as Uint8Array;
  assert.equal(new TextDecoder().decode(got), body);
}

// Write guard: commands that change mail are refused before anything is sent
const sent: string[] = [];
const client = new ImapClient({
  readable: new ReadableStream(),
  writable: new WritableStream({ write: (c) => void sent.push(new TextDecoder().decode(c)) }),
  close: () => {},
});
const refuse = async (parts: string[], verb: string) =>
  assert.rejects(() => client.command(parts, verb), /Refusing|declared verb/);
await refuse(["UID STORE 1 +FLAGS (\\Deleted)"], "UID STORE");
await refuse(["SELECT INBOX"], "SELECT");
await refuse(["EXPUNGE"], "EXPUNGE");
await refuse(["UID FETCH 1 (BODY[])"], "UID FETCH");
await refuse(["FETCH 1 (RFC822)"], "FETCH");
await refuse(["STORE 1 +FLAGS (\\Seen)"], "UID FETCH");
await refuse(["APPEND Drafts ", enc.encode("x")], "APPEND");
await refuse(["UID MOVE 1 Archive"], "UID MOVE");
assert.equal(sent.length, 0, "nothing reached the wire");

// A write session still can't lose mail
{
  const wire: string[] = [];
  let answer: (s: string) => void = () => {};
  const c = new ImapClient(
    {
      readable: new ReadableStream({ start: (ctl) => void (answer = (s) => ctl.enqueue(enc.encode(s))) }),
      writable: new WritableStream({
        write(chunk) {
          const text = new TextDecoder().decode(chunk);
          wire.push(text);
          if (text === "\r\n") answer(`${/A\d{4}/.exec(wire.join("").split("\r\n").at(-2)!)![0]} OK done\r\n`);
        },
      }),
      close: () => {},
    },
    "write",
  );
  const no = (parts: string[], verb: string) => assert.rejects(() => c.command(parts, verb), /Refusing/);
  await no(["UID STORE 1 +FLAGS.SILENT (\\Deleted)"], "UID STORE");
  await no(["UID EXPUNGE 1"], "UID EXPUNGE");
  await no(["EXPUNGE"], "EXPUNGE");
  await no(["DELETE Archive"], "DELETE");
  await no(["RENAME a b"], "RENAME");
  await no(["UID STORE 1 FLAGS.SILENT (\\Seen)"], "UID STORE");
  assert.equal(wire.length, 0);
  await c.command(["UID COPY 1,2 Archive"], "UID COPY");
  await no(["UID EXPUNGE 1,2,3"], "UID EXPUNGE");
  await c.command(["UID STORE 1,2 +FLAGS.SILENT (\\Deleted)"], "UID STORE");
  await c.command(["UID EXPUNGE 1,2"], "UID EXPUNGE");
  await c.command(["SELECT Other"], "SELECT");
  await no(["UID EXPUNGE 1,2"], "UID EXPUNGE");
}

// Search text
const NOW = Date.UTC(2026, 11, 26, 8);
const q = (s: string) => parseQuery(s, NOW).keys.map((p) => (typeof p === "string" ? p : `{${new TextDecoder().decode(p)}}`)).join("");
assert.equal(q("from:amy OR from:david subject:lunch"), 'OR (FROM "amy") (FROM "david") SUBJECT "lunch"');
assert.equal(q("subject:lunch from:amy OR from:david OR from:mei"), 'SUBJECT "lunch" OR (FROM "amy") (OR (FROM "david") (FROM "mei"))');
assert.equal(q("{a b} -c"), 'OR (TEXT "a") (TEXT "b") NOT (TEXT "c")');
assert.equal(q("-(from:amy is:read)"), 'NOT ((FROM "amy" SEEN))');
assert.equal(q("subject:(dinner film)"), '(SUBJECT "dinner" SUBJECT "film")');
assert.equal(q('"INV-1 2" https://a.example/x 10:30'), 'TEXT "INV-1 2" TEXT "https://a.example/x" TEXT "10:30"');
assert.equal(q("newer_than:7d larger:5M"), "SINCE 19-Dec-2026 LARGER 5242880");
assert.equal(q("after:2026/12/1 before:2026-12-05"), "SINCE 1-Dec-2026 BEFORE 5-Dec-2026");
assert.equal(q('subject:"Café"'), "SUBJECT {Café}");
assert.equal(q(""), "");
assert.equal(q('from:"a\\" DELETE"'), 'FROM "a\\\\" TEXT "DELETE"');
assert.equal(parseQuery("newer_than:3h", NOW).after, NOW - 3 * 3_600_000);
assert.equal(parseQuery("in:sent x", NOW).mailbox, "sent");
for (const wrong of ["in:inbox OR from:x", "-in:inbox", "newer_than:3h OR a", "is:snoozed", "has:drive", "filename:x", "from:", "after:2026-02-30"]) assert.throws(() => parseQuery(wrong, NOW), undefined, wrong);

// Conversations
assert.equal(baseSubject("Re: FW: RE[2]: Lunch  plan"), "Lunch plan");
assert.equal(baseSubject("Report: Q4"), "Report: Q4");
const msg = (id: string, mine: boolean, subject: string, day: number, others: string[], refs: string[] = []) => ({ message_id: id, refs, subject, time: day * 86_400_000, mine, others });
const groups = (list: ReturnType<typeof msg>[]) => groupThreads(list).map((g) => g.map((m) => m.message_id).join("")).sort();
assert.deepEqual(groups([msg("a", false, "Receipt", 1, ["shop"]), msg("b", false, "Receipt", 2, ["shop"])]), ["a", "b"], "receipts stay apart");
assert.deepEqual(groups([msg("a", true, "Refund", 1, ["shop"]), msg("b", false, "Re: Refund", 2, ["shop"])]), ["ab"]);
assert.deepEqual(groups([msg("a", true, "Hello", 1, ["x"]), msg("b", false, "Hello", 2, ["y"])]), ["a", "b"], "different people");
assert.deepEqual(groups([msg("a", true, "Hello", 1, ["x"]), msg("b", false, "Hello", 60, ["x"])]), ["a", "b"], "too far apart");
assert.deepEqual(groups([msg("c", false, "z", 3, ["x"], ["gone"]), msg("a", false, "y", 1, ["x"], ["gone"])]), ["ac"], "joined by a message nobody has");
assert.equal(withoutQuoted("Yes.\n\nOn Mon, 1 Dec 2026 at 09:00, Mei <m@x.example>\nwrote:\n> Ok?"), "Yes.");
assert.equal(withoutQuoted("Yes\n\n________________________________\nFrom: Shop <a@b.example>\nSent: Wednesday"), "Yes");
assert.equal(withoutQuoted("On balance I agree.\nThanks"), "On balance I agree.\nThanks");

// Building mail
assert.deepEqual(parseAddress('"Tan, Mei" <mei@client.example>'), { name: "Tan, Mei", address: "mei@client.example" });
for (const wrong of ["", "mei", "a@b", "a@b.example, c@d.example", "a@b.example\r\nBcc: x@y.example", "x <a@b.example> y", "a b@c.example", "a@-b.example"]) assert.throws(() => parseAddress(wrong), undefined, wrong);
assert.deepEqual(uniqueAddresses(["A <a@b.example>", "a@B.example", "me@b.example"], ["me@b.example"]), ["A <a@b.example>"]);
assert.ok(encodeWords("é".repeat(100)).split("\r\n ").every((w) => w.length <= 75));
assert.ok(quotedPrintable(`${"é".repeat(200)} \n`).split("\r\n").every((l) => l.length <= 76 && !l.endsWith(" ")));
{
  const { raw } = buildMessage({ from: "me@b.example", to: ['Mei "M" Tan <mei@client.example>'.replace(/"/g, "")], cc: [], bcc: ["b@c.example"], subject: "Naïve =?x", text: "line \n.dot é = 1\n", html: "<p>é</p>", files: [{ filename: 'a"\r\nX: y.bin', mime_type: "bad type\r\nX: y", bytes: blob }] });
  const back = await PostalMime.parse(raw);
  assert.equal(back.subject, "Naïve =?x");
  assert.equal(back.text?.replace(/\r\n/g, "\n").trimEnd(), "line \n.dot é = 1");
  assert.equal(back.bcc?.[0].address, "b@c.example");
  assert.deepEqual(new Uint8Array(back.attachments[0].content as ArrayBuffer), blob);
  assert.equal(back.headers.some((h) => h.key === "x"), false);
  assert.ok(new TextDecoder().decode(raw).split("\r\n").every((l) => l.length <= 200 && !/[^\x00-\x7f]/.test(l)));
  assert.equal((await PostalMime.parse(rewriteHeader(raw, ["Bcc"]))).bcc, undefined);
}
const plainText = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
assert.equal(plainText(rewriteHeader(enc.encode("X-Apple-A: 1\nTo: a\n b\nBcc: c,\n\td\n\nBcc: body\n"), ["bcc", "x-apple-*"], ["Date: now"])), "Date: now\r\nTo: a\r\n b\r\n\r\nBcc: body\n");
assert.equal(plainText(dotStuff(enc.encode(".a\n..b\r\nc.\n."))), "..a\r\n...b\r\nc.\r\n..\r\n.\r\n");

// Server answers
assert.deepEqual([...copyUids(["[COPYUID 9 4,7:9 20:23] done"])], [[4, 20], [7, 21], [8, 22], [9, 23]]);
assert.equal(copyUids(["done"]).size, 0);
{
  const tree = fetchMap({ tokens: tokenize(['* 1 FETCH (BODYSTRUCTURE ((("TEXT" "PLAIN" NIL NIL NIL "7BIT" 5 1 NIL NIL NIL)("TEXT" "HTML" NIL NIL NIL "7BIT" 5 1 NIL NIL NIL) "ALTERNATIVE" NIL NIL NIL)("IMAGE" "PNG" ("NAME" "logo.png") "<x>" NIL "BASE64" 9 NIL ("INLINE" ("FILENAME" "logo.png")) NIL)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 9 NIL ("ATTACHMENT" ("FILENAME*" "UTF-8\'\'r%C3%A9sum%C3%A9.pdf")) NIL) "MIXED" NIL NIL NIL))'], 2) })!.get("BODYSTRUCTURE");
  assert.deepEqual(fileNames(tree as never), ["résumé.pdf"]);
}

// The password never leaves before the connection is encrypted
{
  const lines: string[] = [];
  let push: (s: string) => void = () => {};
  const refusing = {
    readable: new ReadableStream<Uint8Array>({ start: (ctl) => { push = (s) => ctl.enqueue(enc.encode(s)); push("220 hi\r\n"); } }),
    writable: new WritableStream<Uint8Array>({ write: (c) => { const l = new TextDecoder().decode(c); lines.push(l); push(l.startsWith("EHLO") ? "250-x\r\n250 AUTH PLAIN\r\n" : "454 TLS not available\r\n"); } }),
    close: () => {},
    startTls: () => { throw new Error("must not get here"); },
  };
  await assert.rejects(sendMail({ user: "u", password: "p", connect: () => refusing }, "a@b.example", ["c@d.example"], enc.encode("x")), /Not sent.*454/);
  assert.ok(!lines.some((l) => l.startsWith("AUTH")), "no sign-in without TLS");
}
console.log("unit tests: all passed");
