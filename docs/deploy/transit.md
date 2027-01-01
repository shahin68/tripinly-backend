# Public transport routes on Railway (transit + transit-builder)

Two extra services in the same Railway project and environment, built from `docker/transit.Dockerfile`. Neither needs a volume, a database or GitHub Actions. Background: `docs/knowledge/10-maps-places-routing.md`, "Public transport".

| Service           | What it does                                                                                            | RAM (Vienna)               | Runs        |
| ----------------- | ------------------------------------------------------------------------------------------------------- | -------------------------- | ----------- |
| `transit`         | Downloads the newest MOTIS package from R2 and answers routes on the private network                    | ~300 MB                    | always      |
| `transit-builder` | Checks the timetables daily; when one changed, builds a new package, uploads it and redeploys `transit` | ~1.5 GB for about a minute | cron, daily |

## 1. transit-builder (first, so a package exists)

1. **New service → GitHub repo** `tripinly-backend`, name it `transit-builder`.
2. **Settings → Build:** Dockerfile path `docker/transit.Dockerfile`.
3. **Settings → Deploy:** custom start command `node dist/scripts/transit-build.js`; **Cron schedule** `17 4 * * *` (daily; any hour works, the live service is never touched while building). Restart policy: never.
4. **Variables:**

| Variable                                                                 | Value                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRANSIT_REGIONS`                                                        | `vienna` (shared variable, also used by the api)                                                                                                                                                                                                     |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | references to the shared R2 variables                                                                                                                                                                                                                |
| `TRANSIT_SERVICE_ID`                                                     | `${{transit.RAILWAY_SERVICE_ID}}` (add after step 2 creates `transit`)                                                                                                                                                                               |
| `RAILWAY_API_TOKEN`                                                      | a **project token** for this environment (Project settings → Tokens). Secret; without it the builder still builds and logs "redeploy the transit service by hand"                                                                                    |
| `MVO_USERNAME`, `MVO_PASSWORD`                                           | only for `austria`: the login at [data.mobilitaetsverbuende.at](https://data.mobilitaetsverbuende.at) (secret). Register there once by hand, confirm the email and accept the licence on each data set the `austria` recipe names (9 GTFS data sets) |
| `TRANSIT_STALE_DAYS`                                                     | `7` (default 7, 1–60): how many days a timetable's source may stay silent before a run fails                                                                                                                                                         |

5. Run it once by hand (**Deploy** / "Run now"). The log ends with `Uploaded transit/packages/…` (about 2 minutes: the Austria extract download is most of it).

## 2. transit

1. **New service → GitHub repo** `tripinly-backend`, name it exactly `transit` (the api finds it at `transit.railway.internal`).
2. **Settings → Build:** Dockerfile path `docker/transit.Dockerfile` (start command is the image's default, `node dist/scripts/transit-serve.js`).
3. **Settings → Deploy:** healthcheck path `/api/v1/health` (503 until MOTIS is ready and warm, so a redeploy switches over without downtime). No public domain.
4. **Variables:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (references), `PORT=8080`, and the warm-up (Shahin, 2026-12-30; how it works and its log lines: cookbook section 7):

| Variable                     | Default | Range        | What it does                                                                                                                                                                                                                                            |
| ---------------------------- | ------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRANSIT_WARM_ENABLED`       | `false` | true / false | Keeps the data in memory by itself, so first routes are fast. Costs the RAM of what routes use. Off on staging and, since 2026-12-31, on production, where Serverless is on too until launch (bring both back: cookbook, "Public transport stays warm") |
| `TRANSIT_WARM_CHECK_MINUTES` | 5       | 1–60         | How often it looks whether the data is still in memory, and the shortest time between two warm-ups                                                                                                                                                      |
| `TRANSIT_WARM_KEEP_PERCENT`  | 80      | 10–95        | It warms up again when less than this share of the memory after the last warm-up is left                                                                                                                                                                |
| `TRANSIT_WARM_SLOW_MS`       | 2000    | 500–10000    | A route slower than this that read from the disk starts a warm-up too                                                                                                                                                                                   |
| `TRANSIT_WARM_START_SECONDS` | 60      | 0–180        | How long a restart may wait for its first warm-up before it takes routes                                                                                                                                                                                |

## 3. api

| Variable                | Default                                | Range                  | Set                                                                         |
| ----------------------- | -------------------------------------- | ---------------------- | --------------------------------------------------------------------------- |
| `TRANSIT_ENABLED`       | `false`                                | true/false             | `true` once `transit` is healthy; off, the tram button is dimmed everywhere |
| `TRANSIT_REGIONS`       | `vienna`                               | city ids with a recipe | shared variable                                                             |
| `TRANSIT_BASE_URL`      | `http://transit.railway.internal:8080` | http(s) URL            | leave unset                                                                 |
| `TRANSIT_TIMEOUT_MS`    | 6000                                   | 1000–30000             | leave unset                                                                 |
| `TRANSIT_CACHE_SECONDS` | 600                                    | 60–3600                | leave unset                                                                 |
| `TRANSIT_DAILY_QUOTA`   | 20000                                  | 100–1000000            | leave unset                                                                 |

Smoke test after the api redeploys: `GET /v1/app-config` lists `transitAreas: [{ id: "vienna", … }]`, and in the app the tram button routes Leopold Museum → Café Sacher by U2.

## All of Austria (`austria`, Shahin 2026-12-16)

The `austria` recipe takes the timetables of the Mobilitätsverbünde Österreich data platform: railways (ÖBB, WESTbahn, GYSEV, Montafonerbahn) plus the regional authorities (VOR with Vienna's own lines, Upper Austria, Linz AG, Salzburg, Styria, Tyrol, Vorarlberg, Carinthia), which leave the railways out. Free licence with commercial use; credit "Datenquelle: Mobilitätsverbünde Österreich OG – data.mobilitaetsverbuende.at" (sent with every route); MVO asks apps to email services@mobilitaetsverbuende.at once with where the app is.

1. Register at data.mobilitaetsverbuende.at, confirm the email, accept the licence on the 9 data sets.
2. `MVO_USERNAME`, `MVO_PASSWORD` on **transit-builder**.
3. `TRANSIT_REGIONS=austria` on **transit-builder**, Run now (it signs in, downloads the two newest timetable years of each data set, builds Austria, redeploys `transit`). Watch the builder's and then the transit service's memory in Metrics: not measured yet (all of Austria's streets, about ten times Vienna's).
4. `TRANSIT_REGIONS=austria` on the **api** (and `transit`).

The builder rebuilds when a data set shows a new version (the platform updates the current year's file); a renamed data set stops the run with the list of names there are, so the recipe can be fixed. `TRANSIT_REGIONS=vienna` brings back the Vienna-only setup.

## Adding a city

1. A PR adds its recipe to `src/modules/routing/transit/transit-regions.ts` (feeds, licence, credit, covered box, Geofabrik extract, warm-up towns), merged.
2. Add the id to `TRANSIT_REGIONS` on **transit-builder only** (e.g. `vienna,paris`) and run it: it sees the cities changed, builds both and redeploys `transit`.
3. Then the same value on the **api** (or the shared variable): the apps get the new area at their next start, no app update.

Taking a city out works the same way in reverse (api first).

## When a timetable's source is down

The builder keeps its own copy of every timetable file in R2 (`transit/feeds/`, listed in `transit/feeds.json`; Shahin, 2026-12-30). A source that doesn't answer (three tries, then a network error, a timeout, a 5xx or something that isn't a whole zip file) keeps its last copy, the other sources still update, and the run ends normally. The log says `… keeping the last copy of austria:rail` and `No answer for …: kept what we had`. After the first source that is down, the rest of the run tries each request only once, so it doesn't wait for every file.

The run fails only when a source hasn't answered for more than `TRANSIT_STALE_DAYS` days, or at once for what we have to fix ourselves: a refused login, a renamed data set. A timetable that was never copied can't be built from: the live package stays, and its age counts instead.

## When the builder fails

A failed run shows as **Crashed** on `transit-builder`; the live `transit` service keeps serving its package. Each download (timetables, the MVO sign-in and data set list since 2026-12-29, the Geofabrik extract) is tried three times, 1 and 5 minutes apart, after a network error or a 5xx answer; the log names the file and the reason, e.g. `failed: Download of https://download.geofabrik.de/europe/austria-latest.osm.pbf failed: fetch failed: ECONNRESET read ECONNRESET`. When Geofabrik fails even once (e.g. `ECONNREFUSED`: it refused Railway's servers on 2026-11-30/12-01), the streets come from the OSM France mirror instead (`OSM_EXTRACT_FALLBACK_URL`, default `https://download.openstreetmap.fr/extracts`, empty turns it off), with the same retries; the log says `<reason>; trying <mirror> instead`. The timetable copies are kept, the package isn't, so the next daily run builds again; "Run now" does it at once. A MOTIS import that refuses a feed also stops before the upload.

## Rollback

R2 keeps the live package and the one before (`transit/packages/`). To go back, edit `transit/current.json` in the R2 bucket so `package` names the older file, then redeploy `transit`.
