# Pindover cookbook

How to run Pindover day to day: what runs where and how the parts are connected, every variable and switch, the
scheduled jobs, what is live in the apps and what needs an app update, payments, maps, pushes, costs, and what to do
when something breaks. It is written for operating Pindover, not for building it: the knowledge files
(`docs/knowledge/`) explain the rules, this explains the knobs.

Every change that adds a variable, a job, a provider or a cost updates this file in the same PR. The copy in the
project files (`guides/cookbook.md`) is kept the same. Last full pass: 2026-11-24.

**Contents:** 1 How Pindover runs · 2 Where each account lives · 3 How a change reaches people · 4 What is live in the
apps · 5 Every variable · 6 Switches · 7 Scheduled jobs · 8 Maps, places and routes · 9 Payments (Pindover Pro) ·
10 Push, email and live updates · 11 Costs · 12 Everyday tasks · 13 Troubleshooting · 14 The apps · 15 Before
production

---

## 1. How Pindover runs

```
  Android / iOS app ──HTTPS + WebSocket──▶ api ──┬──▶ postgres (PostGIS)      our data, places included
   │  draws the map with Google Maps SDK         ├──▶ redis                   queues, live rooms, caches
   │  buys Pro through RevenueCat SDK            ├──▶ transit (MOTIS)         public transport routes
   │                                             ├──▶ Photon                  address and city search
   │                                             ├──▶ ors (own openrouteservice)  street routes, best order where we have a map
   │                                             ├──▶ openrouteservice (free) the same everywhere else, and when ours can't
   │                                             └──▶ Cloudflare R2           photos (signed links)
   │                                                     ▲
   │                    worker (same code) ──────────────┤  photo processing, pushes, email, deletion,
   │                      │                              │  exports, OSM import, Wikimedia images
   │                      ├──▶ Firebase (FCM) ──▶ pushes to the phones
   │                      ├──▶ Resend ──▶ email
   │                      └──▶ Geofabrik, QRank, Wikimedia (imports)
   │
   └──▶ RevenueCat ──webhook──▶ api (Pro on/off)       transit-builder (daily cron) ──▶ R2 ──▶ redeploys transit
                                                       ors-builder (daily cron) ─────▶ R2 ◀── ors fetches new maps
```

| Railway service   | What it is                                                                                                                     | Built from                               | Always on                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ----------------------------- |
| `api`             | The REST API and the live connection (Socket.IO). The only service with a public address                                       | `Dockerfile`, `node dist/main.js`        | yes                           |
| `worker`          | The same code started as `node dist/main.worker.js`: every background job (list in section 7)                                  | `Dockerfile`, `node dist/main.worker.js` | yes                           |
| `postgres`        | PostgreSQL 16 with PostGIS (Railway's PostGIS template), on a volume                                                           | template                                 | yes                           |
| `redis`           | Job queues (BullMQ), the live rooms shared by api and worker, short caches, rate limits                                        | Railway Redis                            | yes                           |
| `transit`         | MOTIS: answers public transport routes on the private network (`transit.railway.internal:8080`)                                | `docker/transit.Dockerfile`              | yes                           |
| `transit-builder` | Daily cron: new timetables → new MOTIS package in R2 → redeploys `transit`                                                     | `docker/transit.Dockerfile`              | no, runs about a minute a day |
| `ors`             | Our own openrouteservice: walk, bike and car routes on the private network (`ors.railway.internal:8080`), its maps on a volume | `docker/ors.Dockerfile`                  | may sleep (Serverless)        |
| `ors-builder`     | Daily cron: every 3 months a new map of each country → R2; `ors` fetches it                                                    | `docker/ors.Dockerfile`                  | no, usually seconds a day     |

The api and worker talk only through Postgres and Redis: the api puts a job on a queue, the worker does it and tells
the phones through Redis. **If the worker is down,** the app still works, but photos stay "processing", no pushes or
emails go out, and account deletions and exports wait until it is back (nothing is lost; the jobs wait in Redis).

---

## 2. Where each account lives

| What                    | Where                                                    | Holds                                                                                     |
| ----------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Code                    | GitHub `shahin68/tripinly-backend`, `shahin68/tripingly` | `develop` is what staging runs; `master` is for releases. CI (GitHub Actions) on every PR |
| Hosting                 | Railway project `tripinly`, environment `staging`        | the eight services above, their variables and logs                                        |
| Photo storage           | Cloudflare R2, bucket `tripinly-staging`                 | user photos, place images, brand logos, data exports, transit packages, ors maps          |
| Push                    | Firebase project `tripingly-45cb053e`                    | FCM; the service account JSON (worker), the app config values (`local.properties`)        |
| Purchases               | RevenueCat project "Pindover"                            | products `monthly`, `yearly`, `lifetime`, entitlement `pindover_pro`, the webhook         |
| Maps and Google sign-in | Google Cloud Console                                     | Maps SDK keys (Android, iOS), OAuth clients (web, Android, iOS)                           |
| Street routes           | HeiGIT openrouteservice dashboard                        | `ORS_API_KEY`                                                                             |
| Email                   | Resend (not set up yet: needs our domain)                | `RESEND_API_KEY`, the sending domain                                                      |
| Not yet                 | domain, Apple Developer Program, Google Play Console     | see section 15                                                                            |

Staging API: `https://api-staging-4ade.up.railway.app` (Swagger at `/v1/docs`, shown everywhere except production).
Secrets are pasted only into Railway, Cloudflare, Firebase or RevenueCat, never into chat, issues or commits.

---

## 3. How a change reaches people

| Change                                                                               | How it goes out                                                                                                                                             | App update?                                                                 |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Backend code (a merge into `develop`)                                                | Railway redeploys `api` and `worker` by itself; `api` runs the database migrations first (pre-deploy command)                                               | no                                                                          |
| A Railway variable                                                                   | Save it; Railway redeploys that service (press **Deploy** if it shows the change as staged). A bad value stops the boot with the variable's name in the log | no                                                                          |
| A value the apps read from `GET /v1/app-config` (section 5, column "App")            | The api serves it at once; each phone picks it up **the next time the app starts** (or its language changes)                                                | no                                                                          |
| Map places, search, ranking, routes, pushes and their texts, emails, Explore, rules  | Server side: effective with the deploy (map squares within a minute, the in-view cache is 60 s)                                                             | no                                                                          |
| New city for public transport                                                        | `TRANSIT_REGIONS` (section 6); the apps learn the area at their next start                                                                                  | no                                                                          |
| Place kinds, their labels, Explore periods, report reasons                           | Served by `GET /v1/app-config` in the phone's language                                                                                                      | no (a new **icon** needs one: an unknown icon id shows the plain Spot icon) |
| Anything the app draws or says itself: screens, buttons, app texts, icons, map style | A new app build through the stores                                                                                                                          | **yes**                                                                     |
| A new kind of push tap target (deep link) or push channel                            | The app must know it; older apps open the trip or just the app                                                                                              | **yes**                                                                     |
| Maps, Firebase or RevenueCat app keys, the API address                               | Built into the app (`local.properties`, section 14)                                                                                                         | **yes**                                                                     |

**Contract rule:** the backend never removes or renames a field the apps read without a new version, so older app
versions keep working after a server deploy.

---

## 4. What is live in the apps

| How fresh                                                          | What                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live** (over the socket, as it happens)                          | An open trip: stops, days, members, trip details, trip deletion, photos ready/failed/deleted, covers, comments, like and flame counts. My Trips list changes, follows, my notifications and their dots, my Pro status, my own profile changes, my own place photos finishing |
| **Near live**                                                      | Pushes go out at once (the same one again from the same person within `NOTIFICATION_REPEAT_COOLDOWN_SECONDS` is dropped). Map places in view reload after `APP_PLACES_REFRESH_SECONDS` (300 s)                                                                               |
| **Not live** (loaded when a screen opens, pull to refresh, scroll) | Explore, Nearby, profiles and friends lists, search, place details and place pins, likes on place photos and Wikimedia images, trip likes on Explore cards, the paywall's words and Pro perks, the star screen                                                               |
| **Daily or slower**                                                | Wikimedia place images and brand logos (daily 04:30 UTC), public transport timetables (daily 04:17 UTC), OpenStreetMap places (monthly), counters rebuilt nightly (03:40 UTC)                                                                                                |
| **Once per app start**                                             | Everything from `GET /v1/app-config`                                                                                                                                                                                                                                         |

After a lost connection the app reconnects and reloads what it shows, so a missed live event costs nothing.

---

## 5. Every variable

Each one is checked when the service starts: a missing or out-of-range value stops the boot and the log names the
variable (never its value). Empty counts as unset. 🔑 = secret. "App" = also sent to the apps by `GET /v1/app-config`
(they use it from their next start).

**Every variable is set explicitly on both environments** (Shahin, 2026-12-26), even when it equals the default, so
everything is controlled from Railway. A new variable in code is added on staging and production with its value. Only the
staging test switches (`DEV_AUTH_ENABLED`, `DEV_AUTH_SECRET`, `DEV_ACCOUNTS_PRO`) stay off production.

### Production values (set by Shahin, 2026-12-27)

Shared, attached to api and worker (30): `NODE_ENV=production`, `DEPLOY_ENV=production`, `LOG_LEVEL=info`,
`JWT_ACCESS_TTL_SECONDS=900`, `JWT_REFRESH_TTL_DAYS=30`, `CONSENT_PROOF_RETENTION_YEARS=5`, `SUSPENDED_SIGN_IN_HOLD_DAYS=365`,
`APP_DELETED_ACCOUNTS_KEEP_DAYS=30`, `APP_SPOT_TRIAL_DAYS=14`, `APP_PLACE_RANK_MIN_HOT_COUNT=10`, `APP_SPOT_MAP_COOLDOWN_HOURS=24`,
`APP_MIN_ACCOUNT_DAYS=7`, `APP_MAP_STRIKE_EXPIRY_DAYS=365`, `APP_TRUST_MIN_ACCOUNT_DAYS=30`, `APP_TRUST_MIN_APPROVED_SPOTS=2`,
`APP_TRUST_MIN_PHOTO_LIKES=20`, `APP_NOTIFICATION_MILESTONES=5,25,100,500,1000,5000` (only the worker reads it),
`PHOTON_BASE_URL=https://photon.komoot.io`, `APPLE_*` (four, empty until Apple sign-in is set up), `REVENUECAT_API_KEY`
(empty until RevenueCat production), plus the secrets `JWT_ACCESS_SECRET`, `ENCRYPTION_KEY` and the `R2_*` five (bucket
`pindover-production`; R2 also on `pindover-transit` and `pindover-transit-builder`). A variable set on a service wins
over the shared one, so a shared variable has no copy on the service tabs (a `${{shared.X}}` entry is fine).
References (`DATABASE_URL`, `REDIS_URL`, `TRANSIT_REGIONS`) stay on each service: Railway leaves them empty when shared.

api (`pindover` production project):

```
APP_ALONG_THE_WAY_MAX_PLACES=300        APP_PRO_PHOTOS_PER_ACCOUNT=2000
APP_ALONG_THE_WAY_MIN_PLACES=150        APP_PRO_PHOTOS_PER_LOCATION=10
APP_ALONG_THE_WAY_PLACES_PER_LEG=30     APP_PRO_SPOT_MAP_CAP=100
APP_APPEAL_MAX_CHARS=1000               APP_PRO_TRIP_MAX_DAYS=365
APP_AROUND_MAX_PINS=200                 APP_PRO_TRIP_MAX_MEMBERS=1000
APP_EXPLORE_MIN_PER_KIND=10             APP_REPORT_NOTE_MAX_CHARS=1000
APP_EXPLORE_NEARBY_RADIUS_KM=50         APP_SPOT_DESCRIPTION_MAX_CHARS=400
APP_INVITE_TTL_DAYS=7                   APP_SPOT_MAP_CAP=10
APP_LINK_BASE_URL=pindover://app        APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS=7
APP_MAP_FILTER_MIN_PINS=20              APP_SPOT_NEARBY_CHECK_MAX=15
APP_MAP_MAX_PHOTO_PINS=150              APP_SPOT_NEARBY_CHECK_METERS=30
APP_MAP_MAX_PINS=220                    APP_SPOT_VOTE_NO_SCORE=6
APP_MAP_NEW_SPOT_SHARE=33               APP_SPOT_VOTE_YES_SCORE=6
APP_MAP_REPORTS_TO_HIDE=10              APP_TRIP_MAX_DAYS=3
APP_MAP_SEVERE_REPORTS_TO_HIDE=3        APP_TRIP_MAX_INVITES=50
APP_MAP_STRIKES_TO_SUSPEND=3            APP_TRIP_MAX_MEMBERS=100
APP_PHOTO_JPEG_QUALITY=85               APP_TRIP_MAX_STOPS_PER_DAY=50
APP_PHOTO_MAX_EDGE_PX=2560              APP_TRIPS_PER_USER=3
APP_PHOTO_PARALLEL_UPLOADS=2            APP_VOTE_WEIGHT_PRO=2
APP_PHOTO_PIN_MIN_PROMINENCE=80         APP_VOTE_WEIGHT_TRUSTED=3
APP_PHOTOS_PER_ACCOUNT=20               BRAND_LOGOS_ENABLED=true
APP_PHOTOS_PER_LOCATION=1               BRAND_LOGOS_SHOWN=(same 30 brands as staging)
APP_PIN_DOT_BELOW_ZOOM=10               LOGO_ANIMATIONS_ENABLED=true
GOOGLE_MAP_IDS_ENABLED=true
APP_PIN_GROW_ALL_FROM_ZOOM=18           OSM_PINS_ENABLED=true
APP_PIN_LARGE_MIN_PROMINENCE=94         ORS_BASE_URL=https://api.heigit.org/openrouteservice
APP_PIN_MEDIUM_MIN_PROMINENCE=60        ORS_DIRECTIONS_DAILY_QUOTA=2000
APP_PLACES_REFRESH_SECONDS=180          ORS_MATRIX_DAILY_QUOTA=500
PHOTON_BASE_URL=https://photon.komoot.io
TRANSIT_ENABLED=true  TRANSIT_REGIONS=${{pindover-transit-builder.TRANSIT_REGIONS}}
TRANSIT_BASE_URL=http://pindover-transit.railway.internal:8080
TRANSIT_TIMEOUT_MS=6000  TRANSIT_CACHE_SECONDS=600  TRANSIT_DAILY_QUOTA=20000
DATABASE_URL=${{PostGIS.DATABASE_URL}}  REDIS_URL=${{Redis.REDIS_URL}}  ORS_API_KEY=(secret)
Empty until set up: GOOGLE_CLIENT_IDS, REVENUECAT_WEBHOOK_AUTH,
RESTORE_DATABASE_URL (only during a restore)
Added by Shahin 2026-12-28: APP_ALONG_THE_WAY_WALKING_METERS=600,
APP_ALONG_THE_WAY_CYCLING_METERS=500, APP_ALONG_THE_WAY_DRIVING_METERS=1500
Added with the 2026-12-29 release: APP_SEARCH_BIG_CITY_POPULATION=500000
Added with the city centres (2027-01-01): APP_CITY_VIEW_TOWN_KM=3, APP_CITY_VIEW_MAX_KM=20
```

worker (`pindover-worker`): every shared variable as `${{shared.X}}`, plus

```
DATABASE_URL=${{PostGIS.DATABASE_URL}}  REDIS_URL=${{Redis.REDIS_URL}}  RAILWAY_RUN_UID=0
NOTIFICATION_REPEAT_COOLDOWN_SECONDS=5  APP_SPOT_PUSH_COOLDOWN_DAYS=1
OSM_IMPORT_ENABLED=true  OSM_IMPORT_CRON=0 3 2 * *  OSM_IMPORT_TMP_DIR=/data
OSM_IMPORT_REGIONS=europe/austria,europe/belgium,europe/bulgaria,europe/croatia,europe/cyprus,
  europe/czech-republic,europe/denmark,europe/estonia,europe/finland,europe/france,europe/germany,
  europe/greece,europe/hungary,europe/ireland-and-northern-ireland,europe/italy,europe/latvia,
  europe/lithuania,europe/luxembourg,europe/malta,europe/netherlands,europe/poland,europe/portugal,
  europe/azores,europe/romania,europe/slovakia,europe/slovenia,europe/spain,europe/sweden,
  europe/iceland,europe/liechtenstein,europe/norway,europe/faroe-islands,europe/great-britain,
  europe/isle-of-man,europe/guernsey-jersey,europe/switzerland,europe/andorra,europe/monaco,
  europe/albania,europe/bosnia-herzegovina,europe/kosovo,europe/macedonia,europe/montenegro,
  europe/serbia,africa/canary-islands   (one line on Railway, no spaces)
GEOFABRIK_BASE_URL=https://download.geofabrik.de
OSM_EXTRACT_FALLBACK_URL=https://download.openstreetmap.fr/extracts
QRANK_URL=https://qrank.toolforge.org/download/qrank.csv.gz  APP_FAME_SAME_SPOT_METERS=200
PLACE_IMAGES_SYNC_ENABLED=true
EMAIL_FROM=Pindover <no-reply@pindover.com>  RESEND_API_KEY=(secret)  FIREBASE_SERVICE_ACCOUNT_JSON=(secret)
```

`RAILWAY_DEPLOYMENT_ID` is set by Railway itself, never by hand.

pindover-transit-builder: `R2_*` five as `${{shared.X}}`, `GEOFABRIK_BASE_URL` and `OSM_EXTRACT_FALLBACK_URL` as
`${{shared.X}}` (the worker should point there too), `TRANSIT_REGIONS=austria`, `MVO_USERNAME`, `MVO_PASSWORD` (secret),
`RAILWAY_API_TOKEN` (secret, project token "pindover-production"), `TRANSIT_SERVICE_ID=${{pindover-transit.RAILWAY_SERVICE_ID}}`,
`TRANSIT_WORK_DIR=/tmp/transit`, `TRANSIT_STALE_DAYS=7`.

pindover-transit: `R2_*` five as `${{shared.X}}`, `PORT=8080` (matches the api's `TRANSIT_BASE_URL`),
`TRANSIT_WORK_DIR=/tmp/transit`. `TRANSIT_WARM_ENABLED=false` (staging too; Shahin turned it off on 2026-12-31 to save cost, people's routes warm it), `TRANSIT_WARM_CHECK_MINUTES=5`,
`TRANSIT_WARM_KEEP_PERCENT=80`, `TRANSIT_WARM_SLOW_MS=2000`, `TRANSIT_WARM_START_SECONDS=60`. Each transit service has its own disk, so each sets its own work folder.
`NODE_ENV=production` and `TRANSIT_WORK_DIR=/tmp/transit` are also written in the transit image; a Railway value wins.
`RAILWAY_ENVIRONMENT_ID` comes from Railway. PostGIS and Redis keep their template variables: never change `PGDATA` or
the Postgres name, user and password after the volume exists, and keep PostGIS's TCP proxy (the private
`DATABASE_URL` takes its port from it).

**To add with the release of our own openrouteservice** (story log #592; every value, setup included: `docs/deploy/own-ors.md`):
api `OWN_ORS_ENABLED=false` (until staging passed its week), `OWN_ORS_BASE_URL=http://pindover-ors.railway.internal:8080`,
`OWN_ORS_READY_MS=500`, `OWN_ORS_TIMEOUT_MS=4000`, `OWN_ORS_TOP_SPEED_KMH=110`. pindover-ors: `R2_*` five as
`${{shared.X}}`, `PORT=8080`, `OWN_ORS_WORK_DIR=/data`, `OWN_ORS_HEAP_MB=1000`. pindover-ors-builder: `R2_*` five as
`${{shared.X}}`, `OWN_ORS_COUNTRIES=europe/austria`, `OWN_ORS_STRIP_KM=50`, `OWN_ORS_MAP_MAX_AGE_DAYS=90`, `OWN_ORS_RETRY_DAYS=3`,
`OWN_ORS_BUILD_MAX_MINUTES=180`, `OWN_ORS_BUILD_HEAP_MB=3000`, `OWN_ORS_SOURCE_URL=https://download.openstreetmap.fr`.

The ORS quotas are shared with staging (one HeiGIT key). When you change a value on Railway, change it here too.

### Shared (api and worker; Project → Settings → Shared Variables)

| Variable                                                                       | Default             | Values                           | What it does                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                                     | `development`       | `production` on Railway          | Node's mode                                                                                                                                              |
| `DEPLOY_ENV`                                                                   | `local`             | `local`, `staging`, `production` | Which environment this is. `production` refuses dev sign-in and hides Swagger                                                                            |
| `LOG_LEVEL`                                                                    | `info`              | `fatal` … `trace`, `silent`      | How much is logged                                                                                                                                       |
| `DATABASE_URL`, `REDIS_URL`                                                    | (required)          | Railway references               | The database and Redis                                                                                                                                   |
| `JWT_ACCESS_SECRET` 🔑                                                         | (required)          | ≥ 32 characters                  | Signs access tokens. Changing it signs everyone's open sessions out of their current token (the app refreshes)                                           |
| `JWT_ACCESS_TTL_SECONDS`                                                       | 900                 | ≥ 60                             | Access token life                                                                                                                                        |
| `JWT_REFRESH_TTL_DAYS`                                                         | 60                  | ≥ 1                              | How long a phone stays signed in without opening the app                                                                                                 |
| `ENCRYPTION_KEY` 🔑                                                            | (required)          | 32 bytes, base64                 | Encrypts stored Apple tokens. **Never change casually**: stored Apple tokens can't be read after                                                         |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` 🔑, `R2_SECRET_ACCESS_KEY` 🔑, `R2_BUCKET` | unset               | all together or none             | Photo storage. Unset: photo endpoints answer 503, the worker doesn't process or sync images                                                              |
| `R2_ENDPOINT`                                                                  | from the account id | URL                              | Only for a local S3 stand-in                                                                                                                             |
| `CONSENT_PROOF_RETENTION_YEARS`                                                | 5                   | ≥ 1                              | How long the minimal consent proof is kept after an account is deleted                                                                                   |
| `SUSPENDED_SIGN_IN_HOLD_DAYS`                                                  | 365                 | 1–3650                           | Days a Google or Apple sign-in of an account deleted while suspended is refused at sign-up (keyed hash only)                                             |
| `APP_DELETED_ACCOUNTS_KEEP_DAYS`                                               | 30                  | 1–30                             | How long the note of a deleted account (id and time, in R2) is kept, so a restored backup can't bring it back. Keep it above the oldest backup (27 days) |
| `RAILWAY_DEPLOYMENT_ID`                                                        | set by Railway      | never set by hand                | Each deploy's id. The worker uses it to run its once-per-deploy backfills (place areas, thumb crops) once per deploy                                     |

### api only

**Backups**

| Variable               | Default | Values                                       | What it does                                                                                                               |
| ---------------------- | ------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `RESTORE_DATABASE_URL` | unset   | the restored copy's `DATABASE_URL` reference | Set only while a restored copy exists, for the admin restore endpoints (section 12, Backups and restores). Remove it after |

**Sign-in and accounts**

| Variable                                                                   | Default          | Values                                         | What it does                                                                               |
| -------------------------------------------------------------------------- | ---------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GOOGLE_CLIENT_IDS`                                                        | unset            | comma-separated client ids (web, Android, iOS) | Google sign-in; unset answers 503                                                          |
| `APPLE_BUNDLE_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` 🔑 | unset            | all four or none                               | Sign in with Apple (needs the Apple Developer account); unset answers 503                  |
| `APP_LINK_BASE_URL`                                                        | `pindover://app` | URL                                            | Start of invite and share links; becomes `https://<domain>` once we have one               |
| `DEV_AUTH_ENABLED`                                                         | `false`          | `true` / `false`                               | Developer sign-in (`tester`, `tester2`). Refused in production                             |
| `DEV_AUTH_SECRET` 🔑                                                       | unset            | ≥ 32 characters on staging                     | The header developer sign-in needs on staging                                              |
| `DEV_ACCOUNTS_PRO`                                                         | `false`          | `true` / `false`                               | Developer accounts get Pro. **Temporary**, needs `DEV_AUTH_ENABLED`, refused in production |
| `PORT`                                                                     | 3000             | 1–65535                                        | Set by Railway                                                                             |

**Payments, routes, search**

| Variable                     | Default                                   | Values                 | What it does                                                                                                                   |
| ---------------------------- | ----------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `REVENUECAT_API_KEY` 🔑      | unset                                     | `sk_…` (v1)            | The webhook and "sync my purchase" read a customer's purchases with it (also on the **worker**: deletion removes the customer) |
| `REVENUECAT_WEBHOOK_AUTH` 🔑 | unset                                     | long random            | The webhook's password, the same value as in RevenueCat. Unset: every webhook call is refused, Pro never turns on by itself    |
| `ORS_API_KEY` 🔑             | unset                                     | HeiGIT key             | Street routes and best order. Unset: routes are straight lines                                                                 |
| `ORS_BASE_URL`               | `https://api.heigit.org/openrouteservice` | URL                    | Set it to the default on both environments                                                                                     |
| `ORS_DIRECTIONS_DAILY_QUOTA` | 2000                                      | ≥ 1                    | Street routes per UTC day before falling back to straight lines (the free plan's limit)                                        |
| `ORS_MATRIX_DAILY_QUOTA`     | 500                                       | ≥ 1                    | Best-order calculations per UTC day before falling back to straight-line distance                                              |
| `OWN_ORS_ENABLED`            | `false`                                   | true / false           | Our own openrouteservice answers first where we have a map (section 6). Off: only the free one                                 |
| `OWN_ORS_BASE_URL`           | `http://ors.railway.internal:8080`        | URL                    | Where it is. The name must match the service's name                                                                            |
| `OWN_ORS_READY_MS`           | 500                                       | 100–3000               | How long to wait to hear whether it is awake before the free one takes the route                                               |
| `OWN_ORS_TIMEOUT_MS`         | 4000                                      | 1000–10000             | How long a route or best order may take there before the free one takes it                                                     |
| `OWN_ORS_TOP_SPEED_KMH`      | 110                                       | 80–200                 | Cars: ours is used only when no way outside its map could beat it at this speed. Higher is stricter                            |
| `PHOTON_BASE_URL`            | `https://photon.komoot.io`                | URL                    | Address and city search. Public instance now; our own before launch                                                            |
| `TRANSIT_ENABLED`            | `false`                                   | `true` / `false`       | Public transport routes. Off: the tram button is dimmed everywhere                                                             |
| `TRANSIT_REGIONS`            | `vienna`                                  | city ids with a recipe | Cities with public transport. Same value on `transit-builder` (section 6)                                                      |
| `TRANSIT_BASE_URL`           | `http://transit.railway.internal:8080`    | URL                    | Leave unset                                                                                                                    |
| `TRANSIT_TIMEOUT_MS`         | 6000                                      | 1000–30000             | How long one try may take; a failed one is tried once more                                                                     |
| `TRANSIT_CACHE_SECONDS`      | 600                                       | 60–3600                | How long the same transit answer is reused                                                                                     |
| `TRANSIT_DAILY_QUOTA`        | 20000                                     | 100–1,000,000          | Transit calls per UTC day; past it 503 (guards RAM, not a bill)                                                                |

**What the map shows**

| Variable                  | Default | Values                                     | What it does                                                                                                                                                                                                       |
| ------------------------- | ------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OSM_PINS_ENABLED`        | `true`  | `true` / `false`                           | OpenStreetMap places at all (section 6). App: `osmPinsEnabled`                                                                                                                                                     |
| `LOGO_ANIMATIONS_ENABLED` | `true`  | `true` / `false`                           | The living logo (sign-in, tabs' bar) moves; `false` keeps it still. App: `logoAnimationsEnabled`, kept from the last answer                                                                                        |
| `GOOGLE_MAP_IDS_ENABLED`  | `true`  | `true` / `false`                           | Maps open with our Google Map IDs (the style in Google Cloud). Google bills those past 10,000 a month. `false`: the app's own style, always free, without buildings. App: `mapIdsEnabled`, from the next app start |
| `BRAND_LOGOS_ENABLED`     | `false` | `true` / `false`                           | Brand logos on square pins, the brand picker, "Brand store" on new spots                                                                                                                                           |
| `BRAND_LOGOS_SHOWN`       | empty   | names or Wikidata ids, e.g. `Zara,Q178516` | The only brands whose logo shows                                                                                                                                                                                   |

**Tuning numbers (`APP_…`)**

All optional. A value outside its range stops the boot, so check the range first.

| Variable                           | Default | Range         | App | What it changes                                                                                                                                             |
| ---------------------------------- | ------- | ------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_PLACES_REFRESH_SECONDS`       | 300     | ≥ 10          | ✓   | How old a map square's places get before the app reloads them                                                                                               |
| `APP_PHOTO_MAX_EDGE_PX`            | 2560    | 1024–4096     | ✓   | Longest photo edge the app uploads (bigger = more R2 storage)                                                                                               |
| `APP_PHOTO_JPEG_QUALITY`           | 85      | 50–100        | ✓   | JPEG quality of uploads                                                                                                                                     |
| `APP_PHOTO_PARALLEL_UPLOADS`       | 2       | 1–4           | ✓   | Photos uploaded at once                                                                                                                                     |
| `APP_PIN_LARGE_MIN_PROMINENCE`     | 95      | 0–100         | ✓   | Prominence from which a pin is largest                                                                                                                      |
| `APP_PIN_MEDIUM_MIN_PROMINENCE`    | 60      | 0–100         | ✓   | Prominence from which a pin is middle-sized                                                                                                                 |
| `APP_MAP_MAX_PINS`                 | 150     | 20–1000       | ✓   | Most place pins on the map at once                                                                                                                          |
| `APP_MAP_NEW_SPOT_SHARE`           | 33      | 0–100         |     | Per cent of the pins new spots may take below zoom 14 (closer: all show)                                                                                    |
| `APP_MAP_FILTER_MIN_PINS`          | 20      | 1–1000        |     | With a category picked, zoom 10–13: tops up with that category's lower-ranked places to this many pins (no category: unchanged)                             |
| `APP_PHOTO_PIN_MIN_PROMINENCE`     | 90      | 0–100         | ✓   | Prominence from which an OSM place's pin shows its photo                                                                                                    |
| `APP_MAP_MAX_PHOTO_PINS`           | 100     | 0–500         | ✓   | Most photo pins at once (more = more image downloads)                                                                                                       |
| `APP_PIN_DOT_BELOW_ZOOM`           | 14      | 0–22          | ✓   | Below this zoom, place pins are dots                                                                                                                        |
| `APP_PIN_GROW_ALL_FROM_ZOOM`       | 18      | 0–22          | ✓   | From this zoom on, every place pin is full (dots too), ignoring room                                                                                        |
| `APP_AROUND_MAX_PINS`              | 150     | 10–500        |     | Most places Around a pin sends, spread over the ring                                                                                                        |
| `APP_ALONG_THE_WAY_PLACES_PER_LEG` | 20      | 1–200         |     | Places along the way each leg (stop to next stop) adds, kept between the min and the max                                                                    |
| `APP_ALONG_THE_WAY_MIN_PLACES`     | 40      | 10–1000       |     | Fewest places along a route (A→B always gets this)                                                                                                          |
| `APP_ALONG_THE_WAY_MAX_PLACES`     | 40      | 10–1000       |     | Most places along a route, spread over ten stretches; wins over the min                                                                                     |
| `APP_ALONG_THE_WAY_WALKING_METERS` | 250     | 100–2000      |     | How far from a walking route its places may be, in metres, also around the walks of a public transport route                                                |
| `APP_ALONG_THE_WAY_CYCLING_METERS` | 500     | 100–3000      |     | The same for a route by bike                                                                                                                                |
| `APP_ALONG_THE_WAY_DRIVING_METERS` | 1500    | 100–5000      |     | The same for a route by car                                                                                                                                 |
| `APP_SEARCH_BIG_CITY_POPULATION`   | 500000  | 1000–50000000 |     | City search (new trip, Explore's Where): a city with at least this many people comes before countries, a smaller one after them. Capitals always come first |
| `APP_CITY_VIEW_TOWN_KM`            | 3       | 1–10          |     | How wide the map opens on a town of 10,000 people while a trip has no stops, in km. A bigger city gets more, a village less (never under half of it)        |
| `APP_CITY_VIEW_MAX_KM`             | 20      | 5–60          |     | The widest the map opens on a city then, in km. Countries and regions always show whole                                                                     |
| `APP_TRIP_MAX_MEMBERS`             | 50      | ≥ 2           |     | Most people in one trip, owner included                                                                                                                     |
| `APP_TRIP_MAX_DAYS`                | 20      | 1–365         |     | Most days in one trip: its dates at creation, a change of dates, Add day                                                                                    |
| `APP_PRO_TRIP_MAX_MEMBERS`         | 200     | 2–1000        |     | Pro's hidden safety cap on people in one trip. The owner's Pro decides; Pro never sees it                                                                   |
| `APP_PRO_TRIP_MAX_DAYS`            | 365     | 1–365         |     | Pro's hidden safety cap on days in one trip. The owner's Pro decides (`GET /me` `tripMaxDays`)                                                              |
| `APP_PLACE_RANK_MIN_HOT_COUNT`     | 5       | 1–100000      |     | The bar: flames from which a place is a hot spot (section 8a). **Also on the worker**                                                                       |
| `APP_TRIP_MAX_STOPS_PER_DAY`       | 50      | 1–50          |     | Most stops in one day of a trip, for everyone, Pro too. Max 50: openrouteservice routes 50 points; route and Best route read it too                         |
| `APP_TRIPS_PER_USER`               | 10      | 1–10000       |     | Most trips one free person owns; Pro has no limit. After Pro ends all trips count: over it, delete one or get Pro to make a new one                         |
| `APP_TRIP_MAX_INVITES`             | 20      | 1–500         |     | Most open invite links in one free trip; a Pro owner's trip has no limit                                                                                    |
| `APP_INVITE_TTL_DAYS`              | 7       | 1–90          |     | Days an invite link works                                                                                                                                   |
| `APP_PHOTOS_PER_LOCATION`          | 5       | 1–1000        |     | Photos one free person adds at one location: a stop's trip album, a place or a spot. Counted per person; a place has no total cap                           |
| `APP_PRO_PHOTOS_PER_LOCATION`      | 10      | 1–1000        |     | Same for a Pro person                                                                                                                                       |
| `APP_PHOTOS_PER_ACCOUNT`           | 200     | 1–100000      |     | Photos one free person has in all (trip and place photos, not the profile photo). After Pro ends all count                                                  |
| `APP_PRO_PHOTOS_PER_ACCOUNT`       | 2000    | 1–100000      |     | Same for a Pro person                                                                                                                                       |
| `APP_EXPLORE_NEARBY_RADIUS_KM`     | 50      | 1–500         |     | Radius of Explore's Near me, trips and spots                                                                                                                |
| `APP_EXPLORE_MIN_PER_KIND`         | 10      | 0–15          |     | Explore under All: at least this many trips and spots on each page while there are, in a search too                                                         |

"Showing more photos on pins" (which of these to turn, biggest effect first) is in `docs/deploy/railway-staging.md`.

**Custom spots on the map (`APP_SPOT_…`, `APP_MAP_…`, reports and appeals)**

All optional with safe defaults; what each rule does is in section 8a. None is sent to the apps except
`APP_SPOT_DESCRIPTION_MAX_CHARS` (as `spotDescriptionMaxChars`); the apps never see the numbers behind the limits.

| Variable                            | Default | Range              | What it changes                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_SPOT_TRIAL_DAYS`               | 14      | 1–90               | How long a new spot has on Spotlight to get approved or hot. **Also on the worker** (its 15-minute check uses it)                                                                                                                                                                                                                                                   |
| `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` | 7       | 0–90 (0 = no wait) | A new account's first days: one spot on the map until the account is this old, then no wait                                                                                                                                                                                                                                                                         |
| `APP_SPOT_MAP_CAP`                  | 20      | 0–1000 (0 = off)   | Hidden spam limit: most spots one person can put on the map within `APP_SPOT_MAP_COOLDOWN_HOURS`. Never shown                                                                                                                                                                                                                                                       |
| `APP_PRO_SPOT_MAP_CAP`              | 100     | 0–10000 (0 = off)  | Pro's hidden spam limit on spots in the same window. Pro and trusted people also skip the first-week wait                                                                                                                                                                                                                                                           |
| `APP_SPOT_MAP_COOLDOWN_HOURS`       | 24      | 1–168              | The rolling window of that cap. Over it, the spot is saved private and the app says "Take a short break…". **Also on the worker**                                                                                                                                                                                                                                   |
| `APP_SPOT_NEARBY_CHECK_METERS`      | 50      | 10–500             | How far around a new spot we look for spots with a similar name before it goes on the map                                                                                                                                                                                                                                                                           |
| `APP_SPOT_NEARBY_CHECK_MAX`         | 15      | 1–50               | Most spots that check lists, the maker's own first                                                                                                                                                                                                                                                                                                                  |
| `APP_SPOT_DESCRIPTION_MAX_CHARS`    | 200     | 50–1000            | Longest spot description. App: `spotDescriptionMaxChars`                                                                                                                                                                                                                                                                                                            |
| `APP_SPOT_VOTE_YES_SCORE`           | 5       | 1–1000             | "Is this spot real?": the weighed Yes score that approves a spot. Approval sticks until a rename or a new kind                                                                                                                                                                                                                                                      |
| `APP_SPOT_VOTE_NO_SCORE`            | 5       | 1–1000             | The weighed No score that takes a spot not yet approved out of Spotlight for good                                                                                                                                                                                                                                                                                   |
| `APP_VOTE_WEIGHT_PRO`               | 2       | 1–10               | What a Pro member's vote counts (everyone else counts 1)                                                                                                                                                                                                                                                                                                            |
| `APP_VOTE_WEIGHT_TRUSTED`           | 3       | 1–10               | What a vote from someone with the trust star counts. Trusted and Pro: the higher of the two, never added                                                                                                                                                                                                                                                            |
| `APP_MIN_ACCOUNT_DAYS`              | 7       | 0–90 (0 = off)     | The one minimum account age: younger accounts' reports don't count toward hiding (they still reach the admin queue), they aren't asked "Is this spot real?", and their flames don't count (popularity, the hot bar) until they are old enough; the nightly recount adds them then. Replaces `APP_REPORT_MIN_ACCOUNT_DAYS` (delete that one). **Also on the worker** |
| `APP_MAP_REPORTS_TO_HIDE`           | 5       | 1–100              | Counted reports that hide a spot or photo                                                                                                                                                                                                                                                                                                                           |
| `APP_MAP_SEVERE_REPORTS_TO_HIDE`    | 2       | 1–20               | Counted severe reports (harassment, hate, sexual content, child safety) that hide it and suspend its maker                                                                                                                                                                                                                                                          |
| `APP_MAP_STRIKES_TO_SUSPEND`        | 3       | 1–20               | Hidden spots or photos (strikes) that suspend the maker                                                                                                                                                                                                                                                                                                             |
| `APP_MAP_STRIKE_EXPIRY_DAYS`        | 365     | 30–3650            | How long a strike counts. **pindover.com says "12 months"** (Terms §9, Privacy Policy reports section): when you change this, change both pages in the `pindover-site` repo too (Shahin, 2026-12-25)                                                                                                                                                                |
| `APP_APPEAL_MAX_CHARS`              | 300     | 50–1000            | Longest appeal message (spots, photos, suspended accounts)                                                                                                                                                                                                                                                                                                          |
| `APP_REPORT_NOTE_MAX_CHARS`         | 1000    | 50–1000            | Longest note on a report                                                                                                                                                                                                                                                                                                                                            |

### worker only

| Variable                               | Default                                      | Values                                | What it does                                                                                                                                                                                                                                                                                |
| -------------------------------------- | -------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIREBASE_SERVICE_ACCOUNT_JSON` 🔑     | unset                                        | the JSON, raw or base64               | Pushes. Unset: no pushes; the notification center and live updates still work                                                                                                                                                                                                               |
| `RESEND_API_KEY` 🔑, `EMAIL_FROM`      | unset                                        | key + an address on a verified domain | Email (export ready, account deleted). Unset: skipped with a warning                                                                                                                                                                                                                        |
| `REVENUECAT_API_KEY` 🔑                | unset                                        | the same key as on the api            | Account deletion deletes the RevenueCat customer                                                                                                                                                                                                                                            |
| `NOTIFICATION_REPEAT_COOLDOWN_SECONDS` | 5                                            | 0–300                                 | The same notification again from the same person within this time is dropped (0 = off)                                                                                                                                                                                                      |
| `APP_NOTIFICATION_MILESTONES`          | `5,25,100,500,1000,5000`                     | ascending counts, up to 20            | The like and flame counts that push, once each; other likes show only in the notification center                                                                                                                                                                                            |
| `APP_SPOT_PUSH_COOLDOWN_DAYS`          | 14                                           | 1–90                                  | A spot push ("getting hot", "hot spot", "no longer new") goes out at most once per spot and kind in this time; a repeat only updates its row in the center                                                                                                                                  |
| `APP_SPOT_TRIAL_DAYS`                  | 14                                           | 1–90                                  | The same value as on the api: the 15-minute check ends a new spot's days with it                                                                                                                                                                                                            |
| `APP_PLACE_RANK_MIN_HOT_COUNT`         | 5                                            | 1–100000                              | The same value as on the api: the 15-minute check and the flame pushes use the bar                                                                                                                                                                                                          |
| `APP_SPOT_MAP_COOLDOWN_HOURS`          | 24                                           | 1–168                                 | The same value as on the api: the 15-minute check clears old shares from the hidden cap's window                                                                                                                                                                                            |
| `APP_TRUST_MIN_ACCOUNT_DAYS`           | 30                                           | 0–365                                 | The trust star: how old an account must be before it can earn the star, Pro or not (section 8a)                                                                                                                                                                                             |
| `APP_TRUST_MIN_APPROVED_SPOTS`         | 1                                            | 0–100                                 | One way others confirm their work: this many of their spots approved by votes (or the photo likes below)                                                                                                                                                                                    |
| `APP_TRUST_MIN_PHOTO_LIKES`            | 10                                           | 0–10000                               | The other way: this many likes in total on their shown photos                                                                                                                                                                                                                               |
| `APP_MIN_ACCOUNT_DAYS`                 | 7                                            | 0–90                                  | The same value as on the api: the nightly recount counts flames once accounts are this old                                                                                                                                                                                                  |
| `APP_MAP_STRIKE_EXPIRY_DAYS`           | 365                                          | 30–3650                               | The same value as on the api: a strike younger than this pauses the star; it is back when the strike gets older. **pindover.com says "12 months"** (Terms §9, Privacy Policy reports section): when you change this, change both pages in the `pindover-site` repo too (Shahin, 2026-12-25) |
| `OSM_IMPORT_ENABLED`                   | `false`                                      | `true` / `false`                      | OpenStreetMap imports (section 7)                                                                                                                                                                                                                                                           |
| `OSM_IMPORT_CRON`                      | `0 3 2 * *`                                  | cron, UTC                             | When the monthly import runs                                                                                                                                                                                                                                                                |
| `OSM_IMPORT_REGIONS`                   | `europe/austria,europe/hungary`              | Geofabrik paths                       | Which regions are imported                                                                                                                                                                                                                                                                  |
| `OSM_IMPORT_TMP_DIR`                   | system temp                                  | folder                                | Scratch space (a few GB per import). Production: `/data`, a 20 GB volume on the worker; the folder must already exist (the volume root does), and the worker needs `RAILWAY_RUN_UID=0` to write to it (the image runs as `node`, Railway mounts volumes as root; 2026-12-26)                |
| `GEOFABRIK_BASE_URL`, `QRANK_URL`      | Geofabrik, QRank                             | URL                                   | Only for a mirror                                                                                                                                                                                                                                                                           |
| `OSM_EXTRACT_FALLBACK_URL`             | `https://download.openstreetmap.fr/extracts` | URL or empty                          | Used when Geofabrik fails (the UK also under its own name there, `europe/united_kingdom`); empty turns it off                                                                                                                                                                               |
| `APP_FAME_SAME_SPOT_METERS`            | 200                                          | 0–5000                                | Places sharing one Wikipedia topic: the closest to it gets the fame, or of those at most this many metres farther, the one with names in the most languages (2026-12-27)                                                                                                                    |
| `PLACE_IMAGES_SYNC_ENABLED`            | `false`                                      | `true` / `false`                      | Copies Wikimedia images of places and brand logos into R2 (needs R2)                                                                                                                                                                                                                        |

### transit and transit-builder

| Variable                     | Service | Default                | What it does                                                                                                                     |
| ---------------------------- | ------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `R2_*`                       | both    | (required)             | Where packages are stored                                                                                                        |
| `TRANSIT_REGIONS`            | builder | `vienna`               | Which cities are built                                                                                                           |
| `RAILWAY_API_TOKEN` 🔑       | builder | unset                  | A Railway project token; without it, redeploy `transit` by hand after a build                                                    |
| `TRANSIT_SERVICE_ID`         | builder | unset                  | `${{transit.RAILWAY_SERVICE_ID}}`                                                                                                |
| `MVO_USERNAME` 🔑            | builder | unset                  | Login at data.mobilitaetsverbuende.at, needed for `austria`                                                                      |
| `MVO_PASSWORD` 🔑            | builder | unset                  | Its password                                                                                                                     |
| `TRANSIT_STALE_DAYS`         | builder | 7 (1–60)               | How many days a timetable's source may stay silent before a run fails; until then our own copies are used                        |
| `GEOFABRIK_BASE_URL`         | builder | Geofabrik              | Where the streets come from                                                                                                      |
| `OSM_EXTRACT_FALLBACK_URL`   | builder | OSM France mirror      | Where the streets come from when Geofabrik fails; empty turns it off                                                             |
| `TRANSIT_WORK_DIR`           | both    | `/tmp/transit`         | Scratch space (builder about 2 GB, service about 300 MB per city)                                                                |
| `PORT`                       | transit | 8080                   | Keep 8080: the api calls that port                                                                                               |
| `TRANSIT_WARM_ENABLED`       | transit | `false` (true / false) | Keeps the data in memory by itself, so first routes are fast. Costs the RAM of what routes use                                   |
| `TRANSIT_WARM_CHECK_MINUTES` | transit | 5 (1–60)               | How often it looks whether the data is still in memory (two small numbers, no route), and the shortest time between two warm-ups |
| `TRANSIT_WARM_KEEP_PERCENT`  | transit | 80 (10–95)             | It warms up again when less than this share of the memory after the last warm-up is left                                         |
| `TRANSIT_WARM_SLOW_MS`       | transit | 2000 (500–10000)       | A route slower than this that read from the disk starts a warm-up too                                                            |
| `TRANSIT_WARM_START_SECONDS` | transit | 60 (0–180)             | How long a restart may wait for its first warm-up before it takes routes; the rest goes on in the background                     |

Setup for the two services is in `docs/deploy/transit.md`.

### ors and ors-builder

| Variable                    | Service | Default (range)                     | What it does                                                                                    |
| --------------------------- | ------- | ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| `R2_*`                      | both    | (required)                          | Where maps and heights are stored                                                               |
| `PORT`                      | ors     | 8080                                | Keep 8080: the api calls that port                                                              |
| `OWN_ORS_WORK_DIR`          | ors     | `/data`                             | Where its volume is mounted                                                                     |
| `OWN_ORS_HEAP_MB`           | ors     | 1000 (300–32000)                    | openrouteservice's own memory; the maps come on top as file cache. Raise it with more countries |
| `OWN_ORS_COUNTRIES`         | builder | `europe/austria`                    | The countries with our own map, comma-separated. The only place to add one                      |
| `OWN_ORS_STRIP_KM`          | builder | 50 (0–300)                          | How far each map goes past the border; a change rebuilds the maps                               |
| `OWN_ORS_MAP_MAX_AGE_DAYS`  | builder | 90 (1–365)                          | A country gets a new map once its last one is this old                                          |
| `OWN_ORS_RETRY_DAYS`        | builder | 3 (0–90)                            | Days until a country whose build failed is tried again; 0: in every run                         |
| `OWN_ORS_BUILD_MAX_MINUTES` | builder | 180 (10–600)                        | Per country: a longer build is stopped, the old map stays                                       |
| `OWN_ORS_BUILD_HEAP_MB`     | builder | 3000 (1000–64000)                   | Memory while building; a bigger country needs more                                              |
| `OWN_ORS_SOURCE_URL`        | builder | `https://download.openstreetmap.fr` | The mirror the streets and borders come from                                                    |

Setup, sizes and problems: `docs/deploy/own-ors.md`.

---

## 6. Switches

### Hide OpenStreetMap pins: `OSM_PINS_ENABLED` (api, default `true`)

**`false`:** the apps show no OpenStreetMap places anywhere, only our users' own spots:

- the map's pins (and the dots of places when zoomed out)
- the map search's results, addresses and streets from Photon included
- the places along a route, and Around a pin
- Nearby: only users' spots and popular user spots

**What stays:** routes (day route, A to B, public transport, Best order), the trip's stops (also those first added
from an OpenStreetMap place: they are the trip's own), the city search when creating a trip. The
"© OpenStreetMap contributors" credit shows only where a route shows, since routes are built on OpenStreetMap roads.

**Good to know:**

- The server leaves OpenStreetMap places out of its answers (map squares, search, along the way, Around, Nearby,
  Popular), so pin limits and chip counts stay right, and app versions from before this switch follow it too (they
  only keep showing the OpenStreetMap credit).
- A user's spot made on an OpenStreetMap place (picked from search before the switch) is an OpenStreetMap place
  in our database, so it is left out too; it stays a stop on its trip.
- The map's cached squares carry the switch, so flipping it shows at once, no cache to clear.

**Check it:** `curl https://<api host>/v1/app-config` shows `"osmPinsEnabled": false`; in the app, pan the map
and search for a well-known sight: only users' spots come back. In SQL, what is still listed:
`SELECT count(*) FROM places WHERE "isActive" AND source = 'user' AND popularity > 0;`

### Public transport: `TRANSIT_ENABLED`, `TRANSIT_REGIONS`

- **On/off:** `TRANSIT_ENABLED` on the api. Off, the tram button is dimmed with a note; nothing else changes.
- **A new city:** a PR adds its recipe (`src/modules/routing/transit/transit-regions.ts`: timetable feeds, licence,
  credit, covered box, Geofabrik extract) and merges. Then add the id to `TRANSIT_REGIONS` on **transit-builder**
  first and press Run now (it builds every city and redeploys `transit`), then the same on the **api**. The apps get
  the new area at their next start. Taking a city out: api first, then builder.

### Our own openrouteservice: `OWN_ORS_ENABLED` (api, default `false`)

On: walk, bike and car routes and Best order come from `ors` where we have a map, without a daily limit. The free
openrouteservice takes the rest by itself: other countries, `ors` asleep, slow or down, or a faster way may lead outside
our map. Off: everything from the free one, as before. The apps see no difference. Which countries:
`OWN_ORS_COUNTRIES` on `ors-builder`. Who answered each new route: api logs, search `openrouteservice takes`. Ours:
`Our own openrouteservice takes a walking route in 412 ms (8 of 12 today)`. The free one:
`The free openrouteservice takes … (4 of 12 today)`, with the reason. More in `docs/deploy/own-ors.md`.

### Brand logos: `BRAND_LOGOS_ENABLED`, `BRAND_LOGOS_SHOWN` (api)

Off by default; on in production only after the legal review (logos are trademarks). One brand off: take it out of
`BRAND_LOGOS_SHOWN`. All off quickly: `BRAND_LOGOS_ENABLED=false`. Shows on the map within a minute. More in
`docs/deploy/railway-staging.md` section 10.

### Imports and images: `OSM_IMPORT_ENABLED`, `PLACE_IMAGES_SYNC_ENABLED` (worker)

Off: nothing new is imported or copied; what is already there stays. See section 7.

### Developer accounts: `DEV_AUTH_ENABLED`, `DEV_AUTH_SECRET`, `DEV_ACCOUNTS_PRO` (api, staging only)

`DEV_ACCOUNTS_PRO` goes on the **api only**, never on the worker and never as a shared variable: it needs `DEV_AUTH_ENABLED` on the same service, so the worker refuses to start with it (seen 2026-12-13). The worker never checks Pro.

Let the testers sign in without Google or Apple, and give them Pro. Refused by the api in production; switch all three
off in the production environment.

---

## 7. Scheduled jobs

All times UTC (Vienna/Budapest is UTC+1 in winter, UTC+2 in summer). The worker's schedules live in Redis and are
written again on every worker start; the builders' (transit, ors) are Railway crons.

| Job                              | Runs                                                                                                 | Where                               | What it does                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OSM import                       | `OSM_IMPORT_CRON` (default 03:00 on the 2nd, monthly); first load of a new region on start           | worker, `OSM_IMPORT_ENABLED`        | Loads each region's places from Geofabrik into `places`; failed runs retry after 10, 20, 40 min                                                                                                                                                                                                                                                                    |
| Fame check                       | Every worker start, before the imports                                                               | worker, `OSM_IMPORT_ENABLED`        | Asks Wikidata which famous topics are real places and takes borrowed fame from the rest (Lidl, people, plane models). Each topic's fame goes to one place only (`APP_FAME_SAME_SPOT_METERS`), never a town's to a hotel or shop. About 10 minutes the first time, seconds after. Log: `Fame: N topics looked up, M places corrected`. Retries after 10, 20, 40 min |
| Wikimedia images and brand logos | daily 04:30, recheck Sundays 05:00, and on every worker start                                        | worker, `PLACE_IMAGES_SYNC_ENABLED` | Copies place images and brand logos into R2 at one request a second                                                                                                                                                                                                                                                                                                |
| Counters rebuild                 | daily 03:40                                                                                          | worker                              | Recounts likes, flames, comments, so a missed update can't drift for long                                                                                                                                                                                                                                                                                          |
| Trust star                       | daily 09:00, and for one person after a spot approval, a photo like or a strike                      | worker                              | Earns, pauses or brings back stars, with a push each (section 8a)                                                                                                                                                                                                                                                                                                  |
| Account sweep                    | hourly at :17                                                                                        | worker                              | Keeps stuck deletions moving, deletes expired data exports (7 days) and gives up on exports stuck 6 h                                                                                                                                                                                                                                                              |
| Consent proof purge              | daily 04:10                                                                                          | worker                              | Deletes consent proofs older than `CONSENT_PROOF_RETENTION_YEARS`, and sign-in holds past their day                                                                                                                                                                                                                                                                |
| Photo cleanup                    | hourly at :17 (only with R2 set)                                                                     | worker                              | Removes uploads never finished and failed photos, rows first, then files                                                                                                                                                                                                                                                                                           |
| Thumb crop backfill              | once per deploy, when the worker starts (only with R2 set)                                           | worker                              | Saves where older photos' and Commons images' square thumbs were cut (`thumbCrop`), see below                                                                                                                                                                                                                                                                      |
| Card photo backfill              | once per deploy, when the worker starts (only with R2 set)                                           | worker                              | Makes the 640 px copy for Explore's cards for older photos and Commons images, see below                                                                                                                                                                                                                                                                           |
| Public transport timetables      | daily 04:17 production, 05:17 staging (`17 4 * * *` / `17 5 * * *`)                                  | `transit-builder` cron              | See below                                                                                                                                                                                                                                                                                                                                                          |
| Street maps for our own routes   | daily 01:47 production, 02:47 staging (`47 1 * * *` / `47 2 * * *`); builds a country every 3 months | `ors-builder` cron                  | Looks whether a country's map is `OWN_ORS_MAP_MAX_AGE_DAYS` old, new on the list or due for another try after a failure, and builds it (about an hour for Austria). A country that fails is skipped and listed at the end (`Failed: …`). Otherwise it stops within seconds. Log lines: `docs/deploy/own-ors.md`                                                    |

### Thumb crop backfill (where each square thumb was cut)

The app grows a photo out of its square tile and shrinks it back. Thumbs are cut around the busiest part of a picture,
not always its middle, so every photo and Commons image carries `thumbCrop`: where its thumb was cut along the long
side (0 left or top, 0.5 middle, 1 right or bottom). New uploads and new Commons images get it when their thumb is made.
Older ones get it from this job: it cuts the display copy again, one picture at a time, and saves only the number. The
thumbs themselves are never touched. When a picture has no `thumbCrop` yet, the app uses the middle, so nothing breaks
while it runs. There is no variable for it.

**When it runs:** once per Railway deployment of the worker (the job id is `thumb-crop-<deployment id>`, so a restart of
the same deploy doesn't add it again). It first waits until the api's pre-deploy step has finished the database update
(it checks every 10 s, at most 15 minutes), then fills every ready photo and Commons image without a cut. If it fails it
tries again 5 times, 2, 4, 8 and 16 minutes apart; after that the next deploy runs it again. A picture whose file can't
be read is skipped and tried again on the next deploy.

**Watch it:** worker → logs, search `Thumb crop`. A good run reads:

| Log line                                                                       | Means                                                             |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `Thumb crop backfill queued (job thumb-crop-…)`                                | The worker started and queued this deploy's run                   |
| `Thumb crop backfill started (try 1)`                                          | It began; a higher try number means an earlier try failed         |
| `Thumb crop backfill waits for the database update (…)`                        | The api's migrations aren't done yet; normal right after a deploy |
| `Thumb crop backfill: N filled, M skipped so far`                              | Progress, every 1,000 pictures                                    |
| `Thumb crop backfill: N filled, M skipped (next deploy tries them again)`      | Done. `0 filled, 0 skipped` means nothing was left to do          |
| `Thumb crop of <id> not worked out: …` (warning)                               | One picture skipped, usually its file is missing in R2            |
| `Thumb crop backfill failed: … (tries again, N tries left)` (error)            | This try failed; it runs again by itself                          |
| `Thumb crop backfill failed: … (no tries left, the next deploy runs it again)` | All tries failed; read the reason, fix it, redeploy the worker    |
| `Storage is off: no photo cleanup, no thumb crop or card photo backfill`       | R2 variables aren't set on the worker, so the job never runs      |

**How much is left** (SQL, section 12 "Look into the database"):

```sql
SELECT 'photos' AS what, count(*) FILTER (WHERE "thumbCrop" IS NULL) AS "left", count(*) AS ready
FROM photos WHERE status = 'ready'
UNION ALL
SELECT 'commons', count(*) FILTER (WHERE "thumbCrop" IS NULL), count(*)
FROM place_images WHERE status = 'ready';
```

`left` goes down while it runs; a few left after a finished run are the skipped ones.

**Run it again by hand:** redeploy the worker (Railway → worker → Deployments → ⋮ → Redeploy). A new deployment queues a
new run, which only touches pictures still without a cut.

### Card photo backfill (sharp photos in Explore)

Explore's cards show a 640 px copy of the photo (`card.webp`), pins and small covers keep the 256 px one. New photos and
new Commons images get it when they come in. Older ones get it from this job, one picture at a time, cut from the
display copy at the same place as the thumb. Until a picture has its copy the app shows the 256 px one, so nothing
breaks while it runs. It needs hours for tens of thousands of pictures; a deploy in between is fine, it carries on with
the ones still missing. There is no variable for it. It runs, waits for the database update and tries again exactly like
the thumb crop backfill above (job id `cards-<deployment id>`).

**Watch it:** worker → logs, search `Card photo`:

| Log line                                                                | Means                                                                                  |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Card photo backfill queued (job cards-…)`                              | The worker started and queued this deploy's run                                        |
| `Card photo backfill: N made, M skipped so far`                         | Progress, every 1,000 pictures                                                         |
| `Card photo backfill: N made, M skipped (next deploy tries them again)` | Done. `0 made, 0 skipped` means nothing was left to do                                 |
| `Card photo of <id> not made: …` (warning)                              | One picture skipped, usually its file is missing in R2                                 |
| `Card photo backfill failed: …` (error)                                 | This try failed; the line says whether it runs again by itself or with the next deploy |

**How much is left:**

```sql
SELECT 'photos' AS what, count(*) FILTER (WHERE NOT "hasCard") AS "left", count(*) AS ready
FROM photos WHERE status = 'ready'
UNION ALL
SELECT 'commons', count(*) FILTER (WHERE NOT "hasCard"), count(*)
FROM place_images WHERE status = 'ready';
```

### New public transport timetables: `transit-builder`

|           |                                                                                   |
| --------- | --------------------------------------------------------------------------------- |
| Service   | transit-builder (Railway cron)                                                    |
| Schedule  | production `17 4 * * *`, staging `17 5 * * *` (UTC, an hour apart)                |
| Where     | transit-builder → Settings → Deploy → Cron schedule (set on Railway, not in code) |
| Runs      | `node dist/scripts/transit-build.js`; restart policy never                        |
| Variables | `TRANSIT_REGIONS`, R2 keys, `TRANSIT_SERVICE_ID`, `RAILWAY_API_TOKEN`             |
| Setup     | `docs/deploy/transit.md`                                                          |

**Why an hour apart** (Shahin, 2026-12-26): an Austria build takes about 40 minutes, so the two builders never sign in
to the same MVO account at once. Past failed nights were network or Geofabrik download errors, not the time of day.
Production's services are `pindover-transit` and `pindover-transit-builder`, so its api has
`TRANSIT_BASE_URL=http://pindover-transit.railway.internal:8080`.

**What a run does:** downloads each city's timetables (Vienna: Wiener Linien GTFS; Austria: the 9 Mobilitätsverbünde
Österreich data sets after signing in with `MVO_USERNAME`/`MVO_PASSWORD`; skipped when nothing changed). It builds only when a timetable changed, the cities in `TRANSIT_REGIONS` changed or the streets
are 30 days old: it downloads Austria from Geofabrik, builds the MOTIS data, uploads the package to R2 and redeploys
`transit`, which then serves it. Nothing changed: it stops after the check, in seconds.

**When a source is down** (Shahin, 2026-12-30): the builder keeps its own copy of every timetable file in R2
(`transit/feeds/`, listed with the day each source last answered in `transit/feeds.json`). A source that doesn't answer
keeps its last copy, the others still update, and the run ends normally. It turns red only after `TRANSIT_STALE_DAYS`
days without an answer, or at once for a refused login or a renamed data set.

**Run it now:** transit-builder → **Run now** (e.g. after a failed night or a new city). `--force` builds even when
nothing changed: set the start command to `node dist/scripts/transit-build.js --force` for one run, then set it back.

**Log lines:**

| Line                                                                                 | Means                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Timetables unchanged; nothing to build`                                             | Normal night; the live package stays                                                                                                                                         |
| `Building vienna: timetables changed` (or `cities changed`, `streets due`, `forced`) | A build started                                                                                                                                                              |
| `<url>: <reason>; trying again in 1 min`                                             | A download failed (network or 5xx); it tries three times, 1 and 5 minutes apart                                                                                              |
| `MVO /data-sets…: … timeout; trying again in 1 min`                                  | The Austrian timetable site didn't answer; tried three times. A refused login is never tried again (MVO would lock it)                                                       |
| `… failed: …; keeping the last copy of austria:rail`                                 | That source is down; our own copy is used                                                                                                                                    |
| `No answer for austria:rail, …: kept what we had`                                    | The run ends normally with our copies; nothing to do                                                                                                                         |
| `No copy of … yet; the package of <time> stays live`                                 | A source is down before its first copy; the live timetables stay                                                                                                             |
| `Kept a copy of transit/feeds/… (N MB)`                                              | A new timetable file is in R2 (its size counts towards R2's storage, past the free 10 GB already: about $0.015 per GB a month)                                               |
| `failed: no answer for … for more than 7 days: look at the source`                   | `TRANSIT_STALE_DAYS` is over: open the source's page and see if its address or terms changed. The live service is unaffected                                                 |
| `Dropping N roads cut at the border`                                                 | The streets came from the mirror; roads crossing the border without their outside points are left out so MOTIS can build. Normal                                             |
| `MOTIS import took N s`                                                              | The data is built                                                                                                                                                            |
| `Uploaded transit/packages/<time>.tar.gz`                                            | The new package is in R2                                                                                                                                                     |
| `Transit service redeploy started`                                                   | `transit` restarts with it (healthy again once MOTIS loaded it)                                                                                                              |
| `RAILWAY_API_TOKEN or TRANSIT_SERVICE_ID not set: …`                                 | Built and uploaded, but redeploy `transit` by hand                                                                                                                           |
| `failed: Download of <url> failed: <reason>`                                         | The streets' download failed three times, or a timetable was refused (4xx); Railway shows **Crashed**. The live service keeps the old package and the next night tries again |

**Check it:** the newest file in R2 under `transit/packages/` and `transit/current.json` (`builtAt`, `feeds`), and `transit/feeds.json` (`answeredAt` per timetable); in
the app, the tram button routes Leopold Museum → Café Sacher. Going back to the package before: see
"Rollback" in `docs/deploy/transit.md`.

### Public transport stays warm: `transit`

MOTIS reads its timetables and streets from files. What isn't in memory comes from the disk first, so a route can be slow
or time out ("cold"). Since 2026-12-31 the switch is off on production too (Shahin: to save cost, people's routes warm it up). With `TRANSIT_WARM_ENABLED=true` the service keeps itself warm (2026-12-30): after a restart it
asks MOTIS for routes between towns all over the area (`warmUpTowns` in `transit-regions.ts`) before it takes routes.
Then it does so again only when much of its memory is gone, or when someone's route was slow because of the disk. While
people's routes are calculated, the warm-up waits. The api also asks once more when a route fails.

Staging (Shahin, 2026-12-30: "cause it costs"): the warm-up is off and Railway's **Serverless** is on for `transit`, so it
sleeps 5 to 10 minutes after its last route. The first route after that fails or takes about 30 seconds: not a bug, try
again. The other services never go quiet, so it would save nothing there.

Production sleeps the same way until launch (Shahin, 2027-01-01: nobody has the app yet), which saves about $20 a month.
**Bring it back before launch**, both steps on production's `transit`, then deploy:

1. Settings > Deploy > turn **Serverless** off. The warm-up alone doesn't keep the service awake: it asks MOTIS inside the
   service, and Railway only counts traffic that leaves it.
2. Variables > `TRANSIT_WARM_ENABLED=true`.

**Check it:** the log shows `Warm-up because of the start: …`, and a route after 15 quiet minutes is fast.

| Line                                                                                                           | Service | Means                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `Warm-up because of the start: 43 routes in 2.1 s, 900 disk reads, memory 500 to 850 MB`                       | transit | Normal after every restart                                                                                                         |
| `Warm-up because of only 60% was still in memory: …`                                                           | transit | Railway had taken memory back. Once in a while is normal; every few minutes: raise the memory or lower `TRANSIT_WARM_KEEP_PERCENT` |
| `Warm-up because of a route took 3400 ms with 900 disk reads: …`                                               | transit | Someone's route met cold data; the next ones are faster                                                                            |
| `Transit plan failed after 6001 ms: TimeoutError`, then `Transit plan answered on the second try after 700 ms` | api     | The second try saved the route. Often: look at the transit lines at the same time                                                  |

Many `failed` routes in a warm-up line: MOTIS turned them down, look for its own error above it.

### OSM import and images by hand

Run an import now, set one for a time, read its logs and check progress in SQL: `docs/deploy/railway-staging.md`
section 10 (also in the project files, `guides/osm-import-and-brand-logos.md`). The short version: `railway link`
(worker), `railway ssh --service worker`, then `nohup npm run osm:import > /tmp/osm.log 2>&1 &` and
`tail -f /tmp/osm.log` (with `nohup … &` a dropped SSH connection doesn't stop it). Every retry downloads the whole extract
(Austria about 780 MB): don't chain test runs, or Geofabrik starts refusing us.

After a change to what is imported (like schools and public offices, 2026-11-30), the new places come with the next
monthly run; run it once by hand to have them sooner.

Filter-only kinds (2026-12-17): fuel and charging, ATMs, banks and exchange, public toilets, rentals, and parking (only
named, multi-storey, underground or 50+ spaces) are imported too, but show only when someone picks their filter, never
on the plain map, Around or along the way. Unnamed ones show the kind's name in the person's language. They need one
import run after that deploy (Austria about 35k more places). Check in SQL:
`SELECT category, count(*) FROM places WHERE category IN ('fuel','money','toilets','rental','parking') GROUP BY 1;`

Countries' ISO codes on the borders (`area_borders.countryCode`, 2026-12-06) also come with an import: after that
deploy, run `npm run osm:import` once (all regions) so a Country pick without its own border (older apps, old recents)
finds its country border. If Geofabrik refuses the download (`ECONNREFUSED`), redeploy the worker and run it again.

Our own cities, regions and countries for destination search (`destinations`, 2026-12-15) are rebuilt by every
import too. After that deploy, run `npm run osm:import` once (all regions): until then the table is empty and search
asks Photon as before. The log shows `OSM import of europe/austria: 9001 destinations from our borders, 12170 from
Natural Earth (reloaded)` (Natural Earth is downloaded from GitHub only when our copy is older than 25 days).
`destinations failed (…)` keeps the ones we had.
City centres and populations (2026-12-28) and the capitals (2026-12-29) come with the next import of any region, which rebuilds the whole list. To
have them at once, run a small one that the mirror has too, on the worker: `npm run osm:import -- europe/monaco` (the
mirror has no Liechtenstein, so that one fails while Geofabrik refuses Railway).

**How wide a city opens (2027-01-01):** a trip without stops opens on its city, sized by how many people live there.
Two variables on `pindover-api` set it, in both environments. A change works right after the redeploy, also for old
trips, with no import and no app update. Trips with stops always open fitted to their stops.

- `APP_CITY_VIEW_TOWN_KM` (3, range 1–10): how many kilometres wide a town of 10,000 people opens. Every other city
  grows or shrinks from this number, so 4 opens every city about a third wider and 2 a third closer.
- `APP_CITY_VIEW_MAX_KM` (20, range 5–60): the widest any city opens, however many people it has. Lower it when the
  biggest cities open too far out. Countries and regions always show whole.

| People       | Opens this wide with 3 and 20 |
| ------------ | ----------------------------- |
| 1,000        | about 1.7 km                  |
| 10,000       | 3 km                          |
| 100,000      | about 5 km                    |
| 300,000      | about 7 km (Graz)             |
| 2,000,000    | about 11 km (Vienna)          |
| 20,000,000 + | 20 km, the limit              |

A city whose people we don't know opens like a town of 10,000.

**OSM's own city centres (2027-01-01)** come region by region: a country's cities move to their real centre with that
country's next import, so import every region once after that deploy. The log shows `OSM import of europe/austria: 1995
city centres saved`, `city centres failed (…)` keeps the ones we had. Trips need nothing: the map's view is worked out
each time a trip without stops is opened. Check in SQL:
`SELECT source, kind, count(*) FROM destinations GROUP BY 1, 2 ORDER BY 1, 2;`

---

## 8. Maps, places and routes

| Part                         | Comes from                                                                               | Notes                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| The map itself               | Google Maps SDK in the apps (keys in `local.properties`)                                 | Drawing only: Google's own places are hidden, and **nothing from Google is ever sent to or stored by our server** |
| Places (pins)                | Our `places` table: OpenStreetMap places imported monthly, plus spots our users make     | Ranked by flames (hot count), then by fame (QRank: Wikipedia views). Switch: `OSM_PINS_ENABLED`                   |
| Place photos                 | Our users' photos (once liked enough), else Wikimedia Commons images copied into R2      | Wikimedia copies only for places OSM links to an image with a free licence                                        |
| Brand logos                  | Wikimedia, or uploaded by an admin                                                       | Section 6                                                                                                         |
| Search                       | Our places first, then Photon for addresses and cities                                   | Photon: public komoot instance now (fair use, no guarantee); self-hosted before launch                            |
| Street routes, best order    | Our own openrouteservice where we have a map (`OWN_ORS_ENABLED`), else HeiGIT's free one | Street routes are **Pro**; best order is free. Past the free one's daily quota: straight lines, never an error    |
| Public transport             | Our MOTIS service, timetables from each city's open data                                 | Pro, Vienna first. Outside covered cities the tram button is dimmed                                               |
| Places along the way, Around | Our places                                                                               | Pro                                                                                                               |

**Credits we must show:** "© OpenStreetMap contributors" where our places or routes show (the apps handle it), the
timetable credit with public transport (sent by the api), Google's logo and notices on the map (never cover them).
**Rules:** never call OpenStreetMap's own servers (tiles, Nominatim, Overpass) from production; Geofabrik and QRank
downloads are fine.

**Location** from Nearby and the map is used for the one query and never stored or logged.

## 8a. Custom spots on the map

A spot someone makes (not from OpenStreetMap) lives in one of two worlds: a **trip spot** (private, only in trips) or a
spot **on Spotlight** (the public map). Then:

1. **Making one.** Spots made on Spotlight are public at once. A spot long-pressed in a trip is a trip spot
   (private); its maker can **Put on Spotlight** later (new again, with fresh days). A quick-tap or address stop can be
   put on Spotlight too (2026-12-17): it becomes its adder's new spot and the stop moves onto it. The dialog says the
   trip and its photos stay private when the trip is private.
2. **The check.** Before it goes on Spotlight we look within `APP_SPOT_NEARBY_CHECK_METERS` for spots with a similar
   name. If there are some, the app shows them; the maker uses one or says theirs is new.
3. **The limits.** A person's first spot goes on at once. A new account shares only that one spot until it
   is `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` old, counted from signing up; an older account never waits. After that the
   only limit is the hidden cap (`APP_SPOT_MAP_CAP` in `APP_SPOT_MAP_COOLDOWN_HOURS`); over it nothing is made (a trip
   spot stays private in its trip).
4. **New on Spotlight.** For its first `APP_SPOT_TRIAL_DAYS` everyone on Spotlight sees it with a small flame badge and
   can give it flames. People with accounts older than `APP_MIN_ACCOUNT_DAYS` are asked "Is this spot real?"
   once; votes are weighed (`APP_VOTE_WEIGHT_TRUSTED`, `APP_VOTE_WEIGHT_PRO`, the higher one for someone who is both, else 1). At `APP_SPOT_VOTE_YES_SCORE` it
   is **approved** for good (until a rename or a new kind); before that `APP_SPOT_VOTE_NO_SCORE` takes it **out**.
5. **Hot, approved, or out** (2026-12-13: "hot stays, approved stays, the rest fades"). At the bar
   (`APP_PLACE_RANK_MIN_HOT_COUNT`, or the bar it was made with if lower) it is a **hot spot**, also on trip maps, and
   anyone can add photos to it from then on. When its days end it stays hot at the bar, approved if approved, else it
   goes out of Spotlight (the maker gets "<name> left Spotlight"). Out never comes back; only its maker still sees it in
   their Spots. Votes send no notices. It stays in every trip that has it.
   **Delete from Spotlight or leave** (2026-12-17): only a spot that was put on Spotlight shows **Delete from
   Spotlight**, and only while nobody else added to it (a comment, a vote or a photo; flames alone never count). It
   leaves Spotlight for everyone with its flames, votes, comments and public photos. The maker's own stops stay, on a
   new trip spot of theirs; if the spot was out or hidden that trip spot can never go on Spotlight again
   (`places.spotlightLocked`). Other people's stops keep a copy nobody can edit. A trip spot only goes with its last
   stop. After someone else added to it the maker can only **leave** it: their name, photos and comments go and it becomes a
   community spot nobody edits; one that isn't hot ranks after every other pin. Account deletion does the same.
6. **The trust star** (2026-12-13). Stars are earned, never bought: someone earns a small star on their avatar when
   their account is older than `APP_TRUST_MIN_ACCOUNT_DAYS` (Pro or not), they have no strike that still counts, and
   others confirmed their work: `APP_TRUST_MIN_APPROVED_SPOTS` of their spots approved, or `APP_TRUST_MIN_PHOTO_LIKES`
   likes on their photos. Once earned it is kept: fewer likes or a deleted spot never take it away. Only a strike
   (paused until it is older than `APP_MAP_STRIKE_EXPIRY_DAYS`) or a suspension (paused until let back in) hides it.
   The worker checks everyone daily (09:00 UTC, a morning push in Europe) and one person right after a spot approval,
   a photo like or a strike. Each change pushes and goes to the notification center ("You earned the trusted star ⭐",
   "Your trusted star is paused", "Your trusted star is back ⭐"); a suspended account hears nothing. With the star: their vote counts `APP_VOTE_WEIGHT_TRUSTED`, they skip the first-week
   wait for spots, and they can add photos to brand places. **Pro** has no visible limits: no first-week wait, and only
   hidden safety caps (`APP_PRO_…`) on spots, place photos, photos per stop, trip members and trip days.
   Flames from accounts younger than `APP_MIN_ACCOUNT_DAYS` are kept but don't count until the account is old enough.
7. **Reports.** Reports count only from accounts older than `APP_MIN_ACCOUNT_DAYS`. At
   `APP_MAP_REPORTS_TO_HIDE` counted reports (or `APP_MAP_SEVERE_REPORTS_TO_HIDE` severe ones) a spot or photo is
   hidden and its maker gets a strike. `APP_MAP_STRIKES_TO_SUSPEND` strikes within `APP_MAP_STRIKE_EXPIRY_DAYS`, or a
   severe hide, suspend the account (signed out everywhere). Every report also reaches the admin queue.
8. **Appeals.** The maker can appeal a hidden spot or photo once, and a suspended person can appeal from the sign-in
   screen (up to `APP_APPEAL_MAX_CHARS`). An admin restores or upholds it on `/v1/admin/appeals`; the answer arrives as a
   row in the notification center (a suspended person gets an email).

**Pushes** to the maker: "Your spot is getting hot", "Your spot is a hot spot on the map", and "<name> left Spotlight"
(when its days end without approval or the bar). Spot comments push like stop comments, to the maker and the people who
commented. Each at most once per spot and kind in `APP_SPOT_PUSH_COOLDOWN_DAYS` (worker). The
rest (on the map, noticed, hidden, appeal answer) are center only.

**The worker's check** (`spots` queue, cron `*/15 * * * *`, starts with the worker, nothing to switch on) runs every
15 minutes: it ends new spots' days (hot, approved or out), moves spots after a change of `APP_PLACE_RANK_MIN_HOT_COUNT`; it
never deletes a spot (2026-12-04). It needs `APP_SPOT_TRIAL_DAYS` on the worker with the same value as on the api.

**Appeal endpoints** (for an admin tool or curl until the admin page exists): `GET /v1/admin/appeals?status=open`
(oldest first) and `PATCH /v1/admin/appeals/{id}` with `{ "decision": "restore" | "uphold", "note": "…" }`. Restore
puts the spot or photo back exactly as before (a new spot gets fresh days) and removes its strike, or makes a suspended
account active again and clears all its strikes (a fresh start). Dismissing a report that hid something by itself (`auto_hide`) restores it too.

**Staging only, when wanted:** reset the test flames on custom spots (production starts empty, section 15). On the worker (Railway shell):
`npm run spots:reset-flames -- --yes`. It deletes flames on custom spots (never on OSM places) and their `place_hot`
notices, then recomputes the spots' states. Without `--yes` it changes nothing.

**Raising or lowering a number** takes effect at once for every spot (the bar only up to each spot's own bar).

---

## 9. Payments (Pindover Pro)

```
app (RevenueCat SDK) ──buys──▶ App Store / Google Play ──▶ RevenueCat ──webhook──▶ api ──▶ users.pro…
     │                                                                              │
     └──"sync my purchase" (POST /me/pro/sync) right after buying ───────────────────┘──▶ pro.changed to every phone
```

- **Products:** `monthly`, `yearly`, `lifetime`, all attached to the entitlement **`pindover_pro`** (the backend
  looks for that exact name) and to the current offering. Today they live in RevenueCat's **Test Store**; real store
  products come with the store accounts.
- **What Pro unlocks** (decided on the server, never by the app): street routes with places along the way (day and
  A → B), public transport routes, Around a pin. Best order is free.
- **Limits, free vs Pro** (all Railway variables on the api, section 5; Shahin 2026-12-19: no limit is fixed in code):

  | What                                      | Free               | Pro                    | Variables                                                                |
  | ----------------------------------------- | ------------------ | ---------------------- | ------------------------------------------------------------------------ |
  | Stops in one trip day                     | 50                 | 50                     | `APP_TRIP_MAX_STOPS_PER_DAY` (max 50: openrouteservice routes 50 points) |
  | Trips one person owns                     | 10                 | no limit               | `APP_TRIPS_PER_USER`                                                     |
  | Open invite links in a trip (owner's Pro) | 20                 | no limit               | `APP_TRIP_MAX_INVITES`; links work `APP_INVITE_TTL_DAYS` (7)             |
  | Days in a trip (owner's Pro)              | 20                 | 365                    | `APP_TRIP_MAX_DAYS`, `APP_PRO_TRIP_MAX_DAYS`                             |
  | People in a trip (owner's Pro)            | 50                 | 200                    | `APP_TRIP_MAX_MEMBERS`, `APP_PRO_TRIP_MAX_MEMBERS`                       |
  | My photos at one stop, place or spot      | 5                  | 10                     | `APP_PHOTOS_PER_LOCATION`, `APP_PRO_PHOTOS_PER_LOCATION`                 |
  | My photos in all (profile photo aside)    | 200                | 2000                   | `APP_PHOTOS_PER_ACCOUNT`, `APP_PRO_PHOTOS_PER_ACCOUNT`                   |
  | Spots put on Spotlight in the cooldown    | `APP_SPOT_MAP_CAP` | `APP_PRO_SPOT_MAP_CAP` | plus `APP_SPOT_MAP_COOLDOWN_HOURS`                                       |

  A place's album has no total cap (it loads in pages). When Pro ends nothing is removed and everything counts: over
  a free limit people keep using what they have, but adding more asks them to delete some or get Pro (the error
  carries `details.upgrade`, the app shows a Get Pro button). Limit messages never name the number, so changing a
  variable never makes a text wrong. Rate limits (requests a minute) are our own cooldowns and stay in code.

- **The webhook:** RevenueCat → Integrations → Webhooks, URL `https://<api host>/v1/billing/revenuecat/webhook`,
  Authorization header = `REVENUECAT_WEBHOOK_AUTH`. On every purchase, renewal, cancellation, billing issue, expiry,
  refund or transfer the api re-reads the customer from RevenueCat and tells all their phones (`pro.changed`).
- **Keys:** app side the public keys `revenuecat.androidKey` / `revenuecat.iosKey` in `local.properties`; server side
  `REVENUECAT_API_KEY` (v1 secret key, api and worker) and `REVENUECAT_WEBHOOK_AUTH` (api).
- **Give someone Pro without a purchase** (testing, support): Railway → the environment → api → **Console** tab (works
  in a phone's browser too), or `railway ssh` into the api, then `npm run pro:grant -- <username> 7`. The number is the
  days: leave it out for forever, `0` ends it now. The person closes and opens the app to see it. A purchase in the
  store isn't touched. On staging, developer accounts already have Pro (`DEV_ACCOUNTS_PRO`).
- **Account deletion** deletes the RevenueCat customer too. Step-by-step setup: project files
  `guides/revenuecat-setup.md`.

### The paywall's words and Pro perks (no app update)

The paywall shows no text of its own: every word comes from `GET /v1/me/pro/screen`, which the app asks for each
time the paywall opens. Prices are the only thing the app fills in, always from the store.

- **Where they live:** `i18n/<language>/pro.json` in this repo (`en`, `de`, `hu`; a missing key falls back to English).
  `title`, the `perks` list, each plan's `name`, `note` and `billing` line, `button`, `restore`, `terms`, `privacy`
  and the `active` texts for people who already have Pro.
- **The perks:** one line each, in the order of `perks` in the file. Plain words only: the app draws the same icon
  for every line, so a new perk needs no app change. Say what Pro adds, in simple words; never numbers (say
  "longer trips", not "365 days") and never vote weight. Only perks that are true today.
- **What switches itself:** the public transport line ("Trams, trains and bus routes"; the "where it works" sheet lists the regions) shows only while
  `TRANSIT_ENABLED` is on, and names the cities in `TRANSIT_REGIONS` (their names in `pro.regions`). Under it,
  "Where it works" opens a sheet: one row per city with what runs there (`transit.areas.<id>`), then
  `transit.footer` (everywhere else the app opens Google Maps). With every new city add its `pro.regions` name and
  its `transit.areas` line in each language, and reword the perk if the vehicles change (e.g. S-Bahn, trains).
- **Placeholders the app fills:** `{price}` in each `billing` line (the store's price), `{perMonth}` in the yearly
  `note` (the store's price per month; the app leaves the note out when the store gives none).
- **Change a text:** edit the language files, open a PR, merge into `develop`: staging redeploys and the next
  paywall open shows it on every phone. The same holds for production once it exists. No Railway variable, no app
  release.
- **Later, the admin panel** (after the release stages): the perks and paywall words become editable there, so a
  change needs no code. Plan: keep these files as the default and let an admin override any line per language.
  The star screen's words (`GET /v1/me/star`, `i18n/*/star.json`) work the same way and go there too.
  Giving someone Pro (`npm run pro:grant`) becomes a one-tap action there as well.

If Pro doesn't turn on after a purchase: look for `RevenueCat webhook refused: …` in the api logs. Most often the
two Authorization values differ; if they look the same, delete the variable on Railway and add it again (Railway
once kept serving an old value).

---

## 10. Push, email and live updates

- **Live updates:** the api's Socket.IO connection (`/v1/realtime`). The worker publishes through Redis, so both
  reach the phones. Nothing to operate beyond Redis being up.
- **Push:** the worker sends through Firebase Cloud Messaging to Android and iOS (iOS needs the APNs key in Firebase
  and the Apple Developer account). Every notification pushes at once, except:
  - likes on trips and photos and flames on a user's spot push only at `APP_NOTIFICATION_MILESTONES`;
  - saves, unfollows, single flames and likes between milestones show only in the notification center;
  - the same notification again from the same person within `NOTIFICATION_REPEAT_COOLDOWN_SECONDS` is dropped;
  - no push about a stop's comments while those comments are open, and none about a collaborator's change while that
    trip's map is open, on any of the person's devices (the notification and its red dot still come);
  - each kind follows its switch in the app's notification settings (also an Android channel of the same name).
- **Texts** of pushes and emails are on the server (English, German, Hungarian): changing them needs no app update.
- **Email** (Resend, worker): only "your data export is ready" and "your account is deleted". Waits for our domain.
- Tokens Firebase reports as dead are removed by themselves.

---

## 11. Costs

Every outside service, its plan, price and limits, and what must change before production:
[third-party-services.md](third-party-services.md) (2026-12-08). Measured numbers replace these estimates at the release checklist (review doc with the method:
https://claude.ai/artifact/MEB4CZ7y68DDbkWENJnUuC, 2026-11-15). Railway bills by the second for what a service
**uses**, not its limit (about $10 per GB of RAM a month, $20 per vCPU a month, $0.15 per GB of volume a month).

| Service                  | Plan and limit                                                                                                                       | Our use (estimate)                                        | Cost a month                            | Where to look                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | --------------------------------------- | --------------------------------------- |
| Railway plan             | Hobby: $5 fee includes $5 of usage                                                                                                   | 6 services                                                | $5 + usage above $5                     | Workspace → Usage                       |
| `api`                    | 8 GB RAM per service                                                                                                                 | 300–500 MB                                                | ~$3–6                                   | api → Metrics                           |
| `worker`                 | 8 GB RAM, needs ≥ 4 GB for the OSM import                                                                                            | 300–500 MB idle, 3–6 GB for ~1 h each monthly import      | ~$4–8                                   | worker → Metrics (import day)           |
| `postgres`               | **Volume 5 GB, the Hobby maximum** (can't shrink)                                                                                    | likely 1–2.5 GB                                           | ~$4–7                                   | the volume → Metrics, SQL in the review |
| `redis`                  | small                                                                                                                                | < 100 MB                                                  | ~$1                                     | redis → Metrics                         |
| `transit`                | runs always                                                                                                                          | Austria: 0.9 GB cold, est. 1.2–2 GB kept warm             | ~$9–20                                  | transit → Metrics                       |
| `transit-builder`        | about a minute a day                                                                                                                 | ~1.5 GB while building                                    | cents                                   | transit-builder → Metrics               |
| `ors`                    | may sleep                                                                                                                            | 2 GB awake (the ceiling we set), a 10 GB volume (Austria) | est. $2 asleep, up to ~$20 always awake | ors → Metrics                           |
| `ors-builder`            | about an hour every 3 months per country                                                                                             | about 5 GB while building                                 | est. under $1                           | ors-builder → Metrics                   |
| Cloudflare R2            | Free: 10 GB, 1 M writes, 10 M reads a month; then $0.015/GB ($0.0185 from 2027-03-15), $4.50/M writes, $0.36/M reads; downloads free | place images ~0.37 MB each, user photos 3–6 MB each       | ~$0.65 (52.7 GB, 2026-12-29)            | R2 → bucket → Metrics                   |
| Firebase Cloud Messaging | free                                                                                                                                 |                                                           | $0                                      | Firebase console                        |
| RevenueCat               | free until $2,500 revenue a month, then a share of revenue                                                                           |                                                           | $0                                      | RevenueCat → Billing                    |
| openrouteservice         | free: 2,000 routes and 500 matrices a day (our quotas match)                                                                         | Pro users only                                            | $0                                      | HeiGIT dashboard                        |
| Photon (komoot)          | free, fair use, no speed promise: **must be our own before production** (third-party-services.md)                                    | every search                                              | $0                                      | —                                       |
| Resend                   | free: 3,000 a month, 100 a day                                                                                                       | not live                                                  | $0                                      | resend.com → Usage                      |
| Google Maps SDK (mobile) | with a Map ID each map opened counts: 10,000 a month free, then $7 per 1,000; free without one (`GOOGLE_MAP_IDS_ENABLED=false`)      | apps only                                                 | $0 up to 10,000 maps a month            | Google Cloud → Billing                  |
| GitHub Actions           | free while the repos are public                                                                                                      | every PR                                                  | $0                                      | GitHub → Billing                        |

**Estimated total today:** about $25–45 a month, all Railway. **Still to come:** a domain (~€10–15 a year), Apple
Developer Program ($99 a year), Google Play ($25 once).

**Limits to watch:**

- **Postgres 5 GB volume.** OpenStreetMap places are most of it. Measure before adding a region; keep it under
  about 4 GB.
- **R2 free tier (10 GB).** User photos grow fastest (each keeps its original). Then about $0.015 per GB a month ($0.0185 from 2027-03-15).
- **Pro plan vs Hobby:** Pro is $20 including $20 of usage, so once usage passes $20 it costs exactly $15 more.
  Self-hosted Photon (tens of GB) doesn't fit Hobby's volume, so it pushes us to Pro.
- **Pushes and routes are free but capped by our own rules and quotas**, so one viral spot can't flood anyone.

**Spending guards to set:** Railway → Workspace → Usage → Usage limits (an alert and a hard limit); Cloudflare →
Notifications → Billing usage alert for R2.

---

## 12. Everyday tasks

| Task                                  | How                                                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read logs                             | Railway → the service → Deployments → active deployment → **View logs**; the search box filters (`OSM import`, `Place images`, `Thumb crop`, `RevenueCat`). `railway logs` after `railway link`                          |
| Is it up?                             | `GET /v1/health` (process up) and `GET /v1/health/ready` (database, Redis, migrations); Railway's health check uses the second                                                                                           |
| Open a shell                          | Railway CLI: `railway login`, `railway link` (project, environment, service), `railway ssh`. On Windows install with `npm install -g @railway/cli --allow-scripts=@railway/cli`; needs an SSH key (`ssh-keygen`)         |
| Look into the database                | `postgres` → add a TCP proxy (port 5432) → DBeaver with that host and port and the `POSTGRES_*` values. Railway shows no Data tab for the PostGIS template                                                               |
| Smoke test after a big change         | `DEV_AUTH_SECRET=<staging value> node scripts/smoke-test.mjs https://<api host>`: health, sign-in, trip, live event, photo, route; every line ✓                                                                          |
| Reset the test accounts               | `node scripts/seed-test-accounts.mjs https://<api host>` (same secret): `tester` and `tester2` with three known trips. On Windows `cmd`: `set DEV_AUTH_SECRET=<value>` on its own line first                             |
| Publish the legal placeholders (once) | `railway ssh -- npm run db:seed` on the api                                                                                                                                                                              |
| Make someone an admin                 | In SQL: `UPDATE users SET role = 'admin' WHERE username = '<name>';` Admins use Swagger (`/v1/docs`) for the admin endpoints below                                                                                       |
| Review reports                        | `GET /v1/admin/reports` (oldest first), then `PATCH /v1/admin/reports/{id}` with `dismiss`, `hide_content`, `delete_content` or `suspend_user`; every action is logged                                                   |
| Strike or suspend anyone              | `POST /v1/admin/users/{id}/strike` with `{ "reason": "spam", "note": "…" }` (the third counting strike suspends), or `POST /v1/admin/users/{id}/suspend` with `{ "note": "…" }`; any time, no report needed, both logged |
| Fix a brand                           | `POST /v1/admin/brands`, `PUT`/`DELETE /v1/admin/brands/{id}/logo`, `PUT /v1/admin/places/{id}/brand`                                                                                                                    |
| Rotate a secret                       | Project files `guides/railway-key-rotation-2026-10.md`, one section per secret (Postgres, Redis, JWT, encryption, R2, ORS, Firebase, RevenueCat)                                                                         |
| Roll back a deploy                    | Railway → the service → Deployments → an older one → **Redeploy**. Migrations only go forward, so roll back code only when the newer migration is harmless to the old code                                               |
| Roll back the transit package         | `docs/deploy/transit.md`, Rollback                                                                                                                                                                                       |
| A user's data or deletion             | The app does both (Settings). Export: ZIP in R2 for 7 days, emailed once Resend is live. Deletion removes everything, the RevenueCat customer included                                                                   |

### Backups and restores

**What is backed up.** Production `PostGIS` volume only: daily copies kept 6 days, weekly copies kept 27 days (PostGIS → **Backups** tab; set by hand on 2026-12-21, no monthly). The Terms and Privacy Policy say "up to 1 month". **Not backed up:** Redis (queues, rate limits, nothing to keep) and **R2**: a photo deleted from R2 is gone for good, even if a database restore brings its row back.

**Never restore** the data of someone who deleted their account themselves (GDPR). Restores are for our own mistakes: a bad release, a bug that deleted things, a wrong admin action.

**Restore everything** (only when the whole database is broken):

1. Railway → production → **PostGIS** → **Backups** → pick the backup by date → **Restore**.
2. Railway stages the change. Click **Details** at the top of the canvas, check it, then **Deploy**. The old volume stays in the project, unmounted, until you delete it.
3. Everything written after that backup is lost: new accounts, trips, photos rows, likes.
4. **Accounts deleted after the backup come back.** Delete them again before anyone uses the app: Swagger (staging) or any HTTP tool with an admin token, `GET /v1/admin/deleted-accounts` shows each deleted account with `state` (`gone`, `back`, `deleting`), and `POST /v1/admin/deleted-accounts/delete-again` deletes every `back` one again (no email, nothing sent to Apple or RevenueCat, written to the audit log). This works because each deletion leaves a note in R2 under `deleted-accounts/` (only the account id and the time), kept `APP_DELETED_ACCOUNTS_KEEP_DAYS` (30), longer than the oldest backup (27 days).
5. Run the smoke test (above) and check `GET /v1/health/ready`.

**Restore one part** (one trip, or one person's trips), production stays live:

1. PostGIS → **Backups** → the backup's **⋮** → **Restore into new service**. Railway stages a copy named like `PostGIS-restored-20261224-0930`, with no public address. **Deploy** it. Production is not touched.
2. On the production **api**: add `RESTORE_DATABASE_URL` = `${{PostGIS-restored-20261224-0930.DATABASE_URL}}` (the copy's exact service name, case-sensitive), deploy.
3. With an admin token: `POST /v1/admin/restore/trips/{tripId}` for one trip, or `POST /v1/admin/restore/users/{userId}/trips` for every trip a person owned. The first call is a **dry run** (it only says what it would copy). Send `{"dryRun": false}` to copy. It copies only trips that are gone, with their days, stops, the places they use, members, comments, likes and saves. People who deleted their account are always left out, and so are their trips. **Photos don't come back**: their files are removed from R2 at once on deletion (Shahin, 2026-12-24). Each restore is written to the audit log.
4. Answers 503 `SERVICE_UNAVAILABLE` with `details.reason`: `not_set` (step 2 missing), `unreachable` (wrong name, or the copy isn't deployed), `older_tables` (the backup is older than the last migration: run `npx prisma migrate deploy` against the copy, or ask Claude).
5. Remove `RESTORE_DATABASE_URL` from the api, then delete the copy service and its volume: it costs money and holds personal data.

---

## 12a. Texts and languages

**English is the source of every wording** (Shahin, 2026-12-26). Every other language is a translation of the English text, changed
in the same PR as the English one. Launch languages: all 24 official EU languages (Shahin, 2026-12-26). The app follows the
phone's language by default, and Settings has a language picker that overrides it; the server answers in the app's language.

### Where the texts live

| What                                                                     | Where                                                                                                                                                                                                | Picked by                                                                                        |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| App screens                                                              | app repo, `*/src/commonMain/composeResources/values*/strings.xml` (one file per module and language; `values/` is English) and `androidApp/src/main/res/values*/strings.xml` (notification channels) | the app's language                                                                               |
| Server texts (errors, push, email, Pro and star screens, limits, export) | this repo, `i18n/<language>/<topic>.json`                                                                                                                                                            | `Accept-Language` on requests; for push and email the phone's, then the account's saved language |
| Website and legal pages                                                  | `pindover-site`, `public/<page>/` (English) and `public/<language>/<page>/`                                                                                                                          | the footer's language switcher                                                                   |
| Which legal page the app opens                                           | `legal_documents` rows, one per document, version and language                                                                                                                                       | the app's language, else English                                                                 |
| Store listings                                                           | Play Console and App Store Connect, per language                                                                                                                                                     | the store                                                                                        |

The code never holds user-facing text, only keys (`errors.TRIP_DAYS_LOCKED`, `Res.string.settings_title`).

### Changing a text

1. Change the English text, then every language in the same PR (never English alone).
2. Run the checks: in the app repo `python3 scripts/check_strings.py`; here `npm test -- translations`. CI runs both and fails
   on a language missing a text, a placeholder that differs from English (`%1$s`, `{count}`), a missing plural form the language
   needs, or a typo: spaces at either end, a double space, a stray slash (`Trip /`), a space before `,` `.` `!` `?` `:`
   (French uses a narrow no-break space there), a semicolon (Greek is exempt, it's their question mark), a word written twice (where a language really doubles a word, like Irish
   "do do", reword it), `..`, an empty text.
3. Regenerate the catalog (below).

Brand names and anything marked `translatable="false"` (the app name) stay as they are.

### The texts catalog

One page with every app and server text: where it shows (module or server topic), its key, the English text and one language
beside it (pick it at the top), with search, a filter by place and "Only missing or outdated". **Red** = missing in that
language, **yellow** = the translation's line is older in git than its English line (English changed since: check it).

```sh
node scripts/texts-catalog.mjs ../tripingly /mnt/project-files/texts/catalog.html
```

Run it from this repo with the app repo next to it. The copy in the project files is `texts/catalog.html`.

### The website's languages

The site (`pindover-site`) has every page in the 24 languages: English at the root (`/terms/`), the others under
`/<code>/` (`/fr/terms/`). The footer has one language button that opens a list. Terms and Privacy translations start with a
note that the English version applies. Translations use the app's address form (du, vous...), quote marks and words
(for example "Spot by").

```sh
python3 tools/languages.py          # writes hreflang links and the language button into every page
python3 tools/languages.py --check  # each translation must have the same headings, lists, links and tables as English
```

To change a site text: change the English page, then the same place in all 23 translations, run both commands (the check must
print "All translations match English") and push to `main`, which goes live. A new legal date goes on every language.

### Adding a language later

App: a `values-<code>/strings.xml` in every module that has a `values/strings.xml`, and the language in the Settings picker
list and the platform language lists (Android `locales_config.xml`, iOS `CFBundleLocalizations`). Server: the code in
`SUPPORTED_LANGUAGES` and its fallback in `src/common/i18n/i18n.config.ts`, and `i18n/<code>/` with every topic file. Site: the
pages under `public/<code>/` and the switcher entry, then a `legal_documents` row per document for that language (section 7 of
`docs/deploy/railway-staging.md` shows the insert). Store listings by hand.

## 13. Troubleshooting

| You see                                                                                | Means                                                                                                                         | Do                                                                                                                  |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| api deploy fails its health check: `Readiness check "migrations" failed: pending …`    | The pre-deploy command didn't run the migrations                                                                              | api → Settings → Deploy → Pre-deploy Command `npx prisma migrate deploy`, redeploy                                  |
| A service crashes at boot with `Invalid environment configuration` and a variable name | A value is missing, malformed or out of range                                                                                 | Fix that variable (section 5)                                                                                       |
| A variable shows as set but the service acts as if it isn't                            | Railway kept an old value                                                                                                     | Delete the variable, add it again, deploy                                                                           |
| Photos stay "processing"                                                               | The worker is down or runs the api's start command                                                                            | worker → Settings → start command `node dist/main.worker.js`; its log must not show `Mapped {/v1/…}` lines          |
| A photo slides a little when it opens from its tile                                    | It has no `thumbCrop` yet, so the app lined it up by the middle                                                               | Worker logs, search `Thumb crop`; the SQL in section 7 shows how many are left; redeploy the worker to run it again |
| No `Thumb crop` lines in the worker logs at all                                        | The worker has no R2 variables (`Storage is off` at start), or you're reading an old deploy                                   | Set the R2 variables on the worker; open the active deployment's logs                                               |
| `Thumb crop backfill failed: … no tries left`                                          | Every try failed, the reason is in the line                                                                                   | Fix the reason (often R2 or the database), then redeploy the worker                                                 |
| No pushes at all                                                                       | `FIREBASE_SERVICE_ACCOUNT_JSON` unset or wrong, or the phone has push off                                                     | worker logs; in the app, Settings → Notifications                                                                   |
| Pro doesn't turn on after buying                                                       | Webhook refused                                                                                                               | Section 9                                                                                                           |
| Routes are straight lines                                                              | The free openrouteservice answers them and has no `ORS_API_KEY`, or today's quota is used up                                  | api logs; quotas reset at 00:00 UTC                                                                                 |
| Tram button dimmed everywhere                                                          | `TRANSIT_ENABLED` off, or `transit` unhealthy                                                                                 | api variable; transit → logs                                                                                        |
| Public transport routes are slow or fail now and then                                  | `transit` is cold: `TRANSIT_WARM_ENABLED` off, or its memory was taken back                                                   | Section 7, "Public transport stays warm" (log lines)                                                                |
| transit-builder **Crashed**                                                            | A source silent for more than `TRANSIT_STALE_DAYS` days, a refused login, or the build failed; the live service is unaffected | Section 7 (log lines); Run now to retry                                                                             |
| ors-builder **Crashed**                                                                | The whole run ended, usually out of memory; finished countries are safe, the next run goes on                                 | Metrics → Memory; raise its memory limit. `docs/deploy/own-ors.md`, "When a country fails"                          |
| A country has no map of ours                                                           | Its build failed and was skipped; it is tried again after `OWN_ORS_RETRY_DAYS`                                                | ors-builder's logs, search `Failed:`; `docs/deploy/own-ors.md`, "When a country fails"                              |
| No places on the map                                                                   | No import has run (`OSM_IMPORT_ENABLED` unset on the worker), or `OSM_PINS_ENABLED=false`                                     | Set it, watch for `OSM import of … succeeded`                                                                       |
| `fetch failed: redirect count exceeded` in an OSM import                               | Geofabrik is turning us away after many downloads                                                                             | Stop retries, wait a few hours, run once by hand                                                                    |
| `fetch failed: ECONNREFUSED` from Geofabrik (OSM import or transit builder)            | Geofabrik refuses Railway's servers                                                                                           | Nothing: the run takes the OSM France mirror (`OSM_EXTRACT_FALLBACK_URL`)                                           |
| Brand stores show round pins                                                           | No logo yet, brand not in `BRAND_LOGOS_SHOWN`, or logos off                                                                   | `docs/deploy/railway-staging.md` section 10                                                                         |
| The worker is OOM-killed during an import                                              | Less than 4 GB memory                                                                                                         | worker → Settings → Resource limits                                                                                 |
| Postgres stops accepting writes                                                        | The 5 GB volume is full                                                                                                       | Measure (section 11); remove a region's places or move to Pro                                                       |
| Dev sign-in answers 404                                                                | `DEV_AUTH_ENABLED` off or the secret doesn't match                                                                            | api variables                                                                                                       |
| An app shows an old behaviour after a variable change                                  | The app reads `app-config` only at start                                                                                      | Close and reopen the app                                                                                            |

---

## 14. The apps

**Build values** live in the client repo's untracked `local.properties` (never committed; a Gradle `-P` property of
the same name works in CI):

| Key                                                                                                         | What                                                                                                                        | Without it                                  |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `MAPS_API_KEY`, `MAPS_API_KEY_IOS`                                                                          | Google Maps SDK keys (restrict to the app's package and SHA-1 / bundle id before release)                                   | the map stays blank                         |
| `pindover.googleWebClientId`                                                                                | The backend's Google web client id (not secret)                                                                             | no Google sign-in                           |
| `pindover.devAuthSecret`                                                                                    | Staging's developer sign-in secret (debug builds)                                                                           | no developer sign-in                        |
| `firebase.projectId`, `firebase.senderId`, `firebase.ios.appId`, `firebase.ios.apiKey`                      | iOS Firebase app values (from `GoogleService-Info.plist`, which stays out of the repo)                                      | no push on iOS                              |
| The file `androidApp/google-services.json` (not a key; Firebase console, project settings, the Android app) | Starts Firebase on Android and lets release builds upload the file that keeps crash reports readable; stays out of the repo | no push and no crash reports on Android     |
| `revenuecat.androidKey`, `revenuecat.iosKey`                                                                | RevenueCat public keys (`test_…` for the Test Store now)                                                                    | the paywall says purchases aren't available |

**Which server:** `-Pbuildkonfig.flavor=local|staging|production` (default staging). Production has no address
until the domain exists.

**Builds:** Android `./gradlew :androidApp:assembleDebug`; iOS from Xcode (it builds the shared framework). CI builds
both and runs every test on each PR; a PR is ready when CI is green. Release builds, signing and store uploads follow
the client's `release-checklist` skill (needs the store accounts).

**Debug vs release:** debug builds log HTTP calls in full and show developer sign-in; release builds log neither
tokens, emails, birth dates, locations nor signed photo links.

---

## 15. Before production

Production is a second Railway environment with its own database, Redis, bucket, Firebase project and keys. Before it
goes live (tracked in the release checklist):

- Set `DEPLOY_ENV=production`; leave `DEV_AUTH_ENABLED` and `DEV_ACCOUNTS_PRO` off (the api refuses them anyway).
- Spot limits back from staging's testing values: `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` 7 (Shahin set 0 on staging, 2026-11-30, so testers can share many spots in their first week), `APP_SPOT_MAP_CAP` 20 on the api, `APP_SPOT_PUSH_COOLDOWN_DAYS` 14 on the worker. Staging goes back to these too when it is reset after the release.
- Domain: `APP_LINK_BASE_URL`, app links, the invite page, Resend's sending domain.
- Apple: Developer Program, Sign in with Apple (`APPLE_*`), the APNs key in Firebase.
- RevenueCat: real App Store and Play products, production public keys in the apps.
- Our own Photon (`PHOTON_BASE_URL`) and a decision on Hobby vs Pro (section 11).
- Brand logos only after the legal review; legal texts reviewed by the lawyer and published.
- Measure every cost and replace the estimates in section 11.
- Walk through every key in section 5 one by one for the production environment.
- **Production starts empty** (Shahin, 2026-11-29): no user data (accounts, trips, spots, photos, flames) moves from
  staging. The api's pre-deploy runs every migration on the empty database. Then load the shared data again: the OSM
  import for each region (with QRank), the worker's Commons place-image sync, brand logos (re-upload, or copy the
  `brands` rows and their R2 files), transit builds, and the legal documents. No tester seeds.
- **Staging is reset after that** (Shahin, 2026-11-29): its user data (accounts, trips and stops, photos, comments,
  likes and flames, follows, notifications, reports) goes with its R2 files, its shared data (OSM places, Commons
  images, brands, transit, legal documents) stays, so staging stays as close to production as possible. A staging-only
  script, built at the release, runs the full account deletion for every account; then the tester seeds.
