import assert from "node:assert/strict";
import { ImapClient, tokenize } from "../src/imap";
import { encodeMailbox, decodeMailbox } from "../src/utf7";
import { imapDate } from "../src/mail";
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
assert.equal(sent.length, 0, "nothing reached the wire");
console.log("unit tests: all passed");
