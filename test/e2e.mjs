// End-to-end test against `wrangler dev` + test/fake-imap.mjs.
// Walks the whole OAuth flow (DCR + PKCE + consent with passphrase) and calls every tool.
import crypto from "node:crypto";
import fs from "node:fs";
import assert from "node:assert/strict";

const BASE = process.env.BASE || "http://localhost:8787";
const REDIRECT = "http://localhost:9999/callback";
const PASSPHRASE = "correct horse battery staple";
const results = [];
const check = (name, cond, extra = "") => {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
  if (!cond) process.exitCode = 1;
};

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
  u.searchParams.set("scope", "mail:read");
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

const post = (pass, decision = "approve") =>
  fetch(`${BASE}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: BASE },
    body: new URLSearchParams({ handle, passphrase: pass, decision }),
  });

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
const tok = await r.json();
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
res = await rpc("tools/list", {});
const names = res.body?.result?.tools?.map((t) => t.name) ?? [];
check("tools/list has the 5 read-only tools", ["list_mailboxes", "list_recent", "search_messages", "read_message", "read_attachment"].every((n) => names.includes(n)), names.join(","));
check("every tool is marked read-only", (res.body?.result?.tools ?? []).every((t) => t.annotations?.readOnlyHint === true));

res = await rpc("tools/call", { name: "list_mailboxes", arguments: {} });
const boxes = toolJson(res);
check("list_mailboxes skips \\Noselect and decodes UTF-7", boxes.length === 3 && boxes.some((b) => b.name === "Résumé") && boxes.some((b) => b.special_use === "Trash"), JSON.stringify(boxes));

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
const trash = { mailbox: "Deleted Messages" };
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

// 6. A token for this resource with a bad value is refused
r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
check("bad token refused", r.status === 401);

// 7. Fake server log: read-only proof
const log = fs.readFileSync(process.env.FAKE_IMAP_LOG || "/tmp/fake-imap.log", "utf8");
const lines = log.trim().split("\n");
check("no SELECT/STORE/COPY/MOVE/EXPUNGE/APPEND/DELETE sent", !lines.some((l) => /^(SELECT|STORE|UID STORE|COPY|UID COPY|MOVE|UID MOVE|EXPUNGE|UID EXPUNGE|APPEND|DELETE|RENAME|CREATE)\b/i.test(l)));
check("every body fetch uses PEEK", lines.filter((l) => /FETCH/i.test(l)).every((l) => !/BODY\[/i.test(l)));
check("password never logged by the fake (sanity)", !log.includes("test-app-password"));

console.log(results.join("\n"));
console.log(`\n${lines.length} IMAP commands seen. Sample:\n${lines.slice(0, 12).join("\n")}`);
