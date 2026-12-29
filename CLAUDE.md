# iCloud Mail and Yahoo Mail connectors: how to work here

What they are and how each part works: `README.md`. What follows are the rules.

1. **A merge to `main` goes live on both.** Cloudflare deploys the iCloud Worker and the Yahoo Worker within minutes, a change to notes
   included. Merge only once the pull request's own run is green on its last commit, then read both builds back.
2. **The checks** are `npm run check`, `npm run test:unit`, `npm run test:e2e` and `npm run test:e2e:yahoo`. They use a fake mail server: never
   point one at a real mailbox.
3. **No real mail, address, password or passphrase is ever committed**, or written in a commit message or a pull request.
4. **The connector never deletes mail for good**, never marks it read by reading it, and never sends without the send box ticked. No change
   loosens these.
5. **What differs between the two mail services stands in `src/provider.ts`.**
6. **The Workers' names never change**: Claude's connectors point at their addresses. Keep the `SignInTries` class, its binding and its
   `migrations` entry too, or the next deploy is refused.
7. When a change needs him to disconnect and connect again in Claude, say so in the pull request and in the reply.
8. British English, no em or en dash.
