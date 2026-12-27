// What only the Yahoo connector does: long searches, older mail, and clearing out.
import fs from "node:fs";

export default async function yahoo({ call, parsed, check, control, box }) {
  const log = () => fs.readFileSync(process.env.FAKE_IMAP_LOG, "utf8").split("\n");
  const tool = async (name, args) => parsed(await call(name, args));
  const ADV = { mailbox: "Adverts" };
  // Shop A sends uids 1, 4, 7 … less those of the friend (every 500th).
  const all = Array.from({ length: 12_000 }, (_, i) => i + 1);
  const shopA = (uid) => uid % 3 === 1 && uid % 500 !== 0;
  const kept = (uid) => uid % 700 === 0 || uid % 900 === 0;

  check("the server is told who is calling, without anything about the owner", log().some((l) => /^ID \("name" "mail-connector"/.test(l)) && !log().some((l) => /^ID .*example\.com/.test(l)));

  // Search
  let q = await tool("search_messages", { ...ADV, query: "from:shop-a.example", limit: 1 });
  check("a search longer than the server gives in one answer is complete", q.total_matches === all.filter((u) => u > 2000 && shopA(u)).length, String(q.total_matches));
  check("and says that older mail is out of reach", /older_mail/.test(q.note ?? ""), q.note);
  q = await tool("search_messages", { ...ADV, query: "from:shop-a.example -subject:receipt after:2025-01-01", limit: 1 });
  const since2025 = (u) => Date.UTC(2015, 0, 1) + (u - 1) * 8 * 3_600_000 >= Date.UTC(2025, 0, 1);
  check("minus works though the server ignores NOT", q.total_matches === all.filter((u) => shopA(u) && u % 400 && since2025(u)).length, String(q.total_matches));
  q = await tool("search_messages", { ...ADV, query: "{subject:lunch (from:shop-b -is:unread)} -body:hats", older_mail: true, limit: 1 });
  check("nested minus too, on the server with older mail", q.total_matches === all.filter((u) => u % 3 && (u % 500 === 0 || (u % 3 === 2 && (u % 700 !== 0 && (u % 900 === 0 || u % 2 === 1))))).length && !q.note, String(q.total_matches));
  const boxes = await tool("list_mailboxes", {});
  check("a folder at the limit is marked", boxes.find((b) => b.name === "Adverts").older_mail_not_shown === true && !boxes.find((b) => b.name === "INBOX").older_mail_not_shown);
  check("and counted whole on request", (await tool("list_mailboxes", { older_mail: true })).find((b) => b.name === "Adverts").total === 12_000);
  check("an old message is read without being asked twice", (await tool("read_message", { ...ADV, uid: 5 })).subject === "Sale number 5");

  // Who fills it
  let started = Date.now();
  let s = await tool("list_senders", { ...ADV, older_mail: true });
  const a = s.senders.find((x) => x.sender === "news@shop-a.example");
  check("senders are counted over the whole folder", s.messages_looked_at === 12_000 && s.senders_found === 4 && a.messages === all.filter(shopA).length && a.newsletters === a.messages && a.unsubscribe.how === "one_click", JSON.stringify([a, Date.now() - started]));
  check("people the owner writes to stand out", s.senders.find((x) => x.sender === "ali@builder.example").you_have_written_to_them === true);
  s = await tool("list_senders", { ...ADV, group_by: "domain", query: "from:shop-b", limit: 5 });
  check("grouping by domain", s.senders.length === 1 && s.senders[0].sender === "shop-b.example");

  // Plan
  const before = log().length;
  bad(await call("plan_clean_up", { ...ADV }), "a plan must say what to clear out");
  bad(await call("plan_clean_up", { mailbox: "trash", query: "from:x" }), "Trash can't be cleaned out");
  let p = await tool("plan_clean_up", { ...ADV, senders: ["shop-a.example", "ali@builder.example"], older_mail: true });
  const goA = all.filter((u) => shopA(u) && !kept(u));
  check("a plan holds exactly the sender's mail, less what is protected", p.messages === goA.length && p.held_back.people.join() === "ali@builder.example" && p.held_back.from_people_you_have_written_to === 24 - all.filter((u) => u % 500 === 0 && kept(u)).length, JSON.stringify({ ...p, senders: undefined, worth_a_look: undefined }));
  check("and points at receipts", p.worth_a_look.messages === goA.filter((u) => u % 400 === 0).length && /receipt/.test(p.worth_a_look.examples[0].subject), JSON.stringify(p.worth_a_look));
  check("a lookalike domain is not the sender", (await tool("plan_clean_up", { ...ADV, senders: ["hop-a.example"] })).plan_id === null);
  check("planning changes nothing", !log().slice(before).some((l) => /^(SELECT|UID STORE|UID MOVE|UID COPY)/.test(l)));

  // A long run of protected mail must not hide the rest.
  const friend = await tool("plan_clean_up", { ...ADV, senders: ["Ali <ali@builder.example>"], also_include: ["starred"] });
  check("asking for starred mail does not give up the friend's", friend.plan_id === null && friend.result === "Nothing to move." && friend.held_back.messages === 20, JSON.stringify(friend.held_back));
  const part = await tool("plan_clean_up", { ...ADV, senders: ["shop-a.example"], older_mail: true, below_uid: 100 });
  check("a plan can go on below a uid", part.messages === goA.filter((u) => u < 100).length);
  check("doubt about words in the text is said", /hats/.test((await tool("plan_clean_up", { ...ADV, query: "from:shop-c -body:hats" })).search_note ?? ""));

  // One old message, on the server that hides it
  let one = await tool("move_messages", { ...ADV, uids: [8, 10_997, 99_999], to: "archive" });
  check("moving old and new mail together", one.moved.length === 2 && one.not_found.join() === "99999", JSON.stringify(one));
  const few = await tool("move_messages", { ...ADV, uids: [11_001, 11_003, 11_004], to: "archive" });
  const seen = [];
  for (const m of few.moved) seen.push((await tool("read_message", { mailbox: "Archive", uid: m.new_uid })).subject);
  check("each message is named with the number it really got", seen.join() === "Sale number 11001,Sale number 11003,Sale number 11004", seen.join());
  await tool("move_messages", { mailbox: "Archive", uids: few.moved.map((m) => m.new_uid), to: "Adverts" });
  one = await tool("move_messages", { mailbox: "Archive", uids: one.moved.map((m) => m.new_uid), to: "Adverts" });
  const back = new Set(one.moved.map((m) => m.new_uid));
  check("and back", back.size === 2);
  bad(await call("plan_clean_up", { ...ADV, senders: ["com"] }), "a bare ending is not a sender");

  // Run
  bad(await call("run_clean_up", { plan_id: p.plan_id, messages: p.messages - 1 }), "a wrong count moves nothing");
  bad(await call("run_clean_up", { plan_id: "0123456789ab", messages: 5 }), "nor does an unknown plan");
  const small = await tool("plan_clean_up", { ...ADV, query: "from:shop-c.example older_than:1y after:2025-06-01 -subject:receipt", except_uids: [11_430] });
  await control("XSTAR Adverts 11433");
  let run = await tool("run_clean_up", { plan_id: small.plan_id, messages: small.messages });
  check("a message starred since the plan stays", run.left_in_place === 1 && run.moved === small.messages - 1 && run.remaining === 0, JSON.stringify([small.messages, run]));
  check("and the owner is told why", /^1 starred or answered/.test(run.left_why ?? ""), run.left_why);
  const left = await tool("search_messages", { ...ADV, query: "from:shop-c.example older_than:1y after:2025-06-01 -subject:receipt is:unread", limit: 200 });
  check("and so does one left out by hand", left.messages.some((m) => m.uid === 11_430), JSON.stringify(left.messages.map((m) => m.uid)));

  started = Date.now();
  run = await tool("run_clean_up", { plan_id: p.plan_id, messages: p.messages });
  while (run.remaining) run = await tool("run_clean_up", { plan_id: p.plan_id, messages: p.messages });
  check("thousands move, though the server takes a few hundred at a time", run.moved === goA.length && run.to === "Trash" && !run.cannot_be_undone_from_here, JSON.stringify([run, Date.now() - started]));
  const gone = await tool("search_messages", { ...ADV, query: "from:shop-a.example", older_mail: true, limit: 1 });
  check("only the protected ones are left", gone.total_matches === all.filter((u) => shopA(u) && kept(u)).length, String(gone.total_matches));
  bad(await call("run_clean_up", { plan_id: p.plan_id, messages: p.messages }), "a plan runs once");
  check("nothing was deleted for good", !log().slice(before).some((l) => /^(EXPUNGE|UID EXPUNGE|UID STORE [\d,]+ \+FLAGS.*Deleted)/.test(l)));

  // Undo
  let u = await tool("undo_clean_up", { plan_id: p.plan_id });
  check("undo puts them all back", u.put_back === goA.length && u.remaining === 0 && u.to === "Adverts", JSON.stringify(u));
  check("the folder is whole again", (await tool("search_messages", { ...ADV, query: "from:shop-a.example", older_mail: true, limit: 1 })).total_matches === all.filter(shopA).length);
  bad(await call("run_clean_up", { plan_id: p.plan_id, messages: p.messages }), "and the plan does not start over by itself");

  // A server that fails now and then
  const some = { ...ADV, query: "from:shop-c.example older_than:1y after:2025-02-01 -subject:receipt" };
  const count = async () => (await tool("search_messages", { ...some, limit: 1 })).total_matches;
  const had = await count();
  p = await tool("plan_clean_up", some);
  const again = { plan_id: p.plan_id, messages: p.messages };
  await control("XBUSY 2 9");
  run = await tool("run_clean_up", again);
  check("a busy server pauses a clean-up", !!run.paused && run.moved > 0 && run.remaining === p.messages - run.moved, JSON.stringify([p.messages, run]));
  await control("XBUSY 1 1");
  const more = await tool("run_clean_up", again);
  check("and it goes on where it stopped, past a single failure", !more.paused && more.moved === p.messages - run.moved && more.remaining === 0 && !more.no_longer_there, JSON.stringify(more));
  await control("XBUSY 1 9");
  u = await tool("undo_clean_up", { plan_id: p.plan_id });
  await control("XBUSY 0 0");
  const rest = await tool("undo_clean_up", { plan_id: p.plan_id, from_step: u.next });
  check("undo too, with nothing lost or counted twice", !!u.paused && u.put_back + rest.put_back === p.messages && !rest.no_longer_there && !rest.remaining && (await count()) === had, JSON.stringify([had, p.messages, u, rest]));

  p = await tool("plan_clean_up", { ...ADV, query: "from:shop-b", to: "archive" });
  await control("XVALIDITY");
  const n = (await box("Archive")).length;
  bad(await call("run_clean_up", { plan_id: p.plan_id, messages: p.messages }), "a rebuilt folder makes the plan void");
  check("and nothing moved", (await box("Archive")).length === n);

  // Unsubscribing: only refusals here; the request itself is a unit test
  let un = await tool("unsubscribe", { ...ADV, uid: 11_999 });
  check("no unsubscribing from mail the service doesn't vouch for", un.unsubscribed === false && /not confirm/.test(un.why) && un.by_email.to === "leave@shop.example" && un.by_email.subject === "out", JSON.stringify(un));
  un = await tool("unsubscribe", { mailbox: "INBOX", uid: 202 });
  check("a list with only a page says so", un.unsubscribed === false && un.by_page === "https://paper.example/u", JSON.stringify(un));

  // Sent mail
  const sent = await box("sent");
  const ids = new Set(sent.map((m) => `${m.subject}\n${m.to}\n${m.snippet}`));
  check("mail that Yahoo files in Sent itself is not filed twice", ids.size === sent.length, JSON.stringify(sent.map((m) => m.subject)));

  function bad(result, name) {
    check(name, result.isError === true, result.content?.[0]?.text?.slice(0, 160));
  }
}
