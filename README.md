# iCloud Mail connector (read-only)

A small remote MCP server on Cloudflare Workers that lets Claude list, search and read your iCloud Mail, attachments included. It cannot send, delete, move or mark anything.

## Tools

| Tool | What it does |
|---|---|
| `list_mailboxes` | Folders, with Trash, Junk, Sent and Archive marked |
| `list_recent` | Newest messages in one folder (default Inbox) |
| `search_messages` | Sender, recipient, subject, text, date range, unread; `mailbox: "*"` searches every folder; `offset` pages through every match |
| `read_message` | Headers, the whole body as text (`offset` reads on), booking details embedded for mail apps, and the text of attached documents |
| `read_attachment` | Text of PDF, Word, Excel, PowerPoint, calendar, HTML, text and forwarded mail; pictures as pictures; any original file up to 10 MB |

## How it stays read-only

- Folders are opened with IMAP `EXAMINE`, which the server keeps read-only.
- Bodies are fetched with `BODY.PEEK`, so nothing is marked as read.
- The IMAP client refuses any command outside an allow-list (`CAPABILITY`, `NOOP`, `LOGIN`, `LOGOUT`, `LIST`, `EXAMINE`, `FETCH`, `UID FETCH`, `UID SEARCH`), and any fetch that could set the read flag.

## How access is protected

- `/mcp` needs an OAuth access token (`mail:read`). Claude gets one through the standard MCP sign-in flow.
- The sign-in page asks for a connector passphrase that only you know (`ACCESS_PASSWORD`). Five wrong tries per IP per hour, or 20 per day in total, lock it until later.
- Access can only be sent to `claude.ai` or `claude.com` (`ALLOWED_REDIRECT_HOSTS`), so a look-alike app can't collect a token even with a valid sign-in link.
- Tokens last 1 hour and refresh for as long as the connector is used; 30 days idle ends the grant.
- Your iCloud address and app-specific password live only as Worker secrets. They are not in the code, the config or any log.

## Settings

| Name | Kind | Value |
|---|---|---|
| `PUBLIC_URL` | var (in `wrangler.jsonc`) | `https://icloud-mail-mcp.qyts8mh72kyg.workers.dev` |
| `ALLOWED_REDIRECT_HOSTS` | var | `claude.ai,claude.com` |
| `OAUTH_KV` | KV binding | namespace `icloud-mail-mcp-oauth`, already created |
| `ICLOUD_EMAIL` | secret | your iCloud Mail username: the part before `@icloud.com`; if sign-in fails, the full address |
| `ICLOUD_APP_PASSWORD` | secret | an app-specific password from account.apple.com |
| `ACCESS_PASSWORD` | secret | a long passphrase you make up; you type it once when connecting |

## Deploy from the Cloudflare dashboard (no computer needed)

1. Workers & Pages > Create > Import a repository.
2. Connect GitHub if asked, and give Cloudflare access to `icloud-mail-mcp`.
3. Project name `icloud-mail-mcp` (it must match `wrangler.jsonc`), deploy command `npx wrangler deploy`, then Deploy.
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

Or, after the Worker exists, set the three secrets in the dashboard: Workers & Pages > icloud-mail-mcp > Settings > Variables and Secrets > Add, type Secret.

## Connect it to Claude

Settings > Plugins > Add custom connector, URL `https://icloud-mail-mcp.qyts8mh72kyg.workers.dev/mcp`, OAuth fields left blank. Claude opens the sign-in page: enter the connector passphrase and press Allow.

## Tests

```sh
npm run check                 # TypeScript
npm run test:unit             # parser, folder-name encoding, write guard
cp .dev.vars.test .dev.vars   # local-only settings pointing at the fake server
node test/fake-imap.mjs &     # scripted IMAP server on 127.0.0.1:1143
npx wrangler dev &
npm run test:e2e              # full OAuth flow and every tool
```

`IMAP_TLS=off` in `.dev.vars.test` exists only for the local fake server. Production always uses TLS to `imap.mail.me.com:993`.
