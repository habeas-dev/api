# habeas-dev/api

Ratings & comments for [Habeas](https://github.com/habeas-dev/habeas) community sources — a thin
**Cloudflare Worker + D1** service. It is the *only* social/mutable piece of the registry; the
source catalog itself is static ([habeas-dev/sources](https://github.com/habeas-dev/sources)). The
extension degrades gracefully when this service is offline (it just hides ratings/comments).

Stores **no personal data and no extracted documents** — only opinions keyed by a public source id,
plus a daily-salted hash of the caller IP (never the raw IP) for rate limiting.

## API (served at `https://api.habeas.dev`)

| Method & path | Body | Returns |
|---|---|---|
| `GET  /sources/{id}/ratings`  | — | `{ avg, count }` |
| `POST /sources/{id}/ratings`  | `{ stars: 1..5 }` | `{ avg, count }` (one rating per client; re-vote updates) |
| `GET  /sources/{id}/comments` | — | `[ { author, text, at } ]` (visible only, newest first) |
| `POST /sources/{id}/comments` | `{ text, author? }` | the created comment |

Anonymous, with a per-client rate limit (30 writes/hour) and a `status` moderation flag on
comments (`visible` / `hidden` / `pending`). CORS is open (`*`) so the extension can call it.

## Team notifications (optional)

When a contributor submits a **new recording** (`POST /handoff`) or **replies** in a thread
(`POST /handoff/{id}/messages`), the Worker pushes a **Telegram** message to the team so nobody has
to poll the queue. It's best-effort (a failed send never fails the request) and off unless
configured. To enable: create a bot with [@BotFather](https://t.me/BotFather), get your chat id, and
set two Worker secrets — `deploy.sh` picks them up from files:

```
echo -n '<bot-token>' > ~/.habeas-telegram-bot-token
echo -n '<chat-id>'   > ~/.habeas-telegram-chat-id
./deploy.sh                # sets TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID and deploys
```

Absent those secrets, notifications are simply off. (Email via a provider is a drop-in second channel
in `notifyTeam` if ever wanted.)

## Layout

```
worker.mjs            Cloudflare entry (D1 store + IP-hash fingerprint)
src/handler.mjs       pure request handler (routing, validation, rate limit) — unit-tested
src/store-d1.mjs      D1 (SQLite) store
src/store-memory.mjs  in-memory store (tests / local)
schema.sql            D1 tables
test/handler.test.mjs node:test suite (in-memory store)
scripts/backup-d1.mjs weekly encrypted backup (see Backups)
deploy/backup/        systemd user units for it
wrangler.toml         Worker + D1 binding + api.habeas.dev route
```

## Develop & test

```
npm test              # node --test, no cloud needed
npm run dev           # wrangler dev (local Worker + local D1)
```

## Deploy (one-time setup)

```
npm i
npx wrangler login
npx wrangler d1 create habeas-api          # paste the printed database_id into wrangler.toml
npm run db:init:remote                       # create tables in production D1
npm run deploy                               # publish the Worker
```

Then point **api.habeas.dev** at the Worker: either keep the `[[routes]]` block (needs habeas.dev
as a Cloudflare zone) or add a **Custom Domain** `api.habeas.dev` to the Worker in the dashboard.
The extension reads `https://api.habeas.dev` (`extension/src/registry/client.js`).

### CI auto-deploy (optional)

CI runs the tests on every push/PR. To auto-deploy on merge to `main`, add repo secrets
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (Settings → Secrets). Without them the deploy
step is skipped, not failed.

## Backups

D1's own Time Travel reaches back 7 days on the free plan and lives in the same account. On top of it,
`scripts/backup-d1.mjs` makes a weekly encrypted copy elsewhere: export, restore in memory and count,
encrypt with [age](https://age-encryption.org), store with rclone, delete copies older than 12 weeks, ping
the monitor. A failure at any step deletes nothing and sends no ping. The plaintext never touches the disk.

Needs Node 22.13 or later, `age` and `rclone`. Two things to know:

- Cloudflare documents exporting as needing **D1 → Edit**; there is no documented read-only option. Treat the token accordingly.
- D1 answers no queries while an export runs, so the API stalls briefly.

Setup, on the machine that runs it:

1. `age-keygen` on a trusted machine. The **private** key goes to a password manager and nowhere else:
   without it no backup can be opened. Only the public key (`age1…`) goes on the backup machine.
2. `~/.config/habeas-api-backup/` (mode 700) with `cf-token` (mode 600, the Cloudflare token) and `env`:
   ```
   BACKUP_AGE_RECIPIENT=age1...
   BACKUP_DEST=dropbox:Backups/habeas-api
   BACKUP_PING_URL=https://...
   ```
3. Link and start the timer (`loginctl enable-linger` if nobody stays logged in):
   ```
   ln -sf "$PWD"/deploy/backup/habeas-api-backup.{service,timer} ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user start habeas-api-backup.service      # a first run, by hand
   systemctl --user enable --now habeas-api-backup.timer
   ```

Restore into a NEW database, check it, and only then point the Worker at it:

```
age -d -i key.txt habeas-api-YYYY-MM-DD.sql.age > dump.sql
npx wrangler d1 create habeas-api-restored
npx wrangler d1 execute habeas-api-restored --remote --file=dump.sql
```
