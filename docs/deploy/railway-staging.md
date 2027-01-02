# Railway staging: step by step

This sets up the **staging** environment: Postgres with PostGIS, Redis, and two services built from this repository (`api` and `worker`). Production is the same later, with its own values, once Shahin says so.

Values marked 🔑 are secrets. Paste them only into Railway (or Cloudflare / Firebase), never into chat, issues or commits.

## 0. Before you start

You need:

- the Railway account, connected to GitHub with access to `shahin68/tripinly-backend`;
- a terminal with `openssl` (macOS and Linux have it) to generate three secrets;
- for photos: a Cloudflare account (step 3);
- optional: the openrouteservice key, the RevenueCat secret key, the Firebase service account JSON.

## 1. Project and databases

1. Railway → **New Project** → **Empty project**. Name it `tripinly`. Railway creates the `production` environment; add another with the environment switcher at the top → **New environment** → `staging`, and work in `staging` from here on.
2. **+ Create** → **Template** → search **PostGIS** → deploy it. (Railway's plain Postgres has no PostGIS; our first migration needs it.) Rename the service to `postgres`.
3. **+ Create** → **Database** → **Redis**. Rename it to `redis`.

## 2. Secrets you generate yourself

Run each once and keep the output only until it's pasted into Railway:

```sh
openssl rand -base64 48   # JWT_ACCESS_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY  (never change it later: it decrypts stored Apple tokens)
openssl rand -hex 32      # DEV_AUTH_SECRET (staging only)
```

## 3. Photo storage (Cloudflare R2)

1. Cloudflare dashboard → **R2 Object Storage** → enable R2 (the free tier covers staging; it asks for a card).
2. **Create bucket** → name `tripinly-staging`, location automatic. Leave public access **off**.
3. R2 → **Manage API tokens** → **Create API token** → permission **Object Read & Write**, limited to the bucket `tripinly-staging`. Create it and keep the page open: it shows the **Access Key ID** 🔑 and **Secret Access Key** 🔑 once.
4. Note your **Account ID** (R2 overview page, right side).

## 4. Shared variables (used by both services)

Project → **Settings** → **Shared Variables** → environment `staging` → add:

| Variable                  | Value              |
| ------------------------- | ------------------ |
| `NODE_ENV`                | `production`       |
| `DEPLOY_ENV`              | `staging`          |
| `LOG_LEVEL`               | `info`             |
| `JWT_ACCESS_SECRET` 🔑    | from step 2        |
| `ENCRYPTION_KEY` 🔑       | from step 2        |
| `R2_ACCOUNT_ID`           | from step 3        |
| `R2_ACCESS_KEY_ID` 🔑     | from step 3        |
| `R2_SECRET_ACCESS_KEY` 🔑 | from step 3        |
| `R2_BUCKET`               | `tripinly-staging` |

## 5. The `api` service

1. **+ Create** → **GitHub Repo** → `shahin68/tripinly-backend`. Rename the service to `api`.
2. Service → **Settings**:
   - **Source → Branch:** `develop` (staging follows develop).
   - **Build:** Dockerfile (Railway picks up the `Dockerfile` at the repository root).
   - **Deploy → Custom Start Command:** `node dist/main.js`.
   - **Deploy → Pre-deploy Command:** `npx prisma migrate deploy`. Migrations run before every deploy; without it the database stays empty.
   - **Deploy → Healthcheck Path:** `/v1/health/ready`, timeout `120` seconds.
   - **Deploy → Restart Policy:** On Failure, 5 retries.
   - Railway's config files (Config as Code) are closed to new services, so these settings are entered by hand.
   - **Networking → Generate Domain.** That's the staging API address until there's a real domain.
3. Service → **Variables**:
   - **Add all shared variables** (button at the top of the variables list).
   - `DATABASE_URL` → **Add Reference** → `postgres` → `DATABASE_URL`.
   - `REDIS_URL` → **Add Reference** → `redis` → `REDIS_URL`.
   - `DEV_AUTH_ENABLED` = `true` and `DEV_AUTH_SECRET` 🔑 = from step 2 (test sign-in while Google and Apple aren't set up; refused on production).
   - `DEV_ACCOUNTS_PRO` = `true` (dev sign-in accounts get every Pro feature, e.g. routes, until the paywall exists; needs `DEV_AUTH_ENABLED`; refused on production). The smoke test's route step needs it.
   - `ORS_API_KEY` 🔑 = your openrouteservice key (optional; without it routes are straight lines). Set `ORS_BASE_URL=https://api.heigit.org/openrouteservice`; keys from the openrouteservice dashboard work there. Our own openrouteservice (two more services, `OWN_ORS_*`): `docs/deploy/own-ors.md`; until it runs set `OWN_ORS_ENABLED=false` and the other four `OWN_ORS_*` of its section 3.
4. **Deploy.** The first deploy runs all migrations.

## 6. The `worker` service

1. **+ Create** → **GitHub Repo** → the same repository. Rename it to `worker`.
2. **Settings:** branch `develop`; **Custom Start Command:** `node dist/main.worker.js` (without it the service runs the image's default command, which is the api); **Restart Policy:** On Failure, 5 retries; **Resource limits:** memory at least 4 GB (the OSM import's osmium step needs it; 1 GB gets it killed). No pre-deploy command, no healthcheck, no domain.
3. **Variables:**
   - all shared variables, plus `DATABASE_URL` and `REDIS_URL` references as for `api`;
   - `OSM_IMPORT_ENABLED` = `true` (loads Austria and Hungary places on first start, then monthly; the first import takes a while and downloads a few hundred MB);
   - `PLACE_IMAGES_SYNC_ENABLED` = `true` (copies Wikimedia Commons images of places into storage, daily; needs the R2 variables);
   - `REVENUECAT_API_KEY` 🔑 = your RevenueCat secret key (optional; account deletion deletes the RevenueCat customer with it);
   - `FIREBASE_SERVICE_ACCOUNT_JSON` 🔑 = the whole service account JSON (optional; without it no pushes).
4. **Deploy.**

Email (`RESEND_API_KEY`, `EMAIL_FROM`) waits for the domain; until then emails are skipped with a warning.

## 7. Legal documents (once)

Onboarding needs published Terms and Privacy documents. Staging uses placeholders until the real ones exist:

```sh
npm i -g @railway/cli && railway login
railway link            # pick tripinly → staging → api
railway ssh -- npm run db:seed
```

**Production** gets the real pages instead (2026-12-26), one row per document and language, `url` = the page on pindover.com
(`https://pindover.com/terms/` for English, `https://pindover.com/<language>/terms/` for the others). In `railway ssh --service api`:

```sh
npx prisma db execute --stdin <<'SQL'
INSERT INTO "legal_documents" ("id","documentType","version","locale","url","publishedAt","requiresReconsent") VALUES
(gen_random_uuid(),'terms','1.0','en','https://pindover.com/terms/',now(),true),
(gen_random_uuid(),'privacy','1.0','en','https://pindover.com/privacy/',now(),true)
ON CONFLICT ("documentType","version","locale") DO NOTHING;
SQL
```

The other 23 languages (added 2026-12-26) copy the English rows' date with `requiresReconsent` false, so nobody is asked again:

```sh
npx prisma db execute --stdin <<'SQL'
INSERT INTO "legal_documents" ("id","documentType","version","locale","url","publishedAt","requiresReconsent")
SELECT gen_random_uuid(), d."documentType", d."version", l.code,
       'https://pindover.com/' || l.code || '/' || d."documentType"::text || '/', d."publishedAt", false
FROM "legal_documents" d
CROSS JOIN unnest(ARRAY['bg','cs','da','de','el','es','et','fi','fr','ga','hr','hu','it','lt','lv','mt','nl','pl','pt','ro','sk','sl','sv']) AS l(code)
WHERE d."locale" = 'en' AND d."version" = '1.0' AND d."documentType" IN ('terms','privacy')
ON CONFLICT ("documentType","version","locale") DO NOTHING;
SQL
```

Check with `GET /v1/legal/documents?locale=fr`.

No `marketing` row in production. `GET /v1/legal/documents` shows what the apps get.

`railway ssh` needs an SSH key: if it says none was found, run `ssh-keygen -t ed25519`, accept the defaults, run the command again and let it register the key. If the seed reports that `legal_documents` does not exist, the migrations haven't run: run `railway ssh -- npx prisma migrate deploy` first and check the api's pre-deploy command.

## 8. Smoke test

From a checkout of this repository (`npm ci` once):

```sh
DEV_AUTH_SECRET=<the staging value> node scripts/smoke-test.mjs https://<api domain>
```

On Windows `cmd`, set the secret on its own line first (no quotes, no trailing space): `set DEV_AUTH_SECRET=<value>`, then `node scripts/smoke-test.mjs https://<api domain>`. In PowerShell: `$env:DEV_AUTH_SECRET="<value>"`.

If dev sign-in answers 404, `DEV_AUTH_ENABLED=true` is missing on the api or the secret doesn't match. If photos time out, check that the worker runs `node dist/main.worker.js` (its logs must not show `Mapped {/v1/...} route` lines).

It checks health, test sign-in, onboarding, a trip and marker with a live event, a photo upload processed by the worker, a route, and deletes its test account at the end. Every line should show ✓.

## 9. Test accounts for the apps

```sh
DEV_AUTH_SECRET=<the staging value> node scripts/seed-test-accounts.mjs https://<api domain>
```

(On Windows, set the secret first as in step 8.) It signs in two developer accounts, `tester` and `tester2`, finishes their onboarding, deletes the trips they own and creates the same three again: **Vienna weekend** (public, 2 days, 5 stops), **Budapest with a friend** (private, `tester2` is an editor) and **Empty trip**. In a debug build of the app, use the developer sign-in with subject `tester` or `tester2`. Run it again whenever you want the known starting data back.

## Checklist of every value

| Where                    | Variable                                                                                                                                            | Status                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared                   | `NODE_ENV`, `DEPLOY_ENV`, `LOG_LEVEL`, `R2_BUCKET`                                                                                                  | plain values                                                                                                                                                                                                            |
| Shared                   | `JWT_ACCESS_SECRET`, `ENCRYPTION_KEY`                                                                                                               | generated (step 2)                                                                                                                                                                                                      |
| Shared                   | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                                                                                         | Cloudflare (step 3)                                                                                                                                                                                                     |
| api + worker             | `DATABASE_URL`, `REDIS_URL`                                                                                                                         | Railway references                                                                                                                                                                                                      |
| api                      | `DEV_AUTH_ENABLED`, `DEV_AUTH_SECRET`, `DEV_ACCOUNTS_PRO`                                                                                           | staging only                                                                                                                                                                                                            |
| api                      | `ORS_API_KEY`                                                                                                                                       | you hold it                                                                                                                                                                                                             |
| api + worker             | `REVENUECAT_API_KEY`                                                                                                                                | you hold it (api: the purchase webhook reads purchases with it; worker: account deletion)                                                                                                                               |
| api                      | `REVENUECAT_WEBHOOK_AUTH`                                                                                                                           | a long random value; the same value goes in RevenueCat's webhook Authorization header (a `Bearer ` prefix on either side is fine)                                                                                       |
| worker                   | `FIREBASE_SERVICE_ACCOUNT_JSON`                                                                                                                     | from Firebase, when ready                                                                                                                                                                                               |
| worker                   | `OSM_IMPORT_ENABLED`                                                                                                                                | `true`                                                                                                                                                                                                                  |
| worker                   | `PLACE_IMAGES_SYNC_ENABLED`                                                                                                                         | `true` (copies Commons images of places; the first run takes hours at one request a second)                                                                                                                             |
| later                    | `RESEND_API_KEY`, `EMAIL_FROM`, `GOOGLE_CLIENT_IDS`, `APPLE_*`, `APP_LINK_BASE_URL`                                                                 | need the domain, developer accounts or the webhook                                                                                                                                                                      |
| api                      | `TRANSIT_ENABLED`, `TRANSIT_REGIONS` (+ `TRANSIT_BASE_URL`, `TRANSIT_TIMEOUT_MS`, `TRANSIT_CACHE_SECONDS`, `TRANSIT_DAILY_QUOTA`, optional)         | public transport routes: set up the two transit services first, `docs/deploy/transit.md`                                                                                                                                |
| api                      | `OSM_PINS_ENABLED` (default `true`, `true` / `false`)                                                                                               | `false`: the apps show no OpenStreetMap places, only users' own spots (map, search, along the way, Around, Nearby); routes stay. Read by the apps at start                                                              |
| api                      | `LOGO_ANIMATIONS_ENABLED` (default `true`, `true` / `false`)                                                                                        | `false`: the apps' living logo stays still (no reactions, no blinks). The apps keep the last value they got; restart the api after a change.                                                                            |
| api                      | `GOOGLE_MAP_IDS_ENABLED` (default `true`, `true` / `false`)                                                                                         | `false`: the apps draw the map in their own style without a Google Map ID, which is free; with one, Google bills every map opened past 10,000 a month. The apps read it at their start; restart the api after a change. |
| transit, transit-builder | `R2_*`, `TRANSIT_REGIONS`, `RAILWAY_API_TOKEN`, `TRANSIT_SERVICE_ID`, on transit-builder `TRANSIT_STALE_DAYS`, on transit the five `TRANSIT_WARM_*` | see `docs/deploy/transit.md`                                                                                                                                                                                            |
| api                      | the `APP_*` tuning values below                                                                                                                     | optional: the default applies while unset                                                                                                                                                                               |

### App tuning values (api)

Each one is optional and has a default. A value outside its range stops the api from booting, so check the range before changing one. The ones the apps read are sent by `GET /v1/app-config` and apply after the api restarts and the app relaunches.

| Variable                            | Default | Range         | What it changes                                                                                                                                                                                  |
| ----------------------------------- | ------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `APP_PLACES_REFRESH_SECONDS`        | 300     | ≥ 10          | How old a map square's places get before the app reloads them                                                                                                                                    |
| `APP_PHOTO_MAX_EDGE_PX`             | 2560    | 1024–4096     | Longest photo edge the app uploads                                                                                                                                                               |
| `APP_PHOTO_JPEG_QUALITY`            | 85      | 50–100        | JPEG quality of uploaded photos                                                                                                                                                                  |
| `APP_PHOTO_PARALLEL_UPLOADS`        | 2       | 1–4           | Photos uploaded at once                                                                                                                                                                          |
| `APP_PIN_LARGE_MIN_PROMINENCE`      | 95      | 0–100         | Prominence from which a place pin is largest                                                                                                                                                     |
| `APP_PIN_MEDIUM_MIN_PROMINENCE`     | 60      | 0–100         | Prominence from which a place pin is middle-sized                                                                                                                                                |
| `APP_MAP_MAX_PINS`                  | 150     | 20–1000       | Most place pins on the map at once                                                                                                                                                               |
| `APP_MAP_NEW_SPOT_SHARE`            | 33      | 0–100         | Per cent of the map pins new spots may take below zoom 14, the most flamed first; closer in every new spot shows                                                                                 |
| `APP_MAP_FILTER_MIN_PINS`           | 20      | 1–1000        | With a category picked, zoom 10–13: tops up with that category's lower-ranked places, best first, to this many pins (at most `limit`); no category: unchanged                                    |
| `APP_AROUND_MAX_PINS`               | 150     | 10–500        | Most places Around a pin sends at once, spread over the ring                                                                                                                                     |
| `APP_ALONG_THE_WAY_PLACES_PER_LEG`  | 20      | 1–200         | Places along the way each leg (stop to next stop) adds, kept between the min and the max                                                                                                         |
| `APP_ALONG_THE_WAY_MIN_PLACES`      | 40      | 10–1000       | Fewest places along the way a route returns (A→B always gets this)                                                                                                                               |
| `APP_ALONG_THE_WAY_MAX_PLACES`      | 40      | 10–1000       | Most places along the way a route returns, spread over ten stretches; wins over the min                                                                                                          |
| `APP_ALONG_THE_WAY_WALKING_METERS`  | 250     | 100–2000      | How far from a walking route its places may be, in metres, also around the walks of a public transport route                                                                                     |
| `APP_ALONG_THE_WAY_CYCLING_METERS`  | 500     | 100–3000      | The same for a route by bike                                                                                                                                                                     |
| `APP_ALONG_THE_WAY_DRIVING_METERS`  | 1500    | 100–5000      | The same for a route by car                                                                                                                                                                      |
| `APP_SEARCH_BIG_CITY_POPULATION`    | 500000  | 1000–50000000 | City search (new trip, Explore's Where): a city with at least this many people comes before countries, a smaller one after them. Capitals always come first                                      |
| `APP_CITY_VIEW_TOWN_KM`             | 3       | 1–10          | How wide the map opens on a town of 10,000 people while a trip has no stops, in km. A bigger city gets more, a village less (never under half of it)                                             |
| `APP_CITY_VIEW_MAX_KM`              | 20      | 5–60          | The widest the map opens on a city then, in km. Countries and regions always show whole                                                                                                          |
| `APP_PHOTO_PIN_MIN_PROMINENCE`      | 90      | 0–100         | Prominence from which an OSM place's pin shows its photo (spots and places with flames always do)                                                                                                |
| `APP_MAP_MAX_PHOTO_PINS`            | 100     | 0–500         | Most photo pins at once                                                                                                                                                                          |
| `APP_PIN_DOT_BELOW_ZOOM`            | 14      | 0–22          | Below this camera zoom, place pins are small dots                                                                                                                                                |
| `APP_PIN_GROW_ALL_FROM_ZOOM`        | 18      | 0–22          | From this camera zoom on, every place pin is full, even without room                                                                                                                             |
| `APP_TRIP_MAX_MEMBERS`              | 50      | ≥ 2           | Most people in one trip, owner included                                                                                                                                                          |
| `APP_TRIP_MAX_DAYS`                 | 20      | 1–365         | Most days in one trip: its dates at creation, a change of dates, Add day (`LIMIT_REACHED`, `resource: days`)                                                                                     |
| `APP_PRO_TRIP_MAX_MEMBERS`          | 200     | 2–1000        | Pro's hidden safety cap on people in one trip (the owner's Pro decides). Pro sees no limit                                                                                                       |
| `APP_PRO_TRIP_MAX_DAYS`             | 365     | 1–365         | Pro's hidden safety cap on days in one trip (the owner's Pro decides; `GET /me` `tripMaxDays`)                                                                                                   |
| `APP_PLACE_RANK_MIN_HOT_COUNT`      | 5       | 1–100000      | The flame bar: flames from which a place is a hot spot and ranks by them; a custom spot needs it to stay on the map                                                                              |
| `APP_SPOT_TRIAL_DAYS`               | 14      | 1–90          | Days a new spot has on Spotlight to get approved or hot, else it goes out. **Also on the worker**                                                                                                |
| `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` | 7       | 0–90          | A new account's first days: one spot on the map until it is this old, then no wait (0 = no wait)                                                                                                 |
| `APP_SPOT_MAP_CAP`                  | 20      | 0–1000        | Hidden cap: spots one person can put on the map within the cooldown window (0 = off)                                                                                                             |
| `APP_PRO_SPOT_MAP_CAP`              | 100     | 0–10000       | Pro's hidden cap on spots within the cooldown window (0 = off). Pro and trusted people also skip the first-week wait                                                                             |
| `APP_SPOT_MAP_COOLDOWN_HOURS`       | 24      | 1–168         | The rolling window of `APP_SPOT_MAP_CAP`                                                                                                                                                         |
| `APP_SPOT_NEARBY_CHECK_METERS`      | 50      | 10–500        | How far around a new spot the similar-spot check looks                                                                                                                                           |
| `APP_SPOT_NEARBY_CHECK_MAX`         | 15      | 1–50          | Most spots the similar-spot check lists (the maker's own first)                                                                                                                                  |
| `APP_SPOT_DESCRIPTION_MAX_CHARS`    | 200     | 50–1000       | Longest spot description (app-config `spotDescriptionMaxChars`)                                                                                                                                  |
| `APP_SPOT_VOTE_YES_SCORE`           | 5       | 1–1000        | "Is this spot real?": the weighed Yes score that approves a spot (2026-12-13)                                                                                                                    |
| `APP_SPOT_VOTE_NO_SCORE`            | 5       | 1–1000        | The weighed No score that takes a spot not yet approved out of Spotlight                                                                                                                         |
| `APP_VOTE_WEIGHT_PRO`               | 2       | 1–10          | What a Pro member's vote counts                                                                                                                                                                  |
| `APP_VOTE_WEIGHT_TRUSTED`           | 3       | 1–10          | What a vote from someone with the trust star counts (trusted and Pro: the higher of the two)                                                                                                     |
| `APP_MIN_ACCOUNT_DAYS`              | 7       | 0–90          | The one minimum account age: younger accounts' reports don't count toward hiding, they can't vote on spots, and their flames don't count until they are old enough. **Also on the worker**       |
| `APP_MAP_REPORTS_TO_HIDE`           | 5       | 1–100         | Counted reports that hide a spot or photo and give its maker a strike                                                                                                                            |
| `APP_MAP_SEVERE_REPORTS_TO_HIDE`    | 2       | 1–20          | Counted severe reports that hide it and suspend its maker                                                                                                                                        |
| `APP_MAP_STRIKES_TO_SUSPEND`        | 3       | 1–20          | Strikes within the expiry that suspend an account                                                                                                                                                |
| `APP_MAP_STRIKE_EXPIRY_DAYS`        | 365     | 30–3650       | Days a strike counts. **pindover.com says "12 months"** (Terms §9, Privacy Policy reports section): when you change this, change both pages in the `pindover-site` repo too (Shahin, 2026-12-25) |
| `APP_APPEAL_MAX_CHARS`              | 300     | 50–1000       | Longest appeal message (app-config `appealMaxChars`)                                                                                                                                             |
| `APP_REPORT_NOTE_MAX_CHARS`         | 1000    | 50–1000       | Longest note on a report (app-config `reportNoteMaxChars`)                                                                                                                                       |
| `APP_TRIP_MAX_STOPS_PER_DAY`        | 50      | 1–50          | Most stops in one day of a trip, for everyone, Pro too (max 50 = openrouteservice's route points; route and Best route read it)                                                                  |
| `APP_TRIPS_PER_USER`                | 10      | 1–10000       | Most trips one free person owns; Pro has no limit. After Pro ends all trips count                                                                                                                |
| `APP_TRIP_MAX_INVITES`              | 20      | 1–500         | Most open invite links in one free trip; a Pro owner's trip has no limit                                                                                                                         |
| `APP_INVITE_TTL_DAYS`               | 7       | 1–90          | Days an invite link works                                                                                                                                                                        |
| `APP_PHOTOS_PER_LOCATION`           | 5       | 1–1000        | Photos one free person adds at one stop, place or spot (per person)                                                                                                                              |
| `APP_PRO_PHOTOS_PER_LOCATION`       | 10      | 1–1000        | Same for a Pro person                                                                                                                                                                            |
| `APP_PHOTOS_PER_ACCOUNT`            | 200     | 1–100000      | Photos one free person has in all (not the profile photo)                                                                                                                                        |
| `APP_PRO_PHOTOS_PER_ACCOUNT`        | 2000    | 1–100000      | Same for a Pro person                                                                                                                                                                            |
| `APP_EXPLORE_NEARBY_RADIUS_KM`      | 50      | 1–500         | Radius of Explore's Near me, trips and spots                                                                                                                                                     |
| `APP_EXPLORE_MIN_PER_KIND`          | 10      | 0–15          | Explore under All: at least this many trips and spots on each page while there are (2026-12-03), in a search too (2026-12-27)                                                                    |

On the **worker**: the trust star (Two worlds phase 4, 2026-12-13): `APP_TRUST_MIN_ACCOUNT_DAYS` (default 30, 0–365: account age to earn the star, Pro or not; `APP_TRUST_PRO_MIN_ACCOUNT_DAYS` is gone, delete it), `APP_TRUST_MIN_APPROVED_SPOTS` (default 1, 0–100: approved spots that count as others confirming their work) and `APP_TRUST_MIN_PHOTO_LIKES` (default 10, 0–10000: or this many likes on their shown photos). The star is earned once and kept; a strike pauses it until the strike is older than `APP_MAP_STRIKE_EXPIRY_DAYS`, a suspension until the account is let back in. The check runs daily at 09:00 UTC and for one person after a spot approval, a photo like or a strike, and pushes each change. It also reads `APP_MAP_STRIKE_EXPIRY_DAYS`, and `APP_MIN_ACCOUNT_DAYS` (the nightly recount counts flames once accounts are old enough): give them the same values as the api. `DEV_ACCOUNTS_PRO` stays on the api only: on the worker it stops it from starting. Also on the worker: `APP_SPOT_TRIAL_DAYS` (same value as the api; its 15-minute spot check ends the days) and `APP_SPOT_PUSH_COOLDOWN_DAYS` (default 14, 1–90: a spot push goes out at most once per spot and kind in that many days; a repeat only updates its notification row). `APP_PLACE_PHOTO_PIN_MIN_LIKES` is gone (2026-11-29): delete it from the api service.

A PR that adds, renames or removes a variable adds its row here in the same change.

### OSM import (worker)

The worker loads OpenStreetMap places (cafés, restaurants, sights, museums, parks and the rest of the imported kinds, with their addresses) into our `places` table, region by region, from Geofabrik extracts. These variables go on the **worker** only (the api never imports). Every one is read when the worker starts, so a change applies at the next restart; Railway restarts the worker when a variable is saved.

| Variable                    | Default                                             | Accepted values                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OSM_IMPORT_ENABLED`        | `false`                                             | `true` / `false`                                                          | The main switch. `true`: the worker schedules the monthly import of every region and, on start, queues the first load of any region never imported. `false`: no imports run on their own, and the worker removes the schedules it made before. The places already imported stay.                                                                                                                 |
| `OSM_IMPORT_CRON`           | `0 3 2 * *` (03:00 UTC on the 2nd of every month)   | a cron expression in UTC (minute hour day-of-month month day-of-week)     | When the scheduled import runs. Each region runs once at that time, one after another. Examples: `0 3 * * 0` every Sunday 03:00 UTC, `0 2 1 */3 *` every three months. Geofabrik updates its extracts daily, so more often than weekly brings little. Ignored while `OSM_IMPORT_ENABLED` is not `true`.                                                                                          |
| `OSM_IMPORT_REGIONS`        | `europe/austria,europe/hungary`                     | comma-separated Geofabrik paths (lowercase, e.g. `europe/germany/bayern`) | Which regions are imported. Adding one: its first load is queued on the next start. Removing one: it is no longer refreshed or scheduled; its places stay as they are.                                                                                                                                                                                                                           |
| `OSM_IMPORT_TMP_DIR`        | the system temp folder                              | a folder path on the worker                                               | Where the extract is downloaded and processed. It needs a few GB per region while an import runs; files are deleted afterwards. With a Railway volume (production: 20 GB at `/data`), point it at an existing folder (the mount path itself) and add `RAILWAY_RUN_UID=0` on the worker, or the import fails with ENOENT / EACCES (the image runs as `node`, volumes are root-owned; 2026-12-26). |
| `GEOFABRIK_BASE_URL`        | `https://download.geofabrik.de`                     | an http(s) URL                                                            | Where extracts are downloaded from. Change only for a mirror.                                                                                                                                                                                                                                                                                                                                    |
| `OSM_EXTRACT_FALLBACK_URL`  | `https://download.openstreetmap.fr/extracts`        | an http(s) URL, or empty for none                                         | Where extracts come from when Geofabrik fails (the UK also as `europe/united_kingdom`) (refuses, times out, errors): a mirror with Geofabrik's paths (OpenStreetMap France). Tried once per run after Geofabrik; the log says `… failed (<reason>), trying <mirror>`. Empty turns it off. Also on `transit-builder`.                                                                             |
| `QRANK_URL`                 | `https://qrank.toolforge.org/download/qrank.csv.gz` | an http(s) URL                                                            | The QRank list (Wikidata items ranked by Wikipedia views, CC0) every import reads to rank places by how well known they are. Change only for a mirror.                                                                                                                                                                                                                                           |
| `APP_FAME_SAME_SPOT_METERS` | `200`                                               | 0–5000 (metres)                                                           | Places sharing one Wikipedia topic (five pieces of the Berlin Wall): only one gets the fame, the closest to the topic's point, or of those at most this much farther, the one with names in the most languages. A change applies on the worker's restart.                                                                                                                                        |

**How an import behaves:** one import runs at a time (a database lock stops a second one, also one started by hand). A failed scheduled import is retried up to three more times, 10, 20 and 40 minutes later. A rerun with nothing changed in OpenStreetMap rewrites nothing. Places that disappeared from OpenStreetMap are hidden (`isActive = false`), never deleted, so stops on them keep working. The worker needs at least 4 GB of memory for it (see the worker setup above).

**Running an import now:** open a shell in the worker with the Railway CLI (`railway login`, `railway link` to pick the project and environment, then `railway ssh --service worker`; the dashboard's right-click on the worker → Copy SSH Command gives the same command) and run `npm run osm:import -- europe/austria` for one region, or `npm run osm:import` for every region in `OSM_IMPORT_REGIONS`. This runs whatever `OSM_IMPORT_ENABLED` and `OSM_IMPORT_CRON` say, and prints a summary line per region when it ends. The schedule is unchanged by it.

**Without the CLI:** set `OSM_IMPORT_CRON` to a time a few minutes ahead in UTC (for example `30 20 17 11 *` for 20:30 UTC on 17 November); the worker restarts and runs every region at that time. Put it back to `0 3 2 * *` afterwards, or it runs again on that day next year.

**Typical uses:** turn imports off for a while with `OSM_IMPORT_ENABLED=false`; move the monthly run with `OSM_IMPORT_CRON`; refresh right away (for example to fill in addresses) with the command above.

### Showing more Commons photos on map pins

A place pin shows a photo only when all of these hold:

1. **The place has an image.** Either a photo of ours that may represent it, or a Wikimedia Commons image copied by the worker. Commons images exist only for places whose OSM data links one (Wikidata main image, `wikimedia_commons` or `image` tag) with a free licence. `PLACE_IMAGES_SYNC_ENABLED=true` must be set on the worker; the first sync takes hours, later ones run daily. Places without such a link never get a Commons image, whatever the settings.
2. **The place is ours or well known:** a Pindover place (a custom spot on the map, or a place with any flame; no flames needed for a spot, Shahin 2026-11-30), or prominence at least `APP_PHOTO_PIN_MIN_PROMINENCE`.
3. **It's among the best ranked pins in view:** at most `APP_MAP_MAX_PHOTO_PINS` photo pins at once, out of at most `APP_MAP_MAX_PINS` pins.
4. **The map is zoomed in** to at least `APP_PIN_DOT_BELOW_ZOOM`; below it every pin is a dot.

So, on the api, from biggest effect to smallest:

| To show more photos            | Change                                                                        | Example                                                    |
| ------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Less famous places too         | Lower `APP_PHOTO_PIN_MIN_PROMINENCE`                                          | 90 → 60 (the medium pin size); 0 shows every place's image |
| More photo pins in a busy view | Raise `APP_MAP_MAX_PHOTO_PINS` (and `APP_MAP_MAX_PINS` if it's the lower one) | 100 → 200                                                  |
| Photos when zoomed further out | Lower `APP_PIN_DOT_BELOW_ZOOM`                                                | 14 → 13                                                    |

More photo pins mean more image downloads and more markers drawn: raise them a step at a time and check the map stays smooth on an older phone. Changes apply after the api restarts (Railway restarts it when a variable is saved) and the app relaunches.

## 10. Runbook: OSM import, place photos and brand logos

How to switch things on and off, run them, and see what they're doing. Written after the first brand import (Shahin, 2026-11-20).

### Switches

| What                                                               | Variable                    | Service | Default                            | Values                                                                   |
| ------------------------------------------------------------------ | --------------------------- | ------- | ---------------------------------- | ------------------------------------------------------------------------ |
| OSM import at all (scheduled and first loads)                      | `OSM_IMPORT_ENABLED`        | worker  | `false`                            | `true` / `false`                                                         |
| When the scheduled import runs                                     | `OSM_IMPORT_CRON`           | worker  | `0 3 2 * *` (03:00 UTC on the 2nd) | cron in **UTC**                                                          |
| Which regions                                                      | `OSM_IMPORT_REGIONS`        | worker  | `europe/austria,europe/hungary`    | comma-separated Geofabrik paths                                          |
| Place photos and brand logos copied from Wikimedia                 | `PLACE_IMAGES_SYNC_ENABLED` | worker  | `false`                            | `true` / `false` (needs the R2 variables)                                |
| Brands at all: logos, the brand picker, "Brand store" on new spots | `BRAND_LOGOS_ENABLED`       | api     | `false`                            | `true` / `false`                                                         |
| Which brands show their logo                                       | `BRAND_LOGOS_SHOWN`         | api     | empty (no logos)                   | comma-separated names or Wikidata ids, any case, e.g. `Zara,H&M,Q147662` |

Saving a variable restarts that service. A change to the brand switches shows on the map once the in-view cache expires (a few minutes). Names in `BRAND_LOGOS_SHOWN` must match the brand's name as OpenStreetMap spells it (`H&M`, `McDonald's`); a Wikidata id always matches.

**Logos off quickly:** set `BRAND_LOGOS_ENABLED=false` on the api. **One brand off:** take it out of `BRAND_LOGOS_SHOWN`.

### Running an OSM import by hand (Windows `cmd`)

One-time setup:

1. `npm install -g @railway/cli --allow-scripts=@railway/cli` (without `--allow-scripts` npm blocks the step that downloads `railway.exe`), then `railway --version`.
2. `railway login` (opens the browser).
3. `railway ssh` needs an SSH key: `ssh-keygen`, Enter at every prompt.

Each time:

1. `cd %USERPROFILE%` (any folder; nothing from the repo is needed).
2. `railway link`: pick the project, the `staging` environment and the `worker` service.
3. `railway ssh --service worker`: a Linux shell inside the worker, in `/app` (the prompt turns into `root@…:/app#`). **The import commands only work here, not on your PC.** Without `--service worker` it opens whichever service the folder is linked to.
4. `nohup npm run osm:import > /tmp/osm.log 2>&1 &` for every region in `OSM_IMPORT_REGIONS`, or `nohup npm run osm:import -- europe/austria > /tmp/osm.log 2>&1 &` for one. `nohup … &` keeps it running when the SSH connection drops (Railway closes idle ones); run in the plain way, the import stops with the connection.
5. `tail -f /tmp/osm.log` to watch it, and wait for `OSM import of europe/austria succeeded: seen …, inserted …, updated …, deactivated …`. Ctrl+C or a dropped connection only stops the watching; to look again, `railway ssh --service worker` and `tail -f /tmp/osm.log`. `exit` leaves the worker.

The Railway dashboard's right-click on the worker → **Copy SSH Command** gives steps 2 and 3 in one.

### A scheduled import at a set time

Set `OSM_IMPORT_CRON` on the worker to `<minute> <hour UTC> <day> <month> *`; Budapest/Vienna is UTC+1 in winter, UTC+2 in summer. Example: 13:14 Budapest on 20 November (winter) = `14 12 20 11 *`. Afterwards set it back to `0 3 2 * *`, or it runs again on that day next year. A failed scheduled import retries three times, 10, 20 and 40 minutes later, and **every retry downloads the whole extract again** (Austria is ~780 MB): don't chain test runs, or Geofabrik starts refusing us (see below). A manual run is usually simpler.

### Where to see logs

Railway → the service (`worker` or `api`) → **Deployments** → the active deployment → **View logs** (Deploy Logs). The search box filters lines, e.g. `OSM import`, `Brand logos`, `Place images`. `railway logs` (after `railway link`) shows the same in the terminal.

Lines and what they mean:

- `OSM import of <region>: downloading` / `… MB to download` / `filtering with osmium` / `… places staged, saving` / `… succeeded: seen …`: an import's steps.
- `OSM import of <region>: no checksum is published for it, importing unchecked`: fine (the mirror never publishes one under the `-latest` name); osmium still rejects a broken file.
- `OSM import of <region>: https://download.geofabrik.de/… failed (<reason>), trying https://download.openstreetmap.fr/…`: Geofabrik failed, the mirror is used for this run (`OSM_EXTRACT_FALLBACK_URL`).
- `Brand logos: N brands, M logos`: one logo run finished (up to 200 brands; written every run, also with 0).
- `Place images: N places, … ready, … rejected, … removed`: one place-photo run finished.
- `Wikimedia asked to slow down (HTTP 429); waiting N s`: normal, Wikimedia is busy; the worker waits as long as asked and tries again (3 tries). The worker sends no `maxlag` (it only reads), so Wikidata's lag no longer stops it.
- `Place images job sync failed: <reason>, will retry`: a run failed (Wikimedia refusing, a timeout); it's tried again 10, 20 and 40 minutes later. `Brand logos failed: <reason>`: the logos failed but the photos went on; the logos are tried again 10 minutes later.

### When logos and place photos come

The worker's image job runs on every worker start and daily at 04:30 UTC (photos rechecked weekly on Sunday 05:00 UTC). Each run does brand logos first (up to 200 brands, the brands with most places first), then place photos, at one Wikimedia request a second, and queues the next run while work is left. After an import that adds many places, the first runs take a while. **A brand needs a logo to show a square pin:** brands are created by the OSM import; logos only come with this job, so restart the worker after an import to fetch them at once.

**Why some stores of a brand show the logo and others don't (KFC in Austria vs Hungary, 2026-11-20):** a logo belongs to the brand, not to a country, so once a brand has its logo every place linked to that brand shows it. A place is linked to its brand only during an OSM import, from the OSM `brand` / `brand:wikidata` tags, which we keep since backend#89. Places imported before that (for example Hungary's restaurants) have no brand link yet and keep their category icon until their region is imported again: run `npm run osm:import -- europe/hungary` in the worker shell, or wait for the scheduled import. When the brand already has a logo, those places switch to the logo pin right after the import; a brand that is new to us gets its logo on the next image job run (or restart the worker).

### Checking progress in the database

Connect DBeaver to Postgres (the `postgres` service's TCP proxy; host, port and the `POSTGRES_*` values from its variables). Then:

```sql
-- Brands and their logos: run twice a few minutes apart; "checked" rises while the worker works.
select count(*) as brands, count("logoCheckedAt") as checked, count("logoHash") as with_logo from brands;

-- One brand
select name, "wikidataId", "logoHash" is not null as has_logo, "logoSource", "logoCheckedAt"
from brands where name ilike 'zara%';

-- Shops tied to a brand
select count(*) from places where "brandId" is not null and "isActive";

-- Recent OSM imports
select region, status, "startedAt", "finishedAt", seen, inserted, updated, deactivated, error
from osm_import_runs order by "startedAt" desc limit 10;
```

### A brand without a Wikimedia logo

Many trademark logos on Wikimedia aren't public domain, so the worker skips them. An admin can upload one instead (it always wins and is never replaced): `PUT /v1/admin/brands/{id}/logo` with the image; `DELETE /v1/admin/brands/{id}/logo` removes it. Brands are added with `POST /v1/admin/brands`, and a wrongly tied store is untied with `PUT /v1/admin/places/{id}/brand`. See Swagger (`/v1/docs` on staging).

### Troubleshooting

| You see                                       | Means                                                                                                       | Do                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `checksum of <region> failed with HTTP 404`   | Geofabrik published no `.md5` (old code). Since backend#90 the import goes on without it.                   | Make sure the worker runs develop.                                                                            |
| `fetch failed: redirect count exceeded`       | Geofabrik is turning us away, most likely after many full downloads in a row.                               | Stop retries (`OSM_IMPORT_CRON` back to `0 3 2 * *`), wait a few hours, run once by hand.                     |
| `fetch failed: ECONNREFUSED` from Geofabrik   | Geofabrik refuses Railway's shared outgoing addresses while it answers everyone else (2026-11-30 to 12-01). | Nothing: the run goes on with the mirror (`OSM_EXTRACT_FALLBACK_URL`). Only when both fail does the run fail. |
| `npm error … Could not read package.json`     | The command ran on your PC.                                                                                 | `railway ssh` first.                                                                                          |
| `could not find the CLI binary … railway.exe` | npm blocked the CLI's install script.                                                                       | Reinstall with `--allow-scripts=@railway/cli`.                                                                |
| Brand stores found but round pins             | No logo yet, or the brand isn't in `BRAND_LOGOS_SHOWN`, or logos are off.                                   | Check the SQL above; restart the worker; check the api variables.                                             |
| Nothing at all after `Worker started`         | Before backend#92 a failed image run left no log line. Now a failure logs `Place images job … failed: …`.   | Send that line to the developer.                                                                              |
| No "Brand store" row on a new spot            | Logos are off, no brands imported yet, or the spot's name matches no brand.                                 | Type a brand name, e.g. "Zara".                                                                               |
