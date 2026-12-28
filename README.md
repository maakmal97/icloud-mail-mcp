# iCloud Mail and Yahoo Mail connectors

Two private connectors from one code base, each its own Cloudflare Worker with its own sign-in page, passphrase and secrets: `a29sr9v0t1g5` (`wrangler.jsonc`) and `x2rh6mt0861s` (`wrangler.yahoo.jsonc`). `src/provider.ts` holds everything that differs. What follows is true of both; [Yahoo Mail](#yahoo-mail) says what Yahoo adds.

A small remote MCP server on Cloudflare Workers that lets Claude work with your mail: read and search it, follow conversations, tidy it, write drafts and, only if you allow it, send. It never deletes anything for good.

You choose what it may do on the sign-in page. Reading is always on; the other two are tick boxes, and a tool you did not allow does not exist for Claude.

## Tools

| Tool | What it does |
|---|---|
| **Reading (always)** | |
| `list_conversations` | Recent conversations across Inbox, Sent, Archive and Trash, with who has to write next (`waiting_on`: you or them) and any draft waiting. The first call for a morning brief, a regular check or follow-ups |
| `read_thread` | A whole conversation, oldest first, from every folder but Junk, without the quoted repeats |
| `search_messages` | Gmail-style search (`from:amy is:unread newer_than:7d`) or plain filters; every folder but Trash, Junk and Drafts unless told otherwise, and it says how many more matches are in Trash or Junk; `offset` pages through every match |
| `list_recent` | Newest messages in one folder (default Inbox) |
| `list_mailboxes` | Folders, with message and unread counts |
| `read_message` | Headers, the whole body as text (`offset` reads on), booking details embedded for mail apps, and the text of attached documents |
| `read_attachment` | Text of PDF, Word, Excel, PowerPoint, calendar, HTML, text and forwarded mail; pictures as pictures; any original file up to 10 MB |
| **Organise mail and write drafts (ticked by default)** | |
| `update_messages` | Mark read or unread, flag or unflag |
| `move_messages` | Archive, Junk, back to Inbox, or one of your folders |
| `trash_messages` | Move to Trash |
| `create_mailbox` | Make a folder |
| `save_draft` | A new message, reply or forward in Drafts, with files; also replaces an earlier draft |
| **Send email as you (not ticked by default)** | |
| `send_message` | Send a new message, reply or forward |
| `send_draft` | Send a draft as it stands |

`search_messages` understands `from:`, `to:`, `cc:`, `bcc:`, `subject:`, `is:`, `has:attachment`, `after:`, `before:`, `newer_than:`, `older_than:`, `larger:`, `smaller:`, `in:`, `"exact phrases"`, `-not`, `OR` and brackets. It refuses what the mail service has no match for, rather than ignoring it.

## What it can't do to your mail

- Without the organise or send box, folders are opened with IMAP `EXAMINE`, which the server keeps read-only, and the client refuses every command that changes anything.
- Reading never marks a message as read (`BODY.PEEK`).
- Nothing is deleted for good. "Delete" is a move to Trash. The client refuses `EXPUNGE` and `DELETE`, and refuses to remove a message from a folder unless the server has just confirmed copying that same message elsewhere.
- Sending names every recipient in the request, so the approval Claude shows you says who it goes to. A draft is only sent if its recipients and subject, and any sender but your usual address, still match what was approved.
- The password goes to the mail server only after the connection is encrypted.
- If the connection drops just as a message is handed over, the answer says it may have been sent, so it is not sent again unasked. On iCloud no copy is in Sent after that, whichever way it went, so the answer says to ask the recipient; Yahoo may have filed one itself.

Mail is written by other people, and a message can try to give Claude orders. The tools tell Claude to treat mail as information only, but that is advice, not a lock. For the two sending tools, "Always ask" in Claude's connector settings is the safe choice.

## How access is protected

- `/mcp` needs an OAuth access token (`mail:read`, plus `mail:organize` and `mail:send` if you ticked them). Claude gets one through the standard MCP sign-in flow.
- The sign-in page asks for a connector passphrase that only you know (`ACCESS_PASSWORD`). Five wrong tries per IP per hour, or 20 per day in total, lock it until later. A try is counted before the passphrase is looked at, by one Durable Object that takes them one at a time, so sending many at once gains nothing. If a try can't be counted, it is refused.
- Anyone who finds the page can use up the 20 and shut it until midnight UTC. That stops new sign-ins only: connections you already have keep working.
- Access can only be sent to `claude.ai` or `claude.com` (`ALLOWED_REDIRECT_HOSTS`), so a look-alike app can't collect a token even with a valid sign-in link.
- Tokens last 1 hour and refresh for as long as the connector is used; 30 days idle ends the grant.
- Your iCloud address and app-specific password live only as Worker secrets. They are not in the code, the config or any log.

## Yahoo Mail

Every tool above, and five for clearing out an old, full mailbox:

| Tool | What it does |
|---|---|
| `list_senders` | Who fills a folder: messages, unread, newsletters, size, dates, sample subjects and how to unsubscribe, by address or by domain |
| `plan_clean_up` | Works out exactly which messages would go, by search, by sender or both, and changes nothing. Says how many, from whom, and which subjects look like receipts, bookings, accounts or contracts |
| `run_clean_up` | Moves the messages of that plan to Trash, Archive or a folder, thousands at a time |
| `undo_clean_up` | Puts them back |
| `unsubscribe` | Leaves a mailing list through its one-click address (RFC 8058) |

- **What a clean-up holds back** unless you ask otherwise: starred mail, mail you replied to, and mail from anyone you have ever written to.
- **Only what was planned moves.** Yahoo's search is a first cut: each message is checked again against what was asked, by its own headers. The run moves those very messages (same id, same size), and leaves any you have starred or answered since. The number of messages is part of the approval.
- **Yahoo empties Trash after 7 days and spam after 30**, and that can't be changed ([Yahoo help](https://help.yahoo.com/kb/trash-spam-folders-regularly-emptied-sln3518.html)). Within 7 days a clean-up can be undone.
- **Older mail.** Yahoo's usual server shows apps only the newest 10,000 messages of a folder. `older_mail` goes through Yahoo's second server (`export.imap.mail.yahoo.com`), which is slower and at times doesn't answer. Results say when mail is out of reach.
- **Unsubscribing** uses a link only if Yahoo confirms that the sender signed the message, and only on a public https site; never for spam.
- A plan is kept for 8 days in the Worker's storage as message ids and sizes, never senders, subjects or text.
- Yahoo ignores "not" in searches and shortens long results without saying so, so the connector does those parts itself.
- Yahoo takes the draft mark off a draft moved to Trash. The connector begins the Message-ID of the drafts it writes there with `connector-draft-`, so that one thrown away is not taken for a reply you sent. That is removed when the connector sends the draft; the Yahoo app may leave it in.

| Name | Kind | Value |
|---|---|---|
| `YAHOO_EMAIL` | secret | the full address |
| `YAHOO_APP_PASSWORD` | secret | an app password: Yahoo's Account Security page > External connections > Create app password. The normal password does not work here |
| `ACCESS_PASSWORD` | secret | a long passphrase you make up; you type it once when connecting |

Its address is `https://x2rh6mt0861s.qyts8mh72kyg.workers.dev/mcp`.

It is deployed apart from the iCloud Worker. From the dashboard, follow [the steps below](#deploy-from-the-cloudflare-dashboard-no-computer-needed) with project name `x2rh6mt0861s` (it must match `wrangler.yahoo.jsonc`) and deploy command `npx wrangler deploy --config wrangler.yahoo.jsonc`, then add the three secrets above to that Worker. With Wrangler it is `npm run deploy:yahoo`, and each `npx wrangler secret put` takes `--config wrangler.yahoo.jsonc`: without it the secret goes to the iCloud Worker. Connect it to Claude by its own address, as a connector of its own.

## Settings of the iCloud connector

| Name | Kind | Value |
|---|---|---|
| `PUBLIC_URL` | var (in `wrangler.jsonc`) | `https://a29sr9v0t1g5.qyts8mh72kyg.workers.dev` |
| `ALLOWED_REDIRECT_HOSTS` | var | `claude.ai,claude.com` |
| `OAUTH_KV` | KV binding | namespace `icloud-mail-mcp-oauth`, already created |
| `ICLOUD_EMAIL` | secret | your iCloud Mail username: the part before `@icloud.com`; if sign-in fails, the full address |
| `ICLOUD_APP_PASSWORD` | secret | an app-specific password from account.apple.com |
| `ACCESS_PASSWORD` | secret | a long passphrase you make up; you type it once when connecting |
| `MAIL_FROM` | optional secret | how your name shows on mail you send, `Your Name <you@icloud.com>`, or an iCloud alias to send from. Without it, mail goes out from the address alone. Add it as a Secret: a plain variable is wiped at the next deploy |

The same app-specific password reads (IMAP) and sends (SMTP), so sending needs no new secret.

## Deploy from the Cloudflare dashboard (no computer needed)

1. Workers & Pages > Create > Import a repository.
2. Connect GitHub if asked, and give Cloudflare access to `icloud-mail-mcp`.
3. Project name `a29sr9v0t1g5` (it must match `wrangler.jsonc`), deploy command `npx wrangler deploy`, then Deploy.
4. Add the three secrets below under Settings > Variables and Secrets.

## Deploy with Wrangler (from your own computer)

```sh
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put ICLOUD_EMAIL
npx wrangler secret put ICLOUD_APP_PASSWORD
npx wrangler secret put ACCESS_PASSWORD
```

Or, after the Worker exists, set the three secrets in the dashboard: Workers & Pages > a29sr9v0t1g5 > Settings > Variables and Secrets > Add, type Secret.

## Connect it to Claude

Settings > Plugins > Add custom connector, URL `https://a29sr9v0t1g5.qyts8mh72kyg.workers.dev/mcp`, OAuth fields left blank. Name it "iCloud Mail": Claude shows the name given here, and the only way to change it later is to remove the connector and add it again. Claude opens the sign-in page: tick what it may do, enter the connector passphrase and press Allow.

## Change what it may do

What you ticked stays with the connection. To change it, or after updating from the read-only version (1.x), which stays read-only until you do this: open Claude's connector settings, disconnect iCloud Mail, connect it again, tick the boxes you want, enter the passphrase and press Allow. This works from a phone.

In the same settings you can set each tool to run by itself, ask first, or stay blocked.

## Undoing a deploy

Cloudflare can't roll a Worker back to a version from before its `migrations` last changed, so nothing before 2.1.2 can be brought back with Rollback. To undo a later change, revert it in the code and deploy, and keep the `SignInTries` class, its binding and the `migrations` entry: a deploy without the class is refused while its object exists. Rolling back among versions from 2.1.2 on works as usual.

## Name and icon

The server sends its name and icon to every app that asks. The icon is drawn by Ambient, from one recipe for every app; `tools/icons.mjs` writes it into `src/icon.ts`. Claude's connector list has been reported to ignore that and show the icon of the web address's domain instead, which for `workers.dev` is Cloudflare's. An address on a domain of your own would be the way around it.

## Sending from another address

`save_draft` and `send_message` take `from`: an iCloud alias, or a Hide My Email address you have already made (Settings > your name > iCloud > Hide My Email). The connector can't make one, as Apple offers no way to. Your name is left off, and the mail server is given that address as the sender too, not your usual one. If the server refuses the address, nothing is sent.

Apple documents Hide My Email only for its own apps, so whether its server takes such an address from here, and what it shows the recipient, has to be seen once: send one to another address of yours and read its full headers before relying on it. The text, files and anything quoted go out as they are.

## Limits

- Files on one message: 14 MB in all (iCloud takes 20 MB a message once encoded).
- iCloud and Yahoo have folders and flags, not Gmail's labels, categories, snooze or undo send.
- `waiting_on` goes by who wrote last and leaves out newsletters, automatic senders and mail that says not to reply. It is a guess.

## Tests

```sh
npm run check       # TypeScript: the Worker, then the unit test with Node's types
npm run test:unit   # parsers, search text, conversations, building mail, the write and password guards
npm run test:e2e         # full OAuth flow and every tool, as iCloud
npm run test:e2e:yahoo   # the same as Yahoo, with the clean-up tools on a folder of 12,000 messages
```

Each starts everything it needs: the Worker in `wrangler dev`, and a fake mail server with a throwaway certificate. The fake Yahoo copies the oddities above. Neither touches a real mailbox, and both can run at once.

GitHub runs all four on every pull request and every push to main (`.github/workflows/ci.yml`), with no secret. It deploys nothing and can't hold a deploy back: Cloudflare deploys main within a minute of a merge, so merge a pull request only once its run is green.

`IMAP_TLS=off` in the `.dev.vars.*test` files exists only for that fake server, and the Worker holds it to that: `IMAP_TLS=off` or `SMTP_TLS=off` for any host but `127.0.0.1`, `localhost` or `::1` is refused before a connection is made. Production always uses TLS on port 993 and STARTTLS on port 587.
