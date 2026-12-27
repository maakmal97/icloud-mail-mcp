import assert from "node:assert/strict";
import { ImapClient, tokenize } from "../src/imap";
import { encodeMailbox, decodeMailbox } from "../src/utf7";
import { copyUids, fileNames, fetchMap } from "../src/mail";
import { buildMessage, encodeWords, parseAddress, quotedPrintable, rewriteHeader, uniqueAddresses } from "../src/compose";
import { type Row, headerFields, isBulkHeader, mainDomain, oneClick, peopleIn, publicHttps, senderKey, signed, sortOut, summarise, wayOut } from "../src/cleanup";
import { fits, hasNot, imapDate, onlyTheServerKnows, parseQuery } from "../src/query";
import { useProvider, wantsTls } from "../src/provider";
import { dotStuff, sendMail } from "../src/smtp";
import { baseSubject, groupThreads, withoutQuoted } from "../src/threads";
import PostalMime from "postal-mime";
import { toBase64 } from "../src/attachments";
import { htmlToText, shortenLinks, tidy } from "../src/text";
import { type Counter, type Tries, giveBack, judge, take } from "../src/tries";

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

// Order mail from a shop that also sends adverts is pointed out in a plan
const looks = (subject: string) => {
  const row = { uid: 1, from: "shop@shop.example", name: "Shop", to: "", cc: "", subject, day: 0, time: 1, size: 1, unread: false, starred: false, replied: false, bulk: true, files: false } satisfies Row;
  return "worth_a_look" in summarise({ go: [row], held: { starred: [], replied: [], people: [] } });
};
for (const t of ["Order Received (Shop.com #C0001)", "Order Dispatched", "Order Delivered", "Your order has shipped", "Your Shop.com order #12", "Thanks for your purchase, Sam", "Thank you for your booking"]) assert.ok(looks(t), t);
for (const t of ["You've now got free delivery on all orders", "Pre-order now", "In order to win", "20% off your next order"]) assert.ok(!looks(t), t);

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
const refuse = async (parts: (string | Uint8Array)[], verb: string) =>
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
for (const wrong of ["in:inbox OR from:x", "-in:inbox", "newer_than:3h OR a", "is:snoozed", "has:drive", "filename:x", "from:", "after:2026-02-30"]) assert.throws(() => parseQuery(wrong, NOW), Error, wrong);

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
for (const wrong of ["", "mei", "a@b", "a@b.example, c@d.example", "a@b.example\r\nBcc: x@y.example", "x <a@b.example> y", "a b@c.example", "a@-b.example"]) assert.throws(() => parseAddress(wrong), Error, wrong);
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
// The same answer as the rule written out in words, for any mix of dots and line ends, in a copy no longer than itself
{
  const byRule = (s: string) => {
    const t = s.replace(/\r\n|\r|\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
    return `${t}${t === "" || t.endsWith("\r\n") ? "" : "\r\n"}.\r\n`;
  };
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (const s of ["", ".", "\r", "\n", "\r\n", "a\r", "\r\r\n\n.", "..\r.\n.\r\n.", ...Array.from({ length: 400 }, () => Array.from({ length: next() % 40 }, () => ".\r\na b"[next() % 7]).join(""))]) {
    const out = dotStuff(Uint8Array.from(s, (c) => c.charCodeAt(0)));
    assert.equal(plainText(out), byRule(s), JSON.stringify(s));
    assert.equal(out.buffer.byteLength, out.byteLength, `a copy as long as the answer for ${JSON.stringify(s)}`);
  }
}

// An id chosen by whoever wrote the answered message goes out only as printable ASCII that fits a line
{
  const odd = ["<a\u0000b@x.example>", "<café@x.example>", `<${"a".repeat(1200)}@x.example>`];
  const { raw } = buildMessage({ from: "me@b.example", to: ["mei@client.example"], cc: [], bcc: [], subject: "Re: x", text: "x", inReplyTo: odd[0], references: ["<visit-1@client.example>", ...odd], files: [{ filename: "p.png", mime_type: "image/png", bytes: enc.encode("x"), content_id: "p\u0000q@x.example" }] });
  const text = plainText(raw);
  assert.ok(!/^In-Reply-To:/m.test(text), "an id with a NUL is not written");
  assert.ok(/^References: <visit-1@client\.example>\r$/m.test(text), "the plain id stays, alone");
  assert.ok(!/^Content-ID:/m.test(text), "nor is a picture's id");
  assert.ok(text.split("\r\n").every((l) => l.length <= 998 && !/[^\x20-\x7e]/.test(l)), "every line is printable and fits");
  const kept = plainText(buildMessage({ from: "me@b.example", to: ["mei@client.example"], cc: [], bcc: [], subject: "Re: x", text: "x", inReplyTo: "<visit-3@client.example>", references: ["<visit-1@client.example>", "<visit-3@client.example>"], files: [{ filename: "p.png", mime_type: "image/png", bytes: enc.encode("x"), content_id: "<p1@x.example>" }] }).raw);
  assert.ok(/^In-Reply-To: <visit-3@client\.example>\r$/m.test(kept) && /^References: <visit-1@client\.example>\r\n <visit-3@client\.example>\r$/m.test(kept) && /^Content-ID: <p1@x\.example>\r$/m.test(kept), "ordinary ids are written as before");
  // A long id that still fits its line is somebody's real one: it is kept, so the reply stays in its conversation.
  const long = `<${"a".repeat(880)}@x.example>`;
  const far = plainText(buildMessage({ from: "me@b.example", to: ["mei@client.example"], cc: [], bcc: [], subject: "Re: x", text: "x", inReplyTo: long, references: [long], files: [] }).raw);
  assert.ok(far.includes(`In-Reply-To: ${long}\r\n`) && far.split("\r\n").every((l) => l.length <= 998), "a long id that fits is kept");
}

// Encryption can be switched off for the local test server and for nothing else
assert.equal(wantsTls(undefined, "imap.mail.me.com"), true);
assert.equal(wantsTls("on", "127.0.0.1"), true);
for (const local of ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"]) assert.equal(wantsTls("off", local), false, local);
for (const far of ["imap.mail.me.com", "smtp.mail.yahoo.com", "localhost.evil.example", "127.0.0.1.evil.example", "10.0.0.5", ""]) assert.throws(() => wantsTls("off", far), /local test server/, far);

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

// A lost answer sends the owner to Sent only where the service files sent mail by itself
{
  const lost = () => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    let inData = false;
    return {
      readable: new ReadableStream<Uint8Array>({ start: (c) => { ctl = c; c.enqueue(enc.encode("220 hi\r\n")); } }),
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => {
          const l = new TextDecoder().decode(chunk);
          // The message is taken, and the line drops before the answer.
          if (inData) return void (l === ".\r\n" && ctl.close());
          inData = l.startsWith("DATA");
          ctl.enqueue(enc.encode(l.startsWith("AUTH") ? "235 ok\r\n" : inData ? "354 go\r\n" : "250 ok\r\n"));
        },
      }),
      close: () => {},
    };
  };
  const said = () => sendMail({ user: "u", password: "p", connect: lost }, "a@b.example", ["c@d.example"], enc.encode("x")).then(() => "sent", (e: Error) => e.message);
  const onICloud = await said();
  assert.ok(/It may have been sent/.test(onICloud) && /No copy was saved in Sent/.test(onICloud) && !/your Sent folder/.test(onICloud), onICloud);
  useProvider("yahoo");
  const onYahoo = await said();
  useProvider("icloud");
  assert.ok(/It may have been sent/.test(onYahoo) && /your Sent folder/.test(onYahoo), onYahoo);
}

// Clean-up: headers, who may go, and leaving a list
{
  const h = headerFields(enc.encode('From: =?utf-8?Q?Caf=C3=A9?= <Hi@Shop.example>\r\nSubject: a\r\n b\r\nList-Unsubscribe: <mailto:a@b.example?subject=x>,\r\n <https://shop.example/u?id=1>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\n'));
  assert.equal(h.get("subject"), "a b");
  assert.deepEqual(peopleIn(h.get("from")), { addresses: ["hi@shop.example"], name: "Café" });
  assert.ok(isBulkHeader(h) && !isBulkHeader(new Map([["auto-submitted", "no"]])));
  const w = wayOut(h.get("list-unsubscribe"), h.get("list-unsubscribe-post"));
  assert.deepEqual(w, { link: "https://shop.example/u?id=1", oneClick: "https://shop.example/u?id=1", email: { to: "a@b.example", subject: "x", body: "unsubscribe" } });
  assert.equal(wayOut("<https://shop.example/u>", undefined).oneClick, undefined);
  for (const bad of ["http://shop.example/u", "https://127.0.0.1/u", "https://[::1]/u", "https://localhost/u", "https://box.local/u", "https://a:b@shop.example/", "https://shop.example:8443/", "https://2130706433/", "https://intranet/u"]) assert.equal(publicHttps(bad), false, bad);
  assert.ok(signed("atlas1.free.mail.bf1.yahoo.com; dkim=pass header.i=@shop.example; spf=pass"));
  assert.ok(!signed("atlas1.free.mail.bf1.yahoo.com; dkim=fail; spf=pass") && !signed("mx.evil.example; dkim=pass") && !signed("yahoo.evil.example; dkim=pass") && !signed("notyahoo.com; dkim=pass") && !signed(undefined));
  assert.equal(mainDomain("a@mail.shop.com.my"), "shop.com.my");
  assert.equal(mainDomain("a@mail.shop.example"), "shop.example");

  let asked: [unknown, RequestInit | undefined] | null = null;
  const reply = (status: number) => (async (url: unknown, init?: RequestInit) => ((asked = [url, init]), new Response(null, { status }))) as typeof fetch;
  assert.deepEqual(await oneClick(w.oneClick!, reply(200)), { ok: true, status: 200 });
  assert.equal(asked![1]!.method, "POST");
  assert.equal(asked![1]!.body, "List-Unsubscribe=One-Click");
  assert.equal(asked![1]!.redirect, "manual");
  assert.equal((await oneClick(w.oneClick!, reply(302))).ok, false);
  asked = null;
  await assert.rejects(oneClick("https://localhost/u", reply(200)));
  assert.equal(asked, null);

  const row = (over: Partial<Row>): Row => ({ uid: 1, from: "news@shop.example", name: "Shop", to: "me@x.example", cc: "", subject: "Big sale", day: Date.UTC(2025, 0, 10), time: Date.UTC(2025, 0, 10), size: 2000, unread: true, starred: false, replied: false, bulk: true, files: false, ...over });
  const test = (q: string, over: Partial<Row> = {}) => fits(parseQuery(q).tree!, row(over));
  assert.equal(test("from:shop -subject:receipt"), true);
  assert.equal(test("from:shop -subject:receipt", { subject: "Your receipt" }), false);
  assert.equal(test("{from:other subject:sale} is:unread"), true);
  assert.equal(test("before:2025-01-10"), false);
  assert.equal(test("after:2025-01-10 larger:1k"), true);
  assert.equal(test("-body:hats"), undefined); // Only the server can tell.
  assert.equal(test("from:other hats"), false);
  assert.equal(test("-sale"), false); // Seen in the subject, whatever the server says.
  assert.equal(test("-has:attachment", { files: true }), false);
  assert.deepEqual(onlyTheServerKnows(parseQuery("from:a -hats has:attachment").tree!), ["hats"]);
  assert.equal(senderKey("Ali <Ali@X.com>"), "ali@x.com");
  assert.equal(senderKey("@shop.com"), "shop.com");
  for (const bad of ["com", "shop", "a b.com", ""]) assert.throws(() => senderKey(bad));
  assert.ok(hasNot(parseQuery("a (b -c)").tree!) && !hasNot(parseQuery("a OR b").tree!));

  const v = sortOut([row({}), row({ uid: 2, starred: true }), row({ uid: 3, replied: true }), row({ uid: 4, from: "pal@x.example" })], new Set(["pal@x.example"]), ["replied"]);
  assert.deepEqual([v.go.map((r) => r.uid), v.held.starred.length, v.held.people.length], [[1, 3], 1, 1]);
  const both = [row({ from: "pal@x.example", starred: true, replied: true })];
  assert.equal(sortOut(both, new Set(["pal@x.example"]), ["starred", "replied"]).held.people.length, 1);
  assert.equal(sortOut(both, new Set(["pal@x.example"]), ["starred", "replied", "people"]).go.length, 1);
}

// Tries at the passphrase: five an hour from one address, twenty a day in all
{
  const HOUR = 3_600_000;
  const NOON = Date.UTC(2026, 0, 1, 12);
  /** Takes up to n tries and says how many were let through. */
  const run = (tries: Tries | undefined, address: (i: number) => string, n: number, now: number) => {
    let through = 0;
    for (let i = 0; i < n; i++) {
      const next = take(tries, address(i), now);
      if (next) [tries, through] = [next, through + 1];
    }
    return { tries: tries!, through };
  };
  const a = run(undefined, () => "a", 9, NOON);
  assert.equal(a.through, 5);
  assert.equal(run(a.tries, () => "b", 9, NOON).through, 5);
  assert.equal(run(a.tries, () => "a", 9, NOON + HOUR - 1).through, 0);
  assert.equal(run(a.tries, () => "a", 9, NOON - HOUR).through, 0, "a clock that slips back clears nothing");
  const later = run(a.tries, () => "a", 9, NOON + HOUR);
  assert.deepEqual([later.through, later.tries.inAll], [5, 10], "a new hour, the same day");
  const many = run(later.tries, (i) => `x${i}`, 99, NOON + HOUR);
  assert.equal(many.through, 10);
  assert.equal(run(many.tries, () => "new", 9, NOON + 11 * HOUR).through, 0, "shut for the rest of the day");
  assert.equal(run(many.tries, () => "new", 9, NOON + 12 * HOUR).through, 5);

  // Given back to the hour and day it was taken from, and to no other
  const back = giveBack(a.tries, "a", a.tries);
  assert.deepEqual([back.byAddress.get("a"), back.inAll], [4, 4]);
  const once = take(undefined, "a", NOON)!;
  assert.deepEqual([giveBack(once, "a", once).byAddress.size, giveBack(once, "a", once).inAll], [0, 0]);
  const old = giveBack(later.tries, "a", a.tries);
  assert.deepEqual([old.byAddress.get("a"), old.inAll], [5, 9]);
  const nextDay = run(a.tries, () => "a", 2, NOON + 12 * HOUR).tries;
  assert.deepEqual([giveBack(nextDay, "a", a.tries).byAddress.get("a"), giveBack(nextDay, "a", a.tries).inAll], [2, 2]);

  // The passphrase is looked at only after the try is counted
  const said: string[] = [];
  const counter = (over: Partial<Counter> = {}): Counter => ({
    take: async () => (said.push("take"), { hour: 1, day: 1 }),
    giveBack: async () => void said.push("back"),
    ...over,
  });
  const trying = async (get: () => Counter, right: boolean) => {
    said.length = 0;
    return `${await judge(get, "a", async () => (said.push("compare"), right))}: ${said.join()}`;
  };
  const broken = () => Promise.reject(new Error("no"));
  assert.equal(await trying(() => counter(), true), "right: take,compare,back");
  assert.equal(await trying(() => counter(), false), "wrong: take,compare");
  assert.equal(await trying(() => counter({ take: async () => null }), true), "locked: ");
  assert.equal(await trying(() => counter({ take: broken }), true), "uncounted: ");
  assert.equal(await trying(() => (undefined as unknown as { x: Counter }).x, true), "uncounted: ");
  assert.equal(await trying(() => counter({ giveBack: broken }), true), "right: take,compare");
}

console.log("unit tests: all passed");
