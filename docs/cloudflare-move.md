# Moving DeviDex to Cloudflare

Goal: run DeviDex on Cloudflare (Worker + D1 + static files), keeping only
logins on Supabase Auth for now.

## Where things are

| Piece | Status |
| --- | --- |
| Shared data (catalogue + reference tables) as static files | Done. Exported at build time into `/data`; the site reads it from there. |
| D1 schema for user data | Done. Applied to `devidex` (production) and `devidex-preview` (branch builds), both in Western Europe. |
| Worker API | Done. Every database function the site used, plus the table reads and writes it made directly. `POST /api/rpc/:name`. |
| Live updates (chat, badges) | Done. A Durable Object per signed-in person, replacing Supabase Realtime. `GET /api/live`. |
| Site switched to `/api` for user data | Done, on this branch. |
| Copy script, Supabase → D1 | Done. `scripts/copy-supabase-to-d1.mjs`. Not run against real data yet. |
| Cutover | Not started. See below. |

Until this branch is merged, the live site still reads and writes all user
data in Supabase. Nothing in D1 is used yet, so there is nothing to roll back.

## What stays on Supabase (for now)

- **Logins** (Supabase Auth). The browser keeps its Supabase session and
  sends the access token to the Worker.
- **Avatars** (the `avatars` Storage bucket). Its rules only check that you
  write inside your own folder, so they don't depend on the tables that moved.
  Moving them to R2 needs a card on the Cloudflare account, even on the free
  tier.
- **The catalogue's editing copy.** The Admin page's data tools still write
  Pokémon, games and reference data to Supabase, and each build exports them
  to static files. Those tools check `is_admin()` against Supabase's own
  `profiles` table, so **don't drop Supabase's `profiles` table** after
  cutover; the other user tables can go.
- **Account deletion, step two.** The Worker deletes your D1 data, then
  Supabase's `delete_own_account` deletes the login.

**Free-plan pausing.** Supabase pauses a free project after about a week with
no activity, which takes logins down with it (it happened in December 2026).
Logins count as activity, so a site people use stays awake, but a quiet week
still risks it. Moving logins off Supabase removes the risk for good.

## How the pieces fit

- **Static files.** `scripts/export-static-data.mjs` runs before every build.
  It reads the shared tables from Supabase with the public key, checks every
  row count, and writes JSON into `public/data` (catalogue, reference tables,
  and learnsets split per Pokémon and per move). `src/lib/staticData.ts` loads
  them.
- **Worker.** `worker/index.ts`. Only `/api/*` runs it (`run_worker_first`);
  every page and data file is served straight from the static assets.
- **Database functions.** `worker/rpc/*.ts`, one file per area. Each takes the
  same arguments as its Postgres original (in `supabase/migrations`) and
  returns the same shape, with the same error messages, so `src/lib/*` only
  changed where it sends the call (`src/lib/api.ts`). Restoring a backup is
  one function for all four backup versions.
- **Logins.** `worker/auth.ts` verifies the Supabase token against Supabase's
  published ES256 keys, so the Worker needs no secret.
- **Permissions.** D1 has no row-level security. Every function filters on the
  verified user id and checks admin rights itself; ids are checked against the
  static catalogue.
- **Profiles.** Created on a user's first API call from their sign-up
  metadata, replacing Supabase's `handle_new_user` trigger.
- **Live updates.** `worker/live.ts`. Each signed-in person has one Durable
  Object; their tabs hold a WebSocket to it (`src/lib/live.ts`), with the token
  passed in the subprotocol list since browsers can't set headers on a
  WebSocket. When a function changes something someone should see, it queues
  an event and the Worker hands it to their object after replying. Sockets
  hibernate, so idle connections cost nothing.

## Cutover

1. Try the preview with two accounts first: sign in, tick a Pokémon, chat,
   post in the forums. (Previews use their own empty D1 database.)
2. Pick a quiet evening. Anything people do on the live site between the copy
   and the merge would be lost, so do these two steps back to back.
3. Run the copy script (below) with `--replace`.
4. Merge the pull request. Cloudflare deploys `main`.
5. Check sign-in, ticking a Pokémon, chat and the forums on the live site.
6. Keep Supabase's user tables untouched for a couple of weeks as a fallback,
   then drop them, except `profiles` (see above). Supabase Auth stays.

**Rolling back** before step 6 means reverting the merge: the site goes back
to Supabase's tables, which still hold everything up to the copy. Anything
done on the new version since would need copying back by hand.

## Running the copy script

On your own computer, from the repo folder:

```sh
SUPABASE_SECRET_KEY=sb_secret_... CLOUDFLARE_API_TOKEN=... node scripts/copy-supabase-to-d1.mjs --dry-run
```

- `SUPABASE_SECRET_KEY`: Supabase dashboard → Project Settings → API Keys → a
  secret key. It bypasses Row Level Security, so never commit it.
- `CLOUDFLARE_API_TOKEN`: Cloudflare dashboard → My Profile → API Tokens →
  Create Token, with D1 Edit permission.

Drop `--dry-run` to copy. It refuses to overwrite a D1 database that already
has users unless you add `--replace`. Never use `--replace` after cutover: it
would roll everyone back to Supabase's copy.

## Testing

- `bun test worker` (or `npm test`): 46 tests against the real D1 schema with
  real signed tokens, including forged, tampered and expired ones, and
  "someone else can't see or change this" checks for every area.
- Locally in Cloudflare's runtime: `npm run dev:api` starts the Worker with a
  local D1 database (real D1 engine, Durable Objects and WebSockets). Logins
  there still check tokens against Supabase.
- Branch builds on Cloudflare run the static export against the real data and
  fail if any table comes back short.

## Things to know

- **Free plan limits.** D1 allows 100,000 row writes a day. Normal use is far
  below that, but never import the learnsets into D1: they're static files for
  exactly this reason.
- **Preview builds use their own D1 database**, `devidex-preview`, with the
  same schema. Previews inherit none of the production bindings, so anything
  added to the top level of `wrangler.jsonc` must be added to `previews` too.
  Apply new migrations to both databases.
- **Migrations.** Add new files to `d1/migrations` and apply them with
  `npx wrangler d1 migrations apply devidex --remote`, and the same for
  `devidex-preview`. `0001` is already applied to both and recorded in
  `d1_migrations`.
