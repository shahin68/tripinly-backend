# Walk, bike and car routes on Railway (valhalla + valhalla-builder)

Our own route server for all of Europe (Shahin, 2026-12-31). The api asks Valhalla first. openrouteservice takes over
whenever Valhalla is asleep, starting, slow, down or finds no way, so a route never waits for it to wake up. The apps
notice nothing.

Two services in the same Railway project and environment, both from `docker/valhalla.Dockerfile`, each with its own volume:

| Service            | What it does                                                                                                 | Runs                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `valhalla-builder` | Downloads Europe's streets, builds one map of them, tests it with real routes and uploads it to R2           | cron, weekly; builds about monthly   |
| `valhalla`         | Copies the newest map from R2 to its volume and answers on the private network (`valhalla.railway.internal`) | while people ask for routes (sleeps) |

Expected sizes, **estimates from Austria and Germany until the first Europe build ran**:

|        | valhalla                                                         | valhalla-builder                                                                                                                                            |
| ------ | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Volume | about 30 to 37 GB, up to 80 GB while a new map comes in: 100 GB  | 200 to 250 GB, emptied after                                                                                                                                |
| Memory | 0.5 to 2 GB awake. Set a limit of 2 GB, it reads from the volume | Germany, about a fifth of Europe, needed 4.7 GB at its peak with 4 threads (it ran out of a 4 GB limit). Expected 6 to 12 GB for Europe, 24 GB is the limit |
| Cost   | $6 to 8 a month asleep, up to $20 more awake                     | $5 to 10 per map                                                                                                                                            |

## 1. valhalla-builder (first, so a map exists)

1. **New service → GitHub repo** `tripinly-backend`, name it `valhalla-builder` (production: `pindover-valhalla-builder`).
2. **Settings → Build:** Dockerfile path `docker/valhalla.Dockerfile`.
3. **Settings → Deploy:** start command `node dist/scripts/valhalla-build.js`, **Cron schedule** `17 1 * * 0` on production,
   `17 1 * * 1` on staging. Restart policy: never. No healthcheck.
4. **A volume** mounted at `/data`, 250 GB.
5. **Variables,** on staging and production alike:

| Variable                    | Set                                                                               | Range                                      |
| --------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------ |
| the five `R2_*`             | references to the shared variables                                                |                                            |
| `VALHALLA_WORK_DIR`         | `/data`                                                                           | the volume's mount path                    |
| `VALHALLA_REGIONS`          | `europe,africa/canary-islands`                                                    | Geofabrik regions                          |
| `VALHALLA_MAP_MAX_AGE_DAYS` | `30`                                                                              | 1–365                                      |
| `VALHALLA_BUILD_THREADS`    | `4`                                                                               | 1–32, more is faster and needs more memory |
| `GEOFABRIK_BASE_URL`        | `https://download.geofabrik.de` (a reference to the shared variable)              | URL                                        |
| `OSM_EXTRACT_FALLBACK_URL`  | `https://download.openstreetmap.fr/extracts` (a reference to the shared variable) | URL, empty turns the mirror off            |

6. **Run now.** To prove the setup cheaply first, use `VALHALLA_REGIONS=europe/austria` for the first run (a few minutes),
   then Europe. The log ends with `Uploaded valhalla/maps/… (… MB)`; Valhalla
   takes it within 6 hours, or right after a restart.

## 2. valhalla

1. **New service → GitHub repo** `tripinly-backend`, name it `valhalla` (production: `pindover-valhalla`; the name is part of
   the api's `VALHALLA_BASE_URL`).
2. **Settings → Build:** Dockerfile path `docker/valhalla.Dockerfile`, no start command (the image's own is right).
3. **Settings → Deploy:** healthcheck path `/health`. **Serverless** on. No public domain.
4. **Settings → Scale:** memory limit 2 GB, one replica.
5. **A volume** mounted at `/data`, 100 GB.
6. **Variables,** on staging and production alike:

| Variable                      | Set                                | Range                                                                        |
| ----------------------------- | ---------------------------------- | ---------------------------------------------------------------------------- |
| the five `R2_*`               | references to the shared variables |                                                                              |
| `PORT`                        | `8080`                             | keep it, the api calls that port                                             |
| `VALHALLA_WORK_DIR`           | `/data`                            | the volume's mount path                                                      |
| `VALHALLA_THREADS`            | `2`                                | 1–16, routes calculated at the same time                                     |
| `VALHALLA_WARM_ENABLED`       | `false`                            | true / false, the warm-up switch: off, people's routes wake it               |
| `VALHALLA_WARM_CHECK_MINUTES` | `5`                                | 1–60, how often it looks whether its data is still in memory                 |
| `VALHALLA_WARM_KEEP_PERCENT`  | `80`                               | 10–95, it warms up again when less of its memory than this is left           |
| `VALHALLA_WARM_SLOW_MS`       | `2000`                             | 500–10000, a route slower than this that read from the disk starts a warm-up |
| `VALHALLA_WARM_START_SECONDS` | `60`                               | 0–180, how long a start may wait for its first warm-up                       |

The last four do nothing while the switch is off. **To keep it warm one day:** `VALHALLA_WARM_ENABLED=true` and Serverless off.

`/health` is always 200, so a deploy never fails because a map is still coming in. Routes answer 503 until it is ready.

## 3. api

| Variable              | Set                                                                                 | Range                                                                    |
| --------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `VALHALLA_ENABLED`    | `false`, then `true` once `valhalla` logs that it is ready                          | true / false, the master switch                                          |
| `VALHALLA_BASE_URL`   | `http://valhalla.railway.internal:8080` (production: the name of its service there) | http(s) URL                                                              |
| `VALHALLA_READY_MS`   | `500`                                                                               | 100–3000, how long to wait to hear whether it is awake                   |
| `VALHALLA_TIMEOUT_MS` | `4000`                                                                              | 1000–10000, how long an answer may take before openrouteservice is asked |

Keep `ORS_API_KEY`, `ORS_BASE_URL` and the two `ORS_*_DAILY_QUOTA`: they are the fallback.

## What people get

| Valhalla is                          | The route comes from                                                                |
| ------------------------------------ | ----------------------------------------------------------------------------------- |
| awake                                | Valhalla                                                                            |
| asleep or starting                   | openrouteservice, at most half a second later. The question wakes Valhalla          |
| slow or down                         | openrouteservice after `VALHALLA_TIMEOUT_MS`                                        |
| awake, but finds no way              | Valhalla's second try (any well-connected road within 100 m), then openrouteservice |
| out, and openrouteservice failed too | "Routes aren't available right now", as before                                      |
| out, and today's quota is used up    | straight lines, as before                                                           |

Known limits: a best order of about 40 to 50 stops on foot takes Valhalla longer than 4 seconds, so openrouteservice does
those (500 a day). Travel times don't know hills.

## Watching it

- **The api** logs `openrouteservice takes a walking route: Valhalla was asleep or starting (120 of 300 today)`. When the first
  number comes near 2,000 (the free limit, staging and production together), keep Valhalla warm.
- **A new map** needs no redeploy: `valhalla` looks at every start and every 6 hours, downloads the new one next to the old
  one while it keeps answering, then switches (a few seconds,
  openrouteservice covers them). A new map that doesn't start or finds no route is thrown away, and the old one goes on.

## When something fails

| You see                                            | Do                                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The builder run is red                             | Nothing breaks: the live map stays. The reason is the log's last line, the next weekly run tries again |
| It was killed without a reason, or `out of memory` | `VALHALLA_BUILD_THREADS=2`, run again                                                                  |
| `No space left on device`                          | A bigger volume (right-click it → settings). It empties its work folder at the next start              |
| `The new map fails too many routes`                | The map is not uploaded. The log names each route it failed (`No way: …`)                              |
| Every route comes from openrouteservice            | `VALHALLA_ENABLED`, the service name in `VALHALLA_BASE_URL`, then valhalla's own log                   |

**Back to the map before:** edit `valhalla/current.json` in R2 so `map` (and `sizeBytes`) name the older file in
`valhalla/maps/`, then restart `valhalla`. **Off completely:** `VALHALLA_ENABLED=false` on the api.
