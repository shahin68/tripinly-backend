# Our own openrouteservice on Railway (ors + ors-builder)

Walk, bike and car routes and the times behind Best order, from our own copy of openrouteservice, country by country
(Shahin, 2027-01-02, story log #592, #594). What we measured and learned: `docs/own-ors/README.md`. HeiGIT's free openrouteservice stays and takes every route ours can't answer.

Two services in the same Railway project and environment, built from `docker/ors.Dockerfile`, without a database:

| Service       | What it does                                                                                                           | Memory                       | Disk                      | Runs                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------- | ---------------------------------- |
| `ors-builder` | Looks once a day whether a country's map is due (every 3 months), builds it, tries routes between towns, puts it in R2 | about 5 GB for about an hour | none (scratch space only) | cron, daily, usually a few seconds |
| `ors`         | Loads the newest maps from R2 onto its volume and answers on the private network                                       | 2 GB, the ceiling we set     | volume at `/data`, 10 GB  | sleeps when unused (Serverless)    |

## How a route finds its server

1. No map of ours holds every stop: the free openrouteservice, as always. This doesn't wake `ors`.
2. `ors` asleep or starting (no answer within `OWN_ORS_READY_MS`): the free one. The question wakes ours for the next route.
3. Ours answers. Our map ends 50 km past the border, so a way outside it could be faster (Salzburg to Innsbruck goes
   over Germany). **Border check:** could anyone drive straight from one stop to the edge of the map and straight on to
   the next stop at `OWN_ORS_TOP_SPEED_KMH` in less time than our answer? If not, ours is surely the fastest and is
   used. If so, the free one decides. Every two stops are checked, for Best order too. Walking is checked with 6 km/h,
   cycling with 30.
4. Ours finds no way, is too slow (`OWN_ORS_TIMEOUT_MS`) or is down: the free one.

Where maps overlap, the one that goes on farthest around the stops answers.

## 1. ors-builder (first, so a map exists)

1. **New service → GitHub repo** `tripinly-backend`, name it `ors-builder` (production: `pindover-ors-builder`).
2. **Settings → Build:** Dockerfile path `docker/ors.Dockerfile`.
3. **Settings → Deploy:** custom start command `node dist/scripts/ors-build.js`; **Cron schedule** `47 1 * * *`
   (production) or `47 2 * * *` (staging); restart policy: never.
4. **Variables**, all of them on both environments:

| Variable                    | Value                               | Range           | What it does                                                                                                     |
| --------------------------- | ----------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `R2_*` (the five)           | references to the shared variables  |                 | Where maps and heights are kept                                                                                  |
| `OWN_ORS_COUNTRIES`         | `europe/austria`                    | comma-separated | The countries with our own map, as on the mirror. One path each, never a continent                               |
| `OWN_ORS_STRIP_KM`          | `50`                                | 0–300           | How far each map goes past the border. More: fewer routes go to the free service, bigger maps. A change rebuilds |
| `OWN_ORS_MAP_MAX_AGE_DAYS`  | `90`                                | 1–365           | A country gets a new map once its last one is this old                                                           |
| `OWN_ORS_RETRY_DAYS`        | `3`                                 | 0–90            | A country whose build failed gets another try after this many days. `0`: in every run                            |
| `OWN_ORS_BUILD_MAX_MINUTES` | `180`                               | 10–600          | Per country: a build that takes longer is stopped, the old map stays                                             |
| `OWN_ORS_BUILD_HEAP_MB`     | `3000`                              | 1000–64000      | openrouteservice's memory while building. A bigger country needs more                                            |
| `OWN_ORS_SOURCE_URL`        | `https://download.openstreetmap.fr` | URL             | The mirror: `/polygons/<country>.poly` and `/extracts/<continent>-latest.osm.pbf`                                |

5. **Run now** once. About an hour for Austria. The log ends with `europe/austria: uploaded ors/maps/…` and
   `1 of 1 countries have a map`.

## 2. ors

1. **New service → GitHub repo** `tripinly-backend`, name it `ors` (production: `pindover-ors`): the api finds it by this name.
2. **Settings → Build:** Dockerfile path `docker/ors.Dockerfile` (the image's start command is right).
3. **Volume:** mount path `/data`, 10 GB.
4. **Settings → Deploy:** healthcheck path `/health`; **Serverless** on; **Replica Limits** →
   memory 2 GB (Railway bills the recently read pieces of the maps that stay in free memory; with the ceiling routes
   were as fast). No public domain.
5. **Variables**, all of them on both environments:

| Variable           | Value                              | Range     | What it does                                                                                    |
| ------------------ | ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------- |
| `R2_*` (the five)  | references to the shared variables |           | Where the maps come from                                                                        |
| `PORT`             | `8080`                             |           | Keep 8080: the api calls that port                                                              |
| `OWN_ORS_WORK_DIR` | `/data`                            | a folder  | Where the volume is mounted                                                                     |
| `OWN_ORS_HEAP_MB`  | `1000`                             | 300–32000 | openrouteservice's own memory; the maps come on top as file cache. Raise it with more countries |

Before that it asks itself a few long routes in each country (at most 10 s, the rest behind the first travellers'), so the
first one doesn't wait for Java and the big roads. It is ready when its log says `Ready after … s: europe/austria of …`.

## 3. api (last: this switches it on)

| Variable                | Value                                                                                      | Range      | What it does                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------- |
| `OWN_ORS_BASE_URL`      | `http://ors.railway.internal:8080`, production `http://pindover-ors.railway.internal:8080` | URL        | Where `ors` is                                                                                |
| `OWN_ORS_READY_MS`      | `500`                                                                                      | 100–3000   | How long to wait to hear whether it is awake                                                  |
| `OWN_ORS_TIMEOUT_MS`    | `4000`                                                                                     | 1000–10000 | How long a route or best order may take there                                                 |
| `OWN_ORS_TOP_SPEED_KMH` | `110`                                                                                      | 80–200     | The border check for cars. Higher is stricter: more routes go to the free service             |
| `OWN_ORS_ENABLED`       | `true`                                                                                     | true/false | The switch. `false`: every route from the free service, as before. The apps see no difference |

Keep every `ORS_*` variable: they are the free service behind it.

## Another country

Add it to `OWN_ORS_COUNTRIES` on **ors-builder**, e.g. `europe/austria,europe/slovakia`, and press Run now (or wait for
the night). `ors` and the api learn about it by themselves: `ors` looks for new maps at every start and every 6 hours
(redeploy it to have them at once). First make room: the volume holds each country's map (Austria 2.5 GB unpacked) and,
while a new one comes in, the old, the packed and the new one of that country. A volume grows up to 1 TB on the Pro plan and can't shrink. Taking a country off the list removes its
map. One country at a time, never a continent in one build (that is where Valhalla got stuck, story log #587).

Names are the folders on `https://download.openstreetmap.fr/polygons/`. Heights are only tested up to 60° north, where
the height format openrouteservice reads ends: try Norway, Sweden, Finland and Iceland here first.

## What the builder does

1. The country's border from the mirror, widened by the strip (`docker/ors/strip.py`).
2. Reads the whole continent's file (Europe: 41 GB) straight through and keeps only the country: nothing of it is
   stored, and a broken connection goes on where it stopped.
3. Keeps only streets, ferries and platforms and puts neighbours next to each other (`docker/ors/sort.py`):
   openrouteservice stores crossings and roads in the order of its file, and in OpenStreetMap's own order
   they lie all over the disk: unsorted, the first walking route read 178 MB from Railway's slow volume, sorted 32 MB.
4. Heights: 1° tiles from AWS's open terrain tiles, kept in our R2 (`ors/heights/`) from the first time on.
5. openrouteservice builds car, walk and bike.
6. Routes between up to 100 neighbouring towns, each way of travel: more than 20% without a way and the map is thrown away.
7. Packs, uploads, and only then names it in `ors/current.json`. The map before stays in R2 for a rollback.

## When a country fails

It is skipped and the others go on. Its old map, if it has one, goes on answering, otherwise the free openrouteservice
does. The run ends green and lists what failed last: `Failed: europe/… on …: why`. The same list is in R2,
`ors/current.json`, under `failed`. Look for `Failed:` in the builder's logs to find them all.

- It is tried again after `OWN_ORS_RETRY_DAYS`, after all countries that haven't failed.
- To try at once: change what was wrong (`OWN_ORS_BUILD_HEAP_MB`, `OWN_ORS_BUILD_MAX_MINUTES`, the strip) and press Run
  now. A changed setting counts as a new chance. Or set `OWN_ORS_RETRY_DAYS=0` for that run.
- `the run was stopped in the middle, maybe out of memory`: the whole builder ended, by a new deployment or because its
  memory ran out. The next run tries again, last in the row, so it never blocks the others. Twice in a row, and it waits
  `OWN_ORS_RETRY_DAYS` too. Every country finished
  before is safe in R2.

A long first run over many countries may take days: Railway starts no second one while it runs. To stop building, take
the cron schedule off `ors-builder`; `ors` goes on with the maps it has.

## Log lines

| Line                                                                                            | Where       | Means                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------- |
| `europe/austria: the map of … is new enough`                                                    | ors-builder | Nothing to do today. Normal                                                                               |
| `europe/austria: building, the map is 90 days old`                                              | ors-builder | A build starts, about an hour                                                                             |
| `driving-car: 100 routes tested, 1 without a way`                                               | ors-builder | Fine: one town centre closed to cars                                                                      |
| `europe/austria: no new map, the old one stays: …` (without an old one: `skipped`)              | ors-builder | The reason is in the line. See "When a country fails"                                                     |
| `europe/austria: skipped, it failed on …: …`                                                    | ors-builder | Not yet time for another try                                                                              |
| `12 of 14 countries have a map`, then `Failed: …` lines                                         | ors-builder | The end of every run: what is missing and why                                                             |
| `Ready after 6.0 s: europe/austria of …`                                                        | ors         | It answers                                                                                                |
| `No map in storage yet: run the ors-builder service once`                                       | ors         | The builder hasn't finished its first map                                                                 |
| `No new maps: …`, then `Ready after …`                                                          | ors         | The new maps didn't run, the old ones answer on. Usually too little memory: raise `OWN_ORS_HEAP_MB`       |
| `The new maps did not run before; the old ones stay`                                            | ors         | It tries the same maps again only after a redeploy or a change of its variables                           |
| `Our own openrouteservice takes a walking route in 412 ms (8 of 12 today)`                      | api         | Ours answered, and how long it took. "8 of 12": how many of today's new routes in our countries ours took |
| `The free openrouteservice takes a driving route, ours: was asleep or starting (3 of 40 today)` | api         | Normal with Serverless. "3 of 40": how many of today's routes in our countries went to the free one       |
| `… ours: a way outside its map may be faster …`                                                 | api         | The border check. Often: widen `OWN_ORS_STRIP_KM`                                                         |
| `… ours: failed (TimeoutError) after 4001 ms …`, `… answered 500 …`                             | api         | Often: look at `ors` → Metrics → Memory and its logs                                                      |

## Rollback

- At once: `OWN_ORS_ENABLED=false` on the api. Nothing else to do.
- A bad map: in R2, set `map`, `sizeBytes` and `builtAt` of the country in `ors/current.json` to the file before
  (`ors/maps/<country>/`), then redeploy `ors`.

## A new version of openrouteservice

It reads only its own maps. Change the image in `docker/ors.Dockerfile` and `MAP_VERSION` in
`src/modules/routing/own-ors/own-ors-map.ts` together (also when a build setting in `own-ors-server.ts` or `docker/ors/sort.py` changes). After
the merge run `ors-builder` at once: until its maps are there, the free openrouteservice takes every route.
