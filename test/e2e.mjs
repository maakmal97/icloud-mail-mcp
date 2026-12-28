// End-to-end test against `wrangler dev` + test/fake-imap.mjs.
// Walks the whole OAuth flow (DCR + PKCE + consent with passphrase) and calls every tool.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import assert from "node:assert/strict";

const BASE = process.env.BASE || "http://localhost:8787";
const REDIRECT = "http://localhost:9999/callback";
const YAHOO = process.env.PROVIDER === "yahoo";
/** The same folders under each service's own names. */
const [TRASH, SENT, DRAFTS] = YAHOO ? ["Trash", "Sent", "Draft"] : ["Deleted Messages", "Sent Messages", "Drafts"];
const PASSPHRASE = "correct horse battery staple";
const results = [];
const check = (name, cond, extra = "") => {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
  if (!cond) process.exitCode = 1;
};
// Printed as the run ends, whatever ended it: a crash must not hide the FAIL that explains it.
process.on("exit", () => {
  console.log(results.join("\n"));
  console.log(`${results.filter((x) => x.startsWith("PASS")).length} of ${results.length} passed`);
});

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// 1. No token -> 401 with resource metadata
let r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
check("unauthenticated /mcp gets 401", r.status === 401, r.headers.get("www-authenticate"));
check("401 points at resource metadata", /resource_metadata=/.test(r.headers.get("www-authenticate") || ""));

r = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
const prm = await r.json();
check("protected resource metadata", r.ok && prm.resource === `${BASE}/mcp`, JSON.stringify(prm.scopes_supported));
r = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
const asm = await r.json();
check("authorization server metadata", r.ok && !!asm.registration_endpoint, asm.registration_endpoint);

// 2. Dynamic client registration
async function register(redirect) {
  const res = await fetch(asm.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test Client", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }),
  });
  return res.json();
}
const client = await register(REDIRECT);
check("DCR registers a client", !!client.client_id);

// 3. Authorize with PKCE
const verifier = b64url(crypto.randomBytes(32));
const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
const authUrl = (cid, redirect) => {
  const u = new URL(asm.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cid);
  u.searchParams.set("redirect_uri", redirect);
  u.searchParams.set("scope", "mail:read mail:organize mail:send offline_access");
  u.searchParams.set("state", "xyz");
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("resource", `${BASE}/mcp`);
  return u;
};

// Disallowed redirect host is refused before any consent
const evil = await register("https://evil.example/cb");
r = await fetch(authUrl(evil.client_id, "https://evil.example/cb"), { redirect: "manual" });
check("redirect to a non-Claude host is refused", r.status === 403);

r = await fetch(authUrl(client.client_id, REDIRECT), { redirect: "manual" });
const html = await r.text();
const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
check("consent page renders with handle", r.status === 200 && !!handle);
check("consent page forbids framing", (r.headers.get("x-frame-options") || "") === "DENY");

check("the page offers organising ticked and sending unticked", /name="organise" value="yes" checked/.test(html) && /name="send" value="yes">/.test(html));

const post = (pass, decision = "approve") =>
  fetch(`${BASE}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: BASE },
    body: new URLSearchParams({ handle, passphrase: pass, decision }),
  });

const firstWrongTry = Date.now();
r = await post("wrong passphrase");
check("wrong passphrase is refused", r.status === 401);
r = await post(PASSPHRASE);
// The way back is a page, not a 302: Chrome blocks a cross-site redirect after a form post
// when the form's CSP says form-action 'self'.
const back = await r.text();
const loc = (/<a href="([^"]+)"/.exec(back)?.[1] || "").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
check("the way back to Claude is not a form redirect", r.status === 200 && !r.headers.get("location") && back.includes('http-equiv="refresh"'));
check("right passphrase returns a code", loc.startsWith(REDIRECT) && loc.includes("code="), loc.slice(0, 60));
const code = new URL(loc).searchParams.get("code");

// 4. Token exchange
r = await fetch(asm.token_endpoint, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
});
let tok = await r.json();
check("token exchange", !!tok.access_token, `scope=${tok.scope} refresh=${!!tok.refresh_token}`);

// 5. MCP calls
let id = 0;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${tok.access_token}`,
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  const data = text.trim().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
  try { return { status: res.status, body: JSON.parse(data) }; } catch { return { status: res.status, raw: text }; }
}
const toolJson = (res) => JSON.parse(res.body.result.content[0].text);

let res = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check("initialize", res.status === 200 && !!res.body?.result?.serverInfo, JSON.stringify(res.body?.result?.serverInfo ?? res.raw ?? res.body).slice(0, 120));
{
  const info = res.body?.result?.serverInfo ?? {};
  check("the server names itself and carries an inline icon", info.title === (YAHOO ? "Yahoo Mail" : "iCloud Mail") && /^data:image\/png;base64,iVBOR/.test(info.icons?.[0]?.src ?? ""), JSON.stringify(info).slice(0, 200));
  check("server info stays under Claude's 16,000 characters", JSON.stringify(info).length < 16_000, JSON.stringify(info).length);
  check("the server says the manifest's version", info.version === JSON.parse(fs.readFileSync("package.json", "utf8")).version, info.version);
  for (const p of ["/icon.png", "/favicon.ico", "/favicon.png", "/apple-touch-icon.png"]) {
    const icon = await fetch(new URL(p, BASE));
    const head = new Uint8Array(await icon.arrayBuffer());
    check(`${p} is a picture`, icon.status === 200 && icon.headers.get("content-type") === "image/png" && head[0] === 0x89 && head[1] === 0x50);
    // A PNG's width stands in its bytes 16 to 19 and its kind in byte 25: 2 has nothing clear, as a home screen wants, and 6 has clear corners.
    const want = p.startsWith("/favicon") ? [32, 6] : [180, 2];
    check(`${p} is ${want[0]}px, ${want[1] === 2 ? "square and solid" : "with clear corners"}`, new DataView(head.buffer).getUint32(16) === want[0] && head[25] === want[1]);
  }
}
res = await rpc("tools/list", {});
const names = res.body?.result?.tools?.map((t) => t.name) ?? [];
check("a connection with nothing ticked gets only the reading tools", names.length === (YAHOO ? 8 : 7) && ["list_mailboxes", "list_recent", "search_messages", "read_message", "read_attachment", "read_thread", "list_conversations"].every((n) => names.includes(n)), names.join(","));
check("every tool is marked read-only", (res.body?.result?.tools ?? []).every((t) => t.annotations?.readOnlyHint === true));

res = await rpc("tools/call", { name: "list_mailboxes", arguments: {} });
const boxes = toolJson(res);
check("list_mailboxes skips \\Noselect and decodes UTF-7", boxes.length === (YAHOO ? 8 : 7) && !boxes.some((b) => b.name === "Parent") && boxes.some((b) => b.name === "Résumé") && boxes.some((b) => b.special_use === "Trash") && boxes.find((b) => b.name === "INBOX").unread === 7, JSON.stringify(boxes));

res = await rpc("tools/call", { name: "list_recent", arguments: { limit: 2 } });
const recent = toolJson(res);
check("list_recent returns newest 2, newest first", recent.length === 2 && recent[0].uid === 105 && recent[1].uid === 102, recent.map((m) => m.uid).join(","));
check("encoded-word subject and sender decoded", recent[1].subject === "Café receipt" && recent[1].from.startsWith("Café Barista"), `${recent[1].subject} / ${recent[1].from}`);

res = await rpc("tools/call", { name: "search_messages", arguments: { from: "majestic" } });
const hits = toolJson(res).messages;
check("search by sender", hits.length === 1 && hits[0].uid === 101 && hits[0].unread === false);

res = await rpc("tools/call", { name: "search_messages", arguments: { mailbox: "*", subject: "cv" } });
const allHits = toolJson(res).messages;
check("search across every mailbox", allHits.length === 1 && allHits[0].mailbox === "Résumé", JSON.stringify(allHits.map((h) => [h.mailbox, h.uid])));

res = await rpc("tools/call", { name: "search_messages", arguments: { subject: "Café" } });
check("non-ASCII search uses a UTF-8 literal", !res.body.result.isError, res.body.result.content[0].text.slice(0, 80));

res = await rpc("tools/call", { name: "read_message", arguments: { uid: 102 } });
const html2 = toolJson(res);
check("read_message converts HTML to text", html2.body_format === "html-converted" && html2.body.includes("Hello & welcome") && !html2.body.includes("color:red"), JSON.stringify(html2.body));

res = await rpc("tools/call", { name: "read_message", arguments: { uid: 105 } });
const att = toolJson(res);
check("a broken PDF is noted without hiding the message", typeof att.attachments[0].note === "string" && att.attachments.length === 1 && att.attachments[0].filename === "statement.pdf" && att.body.includes("Statement attached"), JSON.stringify(att.attachments));

// Whole emails: paging, embedded booking data, hidden characters, long links, every attachment type
const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).body.result;
const parsed = (result) => JSON.parse(result.content[0].text);
const trash = { mailbox: TRASH };
let page1 = parsed(await call("search_messages", { ...trash, from: "trip", limit: 1 }));
check("newest by date comes first, whatever order it was deleted in", page1.total_matches === 2 && page1.messages[0].uid === 8 && page1.next_offset === 1);
page1 = parsed(await call("search_messages", { ...trash, from: "trip", limit: 1, offset: 1 }));
check("search pages on to the last match", page1.messages[0].uid === 9 && page1.next_offset === null);

const rich = parsed(await call("read_message", { ...trash, uid: 8 }));
check("a stub text part is passed over for the full HTML", rich.body_format === "html-converted" && rich.body.endsWith("THE END") && rich.next_offset === null);
check("hidden characters, comments and long links are cleaned", rich.body.includes("Booking No. 1433816") && !rich.body.includes("office only") && rich.body.includes("https://links.hotel.example/…") && rich.body.includes("[image: Paid RM 920.67]"));
check("embedded booking data is returned", rich.structured_data?.[0]?.reservationNumber === "1433");
check("document text comes with the message", rich.attachments[0].text.includes("Receipt total RM 920.67") && /scan/.test(rich.attachments[1].note) && rich.attachments[2].text.includes("MYR 200") && rich.attachments[3].text.includes("458.5") && rich.attachments[4].text === undefined);
const bare = parsed(await call("read_message", { ...trash, uid: 8, attachment_text: false }));
check("document text can be left out", bare.attachments.every((a) => a.text === undefined));
let joined = "";
for (let at = 0; at !== null; ) {
  const p = parsed(await call("read_message", { ...trash, uid: 8, max_chars: 500, offset: at }));
  joined += p.body;
  at = p.next_offset;
}
check("pages of a long body join into the whole", joined === rich.body);
const full = parsed(await call("read_message", { ...trash, uid: 8, full_links: true }));
check("full links on request", full.body.includes("x".repeat(300)));

const file = (index, extra = {}) => call("read_attachment", { ...trash, uid: 8, index, ...extra });
check("attachments carry index and kind", rich.attachments.map((a) => a.kind).join() === "pdf,pdf,word,excel,image" && rich.attachments[4].inline === true, rich.attachments.map((a) => a.kind).join());
const receipt = parsed(await file(0));
check("PDF text, every page", receipt.pages === 2 && receipt.text.includes("Receipt total RM 920.67") && receipt.text.includes("Page two terms"), JSON.stringify(receipt.text ?? receipt));
const scan = parsed(await file(1));
check("a PDF with no text says so", scan.text === "" && /scan/.test(scan.note));
check("Word text", parsed(await file(2)).text === "Deposit & refund letter\nMYR 200 returned");
check("Excel cells", parsed(await file(3)).text.includes("A2: 1201 | B2: 458.5"));
const pic = await file(4);
check("pictures come back as pictures", pic.content[1]?.type === "image" && pic.content[1].mimeType === "image/png");
const original = await file(0, { as: "file" });
check("original file on request", Buffer.from(original.content[1].resource.blob, "base64").toString("latin1").startsWith("%PDF-1.4"));
check("missing attachment gives a clean error", (await file(9)).isError === true);

res = await rpc("tools/call", { name: "read_message", arguments: { uid: 999 } });
check("missing uid gives a clean error", res.body.result.isError === true);

res = await rpc("tools/call", { name: "search_messages", arguments: { since: "2026-13-40" } });
check("bad date is refused", res.body.result?.isError === true || !!res.body.error);

// ---- searching --------------------------------------------------------------

const found = async (args) => parsed(await call("search_messages", args));
const uidsOf = (x) => x.messages.map((m) => m.uid).sort((a, b) => a - b).join();
let q = await found({ query: "from:majestic OR from:supplier" });
check("OR joins two senders", uidsOf(q) === "101,105", uidsOf(q));
q = await found({ query: "{from:majestic from:supplier} -subject:invoice" });
check("braces and minus", uidsOf(q) === "105", uidsOf(q));
q = await found({ query: "subject:Café" });
check("a word with accents inside a query", uidsOf(q) === "102", uidsOf(q));
q = await found({ query: 'has:attachment in:inbox "Statement attached"' });
check("has:attachment, a phrase and in:", uidsOf(q) === "105" && q.messages[0].attachments?.join() === "statement.pdf", JSON.stringify(q.messages[0]));
q = await found({ query: "from:tan" });
check("no mailbox means everything but Trash and Junk, and says what is there", uidsOf(q) === "201" && q.also_in_trash_or_junk === 1, JSON.stringify([uidsOf(q), q.also_in_trash_or_junk]));
q = await found({ query: "from:tan in:anywhere" });
check("in:anywhere reaches Trash", uidsOf(q) === "21,201", uidsOf(q));
q = await found({ query: "in:sent subject:roof" });
check("a folder by what it is for", q.messages[0]?.mailbox === SENT);
q = await found({ mailbox: "INBOX", since: "2026-12-14T12:00:00+08:00" });
check("since an exact time", uidsOf(q) === "105,202,203,204,205,206", uidsOf(q));
let bad = await call("search_messages", { query: "is:important" });
check("an operator iCloud has no answer to says so", bad.isError && /is:unread/.test(bad.content[0].text));
q = await found({ query: "from:majestic" });
check("summaries carry a snippet and flags", q.messages[0].snippet.startsWith("Thank you for staying") && q.messages[0].flagged === false && q.messages[0].replied === false);
q = await found({ query: "from:trip subject:confirmation", mailbox: "trash" });
check("a snippet from a long HTML message", q.messages[0].snippet.startsWith("Booking No. 1433816") && q.messages[0].attachments.length === 4, JSON.stringify(q.messages[0]));
q = await found({ query: "from:paper.example" });
check("newsletters are marked as bulk", q.messages[0].bulk === true);
bad = await call("list_recent", { mailbox: "Nowhere" });
check("an unknown folder lists the real ones", bad.isError && bad.content[0].text.includes(TRASH));

// ---- conversations ----------------------------------------------------------

const talk = parsed(await call("read_thread", { uid: 201 }));
check("a conversation is gathered from Inbox, Sent and Trash, in order", talk.messages.map((m) => m.uid).join() === "21,301,201" && talk.messages[1].sent_by_you, JSON.stringify(talk.messages.map((m) => [m.mailbox, m.uid])));
check("quoted text is left out", talk.messages[2].body.endsWith("confirm the address?") && talk.messages[1].body === "Would Thursday suit?");
const ticket = parsed(await call("read_thread", { mailbox: "sent", uid: 303 }));
check("a ticket reply that cites nothing still joins", ticket.messages.map((m) => m.uid).join() === "303,22", JSON.stringify(ticket.messages.map((m) => m.uid)));

const convs = async (args) => parsed(await call("list_conversations", { since: "2026-12-10", ...args })).conversations;
const mine = await convs({ waiting_on: "you" });
check("waiting on the owner: Mei, and not the newsletter or deleted mail", mine.some((c) => c.subject === "Site visit" && c.message_count === 3) && !mine.some((c) => /brief|Refund/.test(c.subject)), JSON.stringify(mine.map((c) => c.subject)));
check("nor notices nobody reads replies to", !mine.some((c) => /Card payment|Your history/.test(c.subject)), JSON.stringify(mine.map((c) => c.subject)));
check("but a hotel's question, and a ticket the owner wrote in, still wait", ["Your room", "Router"].every((s) => mine.some((c) => c.subject === s)), JSON.stringify(mine.map((c) => c.subject)));
const latest = await convs({ since: "2026-12-14T00:00:00+08:00" });
check("a short check still sees what came before", latest.find((c) => c.subject === "Site visit")?.message_count === 3 && !latest.some((c) => /roof/.test(c.subject)), JSON.stringify(latest.map((c) => [c.subject, c.message_count])));
const theirs = await convs({ waiting_on: "them" });
check("waiting on the other side: only the roof quote", theirs.map((c) => c.subject).join() === "Quote for the roof", JSON.stringify(theirs.map((c) => c.subject)));

// The reading connection can't change anything, even by naming the tools.
for (const name of ["update_messages", "move_messages", "trash_messages", "save_draft", "send_message", "send_draft"]) {
  const x = await rpc("tools/call", { name, arguments: { uid: 101, uids: [101], to: ["a@b.example"], read: true, body: "x", subject: "x" } });
  if (!(x.body?.error || x.body?.result?.isError)) check(`${name} is refused without permission`, false);
}
const logText = () => fs.readFileSync(process.env.FAKE_IMAP_LOG || "/tmp/fake-imap.log", "utf8");
const WRITES = /^(SELECT|STORE|UID STORE|COPY|UID COPY|MOVE|UID MOVE|EXPUNGE|UID EXPUNGE|APPEND|DELETE|RENAME|CREATE)\b/i;
check("a reading connection sends no command that could change mail", !logText().split("\n").some((l) => WRITES.test(l)));

// ---- changing mail ----------------------------------------------------------

async function signIn(choices) {
  const c = await register(REDIRECT);
  const first = await fetch(authUrl(c.client_id, REDIRECT), { redirect: "manual" });
  const jar = first.headers.getSetCookie().map((x) => x.split(";")[0]).join("; ");
  const h = /name="handle" value="([^"]+)"/.exec(await first.text())[1];
  const done = await (await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar, origin: BASE }, body: new URLSearchParams({ handle: h, passphrase: PASSPHRASE, decision: "approve", ...choices }) })).text();
  const url = new URL(/<a href="([^"]+)"/.exec(done)[1].replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n))));
  const t = await fetch(asm.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code"), redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }) });
  return t.json();
}
const toolNames = async () => (await rpc("tools/list", {})).body.result.tools.map((t) => t.name);
tok = await signIn({ organise: "yes" });
let have = await toolNames();
check("organising alone brings drafts but no sending", have.includes("save_draft") && !have.some((n) => n.startsWith("send_")), have.join());
tok = await signIn({ organise: "yes", send: "yes" });
have = await toolNames();
check("both boxes bring every tool", have.length === (YAHOO ? 19 : 14), String(have.length));

/** Talks straight to the fake mail server. */
const control = (line) => new Promise((done) => {
  const s = net.connect(YAHOO ? 1153 : 1143, "127.0.0.1", () => s.write(`x ${line}\r\n`));
  s.on("data", (d) => { if (d.toString().includes("x OK")) { s.destroy(); done(); } });
});
const box = async (mailbox) => parsed(await call("list_recent", { mailbox, limit: 50 }));

let out = parsed(await call("update_messages", { uids: [102, 999], read: true, flagged: true }));
check("marking read and flagged, naming what isn't there", out.messages[0].unread === false && out.messages[0].flagged === true && out.not_found.join() === "999", JSON.stringify(out));
const wasCalled = new Map((await box("INBOX")).map((m) => [m.uid, m.subject]));
out = parsed(await call("move_messages", { uids: [102, 105], to: "archive" }));
const nowCalled = new Map((await box("Archive")).map((m) => [m.uid, m.subject]));
check("moving returns the new uid of each message", out.to === "Archive" && out.moved.length === 2 && nowCalled.size === 2 && out.moved.every((m) => wasCalled.get(m.uid) && nowCalled.get(m.new_uid) === wasCalled.get(m.uid)), JSON.stringify(out));
bad = await call("move_messages", { uids: [101], to: TRASH });
check("moving to Trash has its own tool", bad.isError === true);
await control("XCAPS IMAP4rev1 UIDPLUS");
out = parsed(await call("trash_messages", { uids: [101] }));
check("trashing without MOVE copies before it removes", (await box("trash")).some((m) => m.uid === out.moved[0].new_uid) && !(await box("INBOX")).some((m) => m.uid === 101));
await control("XCAPS IMAP4rev1");
bad = await call("trash_messages", { uids: [201] });
check("a server that can't move safely is left alone", bad.isError && (await box("INBOX")).some((m) => m.uid === 201));
await control("XRESET");
await call("create_mailbox", { name: "Projets été" });
check("a new folder with accents", parsed(await call("list_mailboxes", {})).some((b) => b.name === "Projets été"));

// Drafts
out = parsed(await call("save_draft", { reply_to: { uid: 201 }, reply_all: true, body: "It is 5 Jalan Example.\nSee you – Thursday." }));
check("a drafted reply addresses itself", out.to.join() === "Mei Tan <mei@client.example>" && out.cc.join() === "Raj <raj@client.example>" && out.subject === "Re: Site visit" && out.mailbox === DRAFTS && out.uid > 0, JSON.stringify(out));
const first = out.uid;
let conv = (await convs({ waiting_on: "you" })).find((c) => c.subject === "Site visit");
check("the conversation shows the draft and still waits", conv?.draft?.uid === first, JSON.stringify(conv?.draft));
out = parsed(await call("save_draft", { reply_to: { uid: 201 }, body: "Second version.", replaces_uid: first }));
const drafts = await box("Drafts");
check("a new version replaces the old, which goes to Trash", drafts.length === 1 && drafts[0].uid === out.uid && (await box("trash")).some((m) => m.snippet.startsWith("It is 5 Jalan")), JSON.stringify(drafts.map((d) => d.uid)));
const site = async (waiting_on) => (await convs({ waiting_on })).find((c) => c.subject === "Site visit");
conv = await site("you");
check("a replaced draft is no answer: the conversation still waits", conv?.draft?.uid === out.uid, JSON.stringify(await site("any")));
const binned = (await box("trash")).find((m) => m.snippet.startsWith("It is 5 Jalan")).uid;
let whole = parsed(await call("read_thread", { uid: 201 }));
check("nor is it part of the conversation", whole.messages.filter((m) => m.sent_by_you && !m.is_draft).every((m) => m.mailbox !== "Trash" && m.mailbox !== "Deleted Messages"), JSON.stringify(whole.messages.map((m) => [m.mailbox, m.uid, m.is_draft])));
whole = parsed(await call("read_thread", { mailbox: "trash", uid: binned }));
check("opened itself, it is shown as a draft among the rest", whole.messages.some((m) => m.uid === binned && m.is_draft && /^It is 5 Jalan/.test(m.body)) && whole.messages.some((m) => m.mailbox === "INBOX" && m.uid === 201), JSON.stringify(whole.messages.map((m) => [m.mailbox, m.uid, m.is_draft])));
const spare = parsed(await call("save_draft", { reply_to: { uid: 201 }, body: "Third version." }));
await call("trash_messages", { mailbox: "drafts", uids: [spare.uid] });
check("a draft thrown away is no answer either", (await site("you"))?.draft?.uid === out.uid, JSON.stringify(await site("any")));
bad = await call("save_draft", { body: "x", to: ["a@b.example"], replaces_uid: 12345 });
check("replacing a draft that is gone writes nothing", bad.isError && (await box("Drafts")).length === 1);
const outbox = () => JSON.parse(fs.readFileSync(process.env.FAKE_SMTP_LOG || "/tmp/fake-smtp.json", "utf8"));
check("nothing was sent by drafting", outbox().length === 0);

// Sending
bad = await call("send_draft", { uid: out.uid, to: ["someone@else.example"], subject: "Re: Site visit" });
check("a draft that says something else is not sent", bad.isError && /mei@client\.example/.test(bad.content[0].text) && outbox().length === 0);
let sentNow = parsed(await call("send_draft", { uid: out.uid, to: ["mei@client.example"], subject: "Re: Site visit" }));
let last = outbox().at(-1);
check("a draft is sent over TLS, signed in, to its recipients", sentNow.sent && last.encrypted && last.authed && last.from === "test@example.com" && last.to.join() === "mei@client.example", JSON.stringify([sentNow, last && { ...last, raw: undefined }]));
check("what is sent carries no draft label", /^Message-ID: <[0-9a-f-]{36}@example\.com>\r$/m.test(last.raw), /^Message-ID:.*/m.exec(last.raw)?.[0]);
check("the sent reply is threaded", /^In-Reply-To: <visit-3@client\.example>/m.test(last.raw) && last.raw.includes("<visit-1@client.example>") && last.raw.includes("> Would Thursday suit?"), last.raw.slice(0, 700));
check("then the draft is gone, Sent has it and the original is marked replied", (await box("Drafts")).length === 0 && (await box("sent")).some((m) => m.uid === sentNow.sent_copy.uid) && (await box("INBOX")).find((m) => m.uid === 201).replied);
check("and the conversation no longer waits on the owner", !(await convs({ waiting_on: "you" })).some((c) => c.subject === "Site visit"));
const spent = (await box("trash")).find((m) => m.snippet.startsWith("Second version")).uid;
whole = parsed(await call("read_thread", { mailbox: "trash", uid: spent }));
check("opened from a sent draft's copy in Trash, the conversation is whole", whole.messages.some((m) => m.uid === 201) && whole.messages.filter((m) => /^Second version/.test(m.body)).length === 1, JSON.stringify(whole.messages.map((m) => [m.mailbox, m.uid, m.is_draft])));

sentNow = parsed(await call("send_message", { to: ["Zoë Lim <zoe@friend.example>"], bcc: ["quiet@friend.example"], subject: "Café – mañana 🎉", body: ".leading dot\nfrom me", attachments: [{ filename: "résumé.txt", content_base64: Buffer.from("hello").toString("base64") }, { mailbox: "trash", uid: 8, index: 0 }] }));
last = outbox().at(-1);
check("bcc is delivered but never shown to the others", last.to.join() === "zoe@friend.example,quiet@friend.example" && !/^bcc:/im.test(last.raw) && !last.raw.includes("quiet@"));
const copy = parsed(await call("read_message", { mailbox: "sent", uid: sentNow.sent_copy.uid }));
check("the copy reads back whole: accents, emoji, dots and files", copy.subject === "Café – mañana 🎉" && copy.to === "Zoë Lim <zoe@friend.example>" && copy.body === ".leading dot\nfrom me" && copy.attachments[0].filename === "résumé.txt" && copy.attachments[0].text === "hello" && copy.attachments[1].text.includes("Receipt total RM 920.67"), JSON.stringify(copy).slice(0, 600));
check("the wire copy keeps its leading dot", /\r\n\.leading dot\r\n/.test(last.raw));

parsed(await call("send_message", { to: ["ann@friend.example"], forward: { mailbox: "trash", uid: 8 }, body: "FYI" }));
last = outbox().at(-1);
check("a forward carries the original's words and files", /^Subject: Fwd: Booking confirmation 1433/m.test(last.raw) && last.raw.includes('filename="receipt.pdf"') && last.raw.includes("Forwarded message") && last.raw.includes("multipart/alternative"));

await control("XDRAFT <café@x.example>");
parsed(await call("send_draft", { uid: 900, to: ["ann@friend.example"], subject: "Odd id" }));
check("a draft's own id goes out only as printable ASCII", /^Message-ID: <[0-9a-f-]{36}@example\.com>\r$/m.test(outbox().at(-1).raw), /^Message-ID:.*/m.exec(outbox().at(-1).raw)?.[0]);
conv = (await convs({ waiting_on: "any" })).find((c) => c.subject === "Odd id");
// Yahoo keeps no mark on a draft another app wrote.
if (!YAHOO) check("and it counts once, though its copy in Trash has the odd id", conv?.message_count === 1 && conv.waiting_on === "them", JSON.stringify(conv));

// Sending from another address
const HIDDEN = "dusk_kiwi.0x@icloud.example";
const real = /test@example\.com|example\.com/;
sentNow = parsed(await call("send_message", { from: `Test Owner <${HIDDEN}>`, to: ["ann@friend.example"], subject: "Hidden", body: "Hello" }));
last = outbox().at(-1);
check("mail from another address shows the usual one nowhere", sentNow.from === HIDDEN && last.from === HIDDEN && last.raw.startsWith(`From: ${HIDDEN}\r\n`) && !real.test(last.raw) && !last.raw.includes("Test Owner"), last.raw);
out = parsed(await call("save_draft", { from: HIDDEN, to: ["ann@friend.example"], subject: "Hidden draft", body: "One" }));
out = parsed(await call("save_draft", { to: ["ann@friend.example"], subject: "Hidden draft", body: "Two", replaces_uid: out.uid }));
check("a new version of a draft keeps its sender", out.from === HIDDEN, JSON.stringify(out));
let before = outbox().length;
bad = await call("send_draft", { uid: out.uid, to: ["ann@friend.example"], subject: "Hidden draft" });
check("a draft from another address needs it confirmed", bad.isError && bad.content[0].text.includes(HIDDEN) && outbox().length === before, bad.content[0].text);
parsed(await call("send_draft", { uid: out.uid, from: HIDDEN, to: ["ann@friend.example"], subject: "Hidden draft" }));
last = outbox().at(-1);
check("and then goes out from it alone", last.from === HIDDEN && !real.test(last.raw), last.raw);
await control(`XDRAFT <abc@example.com> "Test Owner <${HIDDEN}>" "From Mail"`);
parsed(await call("send_draft", { uid: 900, from: HIDDEN, to: ["ann@friend.example"], subject: "From Mail" }));
last = outbox().at(-1);
check("so does one another app wrote, less all that names the owner", last.from === HIDDEN && last.raw.includes(`From: ${HIDDEN}\r\n`) && !real.test(last.raw) && !last.raw.includes("Test Owner"), last.raw);
out = parsed(await call("save_draft", { to: ["ann@friend.example"], subject: "Plain", body: "x" }));
before = outbox().length;
bad = await call("send_draft", { uid: out.uid, from: HIDDEN, to: ["ann@friend.example"], subject: "Plain" });
check("a draft from the usual address is not sent as a hidden one", bad.isError && outbox().length === before, bad.content[0].text);
await call("trash_messages", { mailbox: "drafts", uids: [out.uid] });
await control(`XDRAFT <two@x.example> "test@example.com, ${HIDDEN}" "Two"`);
bad = await call("send_draft", { uid: 900, to: ["ann@friend.example"], subject: "Two" });
check("a draft with two senders is not sent", bad.isError && /more than one sender/.test(bad.content[0].text) && outbox().length === before, bad.content[0].text);
await call("trash_messages", { mailbox: "drafts", uids: [900] });
bad = await call("send_message", { from: "", to: ["ann@friend.example"], subject: "x", body: "x" });
check("an empty sender is refused, not taken as the usual one", bad.isError === true && outbox().length === before);
conv = (await convs({ waiting_on: "any" })).find((c) => c.subject === "Hidden draft");
check("a sent hidden draft counts once", conv?.message_count === 1, JSON.stringify(conv));

let count = outbox().length;
bad = await call("send_message", { to: ["ok@friend.example", "reject@friend.example"], subject: "x", body: "x" });
check("one refused address stops the whole message", bad.isError && /Not sent.*reject@friend\.example/.test(bad.content[0].text) && outbox().length === count, bad.content[0].text);
bad = await call("send_message", { to: ["a@friend.example\r\nRCPT TO:<evil@x.example>"], subject: "x", body: "x" });
check("an address can't smuggle a command", bad.isError === true && outbox().length === count);
parsed(await call("send_message", { to: ["a@friend.example"], subject: "Hi\r\nBcc: evil@x.example", body: "x" }));
check("a subject can't smuggle a header", !/^Bcc:/m.test(outbox().at(-1).raw) && outbox().at(-1).to.length === 1);
bad = await call("send_message", { to: ["a@friend.example"], subject: "vanish", body: "x" });
check("a lost answer says it may have been sent", bad.isError && /may have been sent/.test(bad.content[0].text), bad.content[0].text);
// No copy is filed after a send that never answered, so Sent can only tell where the service files sent mail itself.
check("and points at Sent only where Sent could show it", YAHOO ? /your Sent folder/.test(bad.content[0].text) : /No copy was saved in Sent/.test(bad.content[0].text) && !/your Sent folder/.test(bad.content[0].text), bad.content[0].text);

if (YAHOO) await (await import("./e2e-yahoo.mjs")).default({ call, parsed, check, control, box });

// 6. A token for this resource with a bad value is refused
r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
check("bad token refused", r.status === 401);

// 6b. The passphrase lock. Last of the sign-ins, since it shuts the page for the rest of the day.
{
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // Tries are counted by the clock hour and the UTC day, so don't start just before one ends.
  const left = HOUR - (Date.now() % HOUR);
  if (left < 30_000) await new Promise((r) => setTimeout(r, left + 1000));
  // The one wrong try at the start counts towards today, unless midnight has passed since.
  const earlier = Math.floor(firstWrongTry / DAY) === Math.floor(Date.now() / DAY) ? 1 : 0;

  /** A sign-in page of its own, and tries on it from the address given. */
  const signIn = async () => {
    const page = await fetch(authUrl(client.client_id, REDIRECT), { redirect: "manual" });
    const jar = (page.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
    const fresh = /name="handle" value="([^"]+)"/.exec(await page.text())?.[1];
    return (pass, ip) =>
      fetch(`${BASE}/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar, origin: BASE, "cf-connecting-ip": ip },
        body: new URLSearchParams({ handle: fresh, passphrase: pass, decision: "approve" }),
      });
  };
  const tryWith = await signIn();
  /** How many were compared (401) and how many refused unread (429). */
  const tally = (answers) => ({ compared: answers.filter((a) => a.status === 401).length, refused: answers.filter((a) => a.status === 429).length });

  // One after another, with right ones between: those give their try back, or the count would be up sooner.
  const seen = [(await tryWith("wrong passphrase", "192.0.2.1")).status];
  for (let i = 0; i < 2; i++) seen.push((await (await signIn())(PASSPHRASE, "192.0.2.1")).status);
  while (seen.length < 9 && seen.at(-1) !== 429) seen.push((await tryWith("wrong passphrase", "192.0.2.1")).status);
  check("five wrong passphrases in an hour are judged and no more, and right ones don't count", seen.join() === "401,200,200,401,401,401,401,429", seen.join());
  const locked = await tryWith(PASSPHRASE, "192.0.2.1");
  check("once locked, the right passphrase is refused as well", locked.status === 429 && /Too many tries/.test(await locked.text()), String(locked.status));

  // All at once, as a program would.
  const burst = tally(await Promise.all(Array.from({ length: 40 }, () => tryWith("wrong passphrase", "192.0.2.2"))));
  check("of forty wrong passphrases at once, five are judged and no more", burst.compared === 5 && burst.refused === 35, JSON.stringify(burst));
  const spread = tally(await Promise.all(Array.from({ length: 40 }, (_, i) => tryWith("wrong passphrase", `198.51.100.${i}`))));
  check("from forty addresses at once, no more than twenty in the day", spread.compared === 10 - earlier && spread.refused === 30 + earlier, JSON.stringify(spread));
  check("and then the page is shut to every address", (await tryWith(PASSPHRASE, "203.0.113.1")).status === 429);
}

// 7. What reached the mail server
const log = fs.readFileSync(process.env.FAKE_IMAP_LOG || "/tmp/fake-imap.log", "utf8");
const lines = log.trim().split("\n");
check("nothing is ever deleted for good", !lines.some((l) => /^(EXPUNGE|DELETE|RENAME)\b/i.test(l)));
// The client can only send the UID forms, so read those too: mail leaves a folder only as the second half of a move by copy.
const removals = lines.flatMap((l, at) => {
  const m = /^UID (?:EXPUNGE (\S+)|STORE (\S+) \+FLAGS\S* \(\\Deleted\))/i.exec(l);
  return m ? [{ set: m[1] ?? m[2], at }] : [];
});
check("mail is removed from a folder only after that same set was copied elsewhere", removals.length > 0 && removals.every(({ set, at }) => lines.slice(0, at).some((l) => l.startsWith(`UID COPY ${set} `))), JSON.stringify(removals));
check("and only in the one step where the server cannot move", lines.filter((l) => /^UID EXPUNGE\b/i.test(l)).length === 1);
check("every body fetch uses PEEK", lines.filter((l) => /FETCH/i.test(l)).every((l) => !/BODY\[/i.test(l)));
check("password never logged by the fake (sanity)", !log.includes("test-app-password"));

console.log(`${lines.length} IMAP commands seen. Sample:\n${lines.slice(0, 12).join("\n")}\n`);
