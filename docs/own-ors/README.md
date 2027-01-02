# Our own openrouteservice: what we built, what we learned, how to come back

Written 2027-01-02, the day it ran on staging with Austria (Shahin: "so we can one day come back and redo"). Read this
first if we ever host our own routes again. The click-by-click Railway setup, every variable and every log line are in
[`railway-setup.md`](railway-setup.md).

## In short

- **It works.** openrouteservice 10.2.0 with our own map of Austria answered walk, bike and car routes, most of them in
  under 0.1 s, without a daily limit, and the app needed no change.
- **Why we stopped:** the goal is the whole world. On Railway that doesn't fit our limits: a service's own disk ends at
  100 GB, the attached disk is too slow, memory costs $10 per GB a month. Nobody has the app yet and the free
  openrouteservice covers the world with 2,000 routes and 500 best orders a day.
- **What it needs:** a server with a **fast disk of its own** (NVMe). Memory matters much less than we thought, see
  lesson 2.
- **When to come back:** the api log says the daily quota of openrouteservice is used up, or the free service gets
  unreliable. About 400 Pro users with 5 new routes a day reach the limit (estimate).

## How it is built

`ors-builder` cuts a country out of the continent's OpenStreetMap file, with a strip past its border, builds the map,
tests 300 routes on it and puts it in R2. `ors` downloads the map and answers. The api asks ours first and the free
openrouteservice whenever ours can't answer: no map there, asleep, too slow, down, or a faster way may lie outside our
map (the border check). So a broken own server never breaks a route.

Shahin's two ideas made it possible: **country by country** instead of a continent at once (that is where Valhalla got
stuck), and the doubt about a fixed strip, which became the **border check per route**.

## The days

| When                | What happened                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 2026-12-31 to 01-01 | Valhalla for all of Europe in one build on Railway: unfinished after more than 19 hours, reverted (story log #587) |
| 2027-01-01          | Austria with openrouteservice tried in the workspace: works. Then again with a 50 km strip and hills               |
| 2027-01-02 00:08    | Go. Built behind the switch `OWN_ORS_ENABLED` (backend PR 236, story log #592)                                     |
| 09:36 to 10:25      | Set up on staging. Railway built the map in 38 minutes, `ors` was ready after 3.6 s                                |
| 10:33 to 11:10      | 4 of the first 12 routes took longer than 4 s, so the free service answered. Cause: the attached disk              |
| 11:06               | Keeping the whole map in memory rejected: about $1,200 a month for the world                                       |
| 11:12 to 11:49      | Disks measured, map moved to the container's own disk: no timeout anymore                                          |
| 11:39               | The api log names who answered each route and how fast (PR 237, story log #593)                                    |
| 12:04               | Memory ceiling of 2 GB: as fast as before, about $18 a month                                                       |
| 12:15               | Stopped: Austria is solved, the world is too much for Railway and for now (story log #594)                         |

## The numbers

**Map of Austria with a 50 km strip:** street file 2.0 GB, map 2.6 GB on disk, 1.4 GB packed.

**Building it:**

|                                         | Workspace (4 processors) | Railway    |
| --------------------------------------- | ------------------------ | ---------- |
| Cutting it out of Europe's file (41 GB) | 32.5 min                 | 5.3 min    |
| Heights                                 | 0.4 min                  | 1.2 min    |
| openrouteservice, car + walk + bike     | 21 min                   | 28.2 min   |
| Packing and uploading                   | 1.8 min                  | 2.9 min    |
| Together                                | 56 min                   | 38 min     |
| Test routes that found a way            | 300 of 300               | 300 of 300 |

openrouteservice took about 3.7 GB of memory for it.

**Railway's disks**, small random reads per second (4 KB, like a route makes):

|                           | One at a time    | 32 at once |
| ------------------------- | ---------------- | ---------- |
| Attached disk (volume)    | 1,278            | 3,202      |
| The container's own disk  | 7,044            | 89,876     |
| Workspace, for comparison | 30,000 to 36,000 | 60,000     |

**Answers on staging**, timed in the api, each route asked for the first time:

| Setup                                            | Routes | Went to the free service as too slow | Slowest from ours | Most       |
| ------------------------------------------------ | ------ | ------------------------------------ | ----------------- | ---------- |
| Map on the attached disk                         | 12     | 4                                    | over 4,000 ms     | not logged |
| Container's disk, map cleared from memory before | 10     | 0                                    | 426 ms            | 23–85 ms   |
| Container's disk, memory ceiling 2 GB            | 10     | 0                                    | 530 ms            | 22–89 ms   |

**In the workspace, 2 GB:** 20 people at once, 400 routes: median 77–123 ms. Best order of 50 stops: 0.5 s by car, 0.7 s
by bike, 1.7 s walking.

## What we learned

1. **The disk decides.** A route reads thousands of small pieces from all over the map. On Railway's attached disk the
   first route in a new area took over 4 s, on the container's own disk under 0.6 s.
2. **Memory is a nice-to-have.** The map stays on disk (`graphs_data_access: MMAP`) and the system keeps recently read
   pieces in free memory. Railway counts and bills that. A ceiling (**ors → Settings → Deploy → Replica Limits**, 2 GB)
   stops it, and the routes stayed as fast. Without one it climbed to 2.8 GB within 10 routes.
3. **The container's own disk is empty after every deploy**, and after a sleep too (expected, not tried). Then the map is
   downloaded again, under 2 minutes for Austria, and the free service answers meanwhile.
4. **Test with a cold map.** Right after a download the whole map is in memory and everything looks fast. Clear it first,
   see below.
5. **A country's map needs more than the country.** Salzburg to Innsbruck runs over Germany. With Austria alone it took
   3 h 47 by car, with the strip 2 h 09. What the strip doesn't cover, the border check hands to the free service.
6. **Pins away from a road:** `location_index_search_iterations: 40` when BUILDING, otherwise 22 of 50 random pins in
   the mountains had no route by car.
7. **Keep our own copy of the heights.** The build dies when a height file can't be fetched. They are in R2, `ors/heights/`.
8. **Walking ignores hills**, always 5 km/h. They only change cycling times.
9. **One build per country.** A build that fails costs one country one night, not weeks.

## Coming back

**The code** was taken out of `develop` on 2027-01-02, the free openrouteservice does every route again. It is all in
git, in two merges: `7a8c1f9` (PR 236) and `6415e56` (PR 237), both with the label `own-ors`. To bring it back, on a new
branch from `develop`, revert the two commits that took it out, the newer one first:

```sh
git log --oneline --grep "Revert PR 23"     # shows both
git revert <Revert PR 236> <Revert PR 237>
```

Only to look at it: `git show 6415e56:src/scripts/ors-build.ts`, or https://github.com/shahin68/tripinly-backend/tree/6415e56.
Then run all checks: the code around it will have moved on.

**On Railway (Austria or a few countries):** follow `railway-setup.md` with three changes that we found after writing it:

- no attached disk for `ors`, and `OWN_ORS_WORK_DIR=/tmp/maps`
- memory ceiling of 2 GB for `ors` (more countries: measure again)
- up to 100 GB of maps per service, and Railway has said that this may shrink

**On a rented server (Europe, the world):** the same Docker image, `docker/ors.Dockerfile`, runs anywhere. Builder and
server only need the R2 keys and their variables. What's missing and has to be made then:

- a way in for the api: today `ors` has no login, because Railway's network is private. Never put it on the internet
  without one
- updates, a restart after a crash, and an alert when it is down. The free service covers for it meanwhile

| Map             | Street files | Map on disk, estimate                  | Where                      |
| --------------- | ------------ | -------------------------------------- | -------------------------- |
| Austria + strip | 2.0 GB       | 2.6 GB, measured                       | Railway, about $18 a month |
| Europe          | 41 GB        | about 50 GB, more with strips          | a rented server            |
| The world       | about 97 GB  | about 120 GB, up to 200 GB with strips | a rented server            |

Twice that on disk, for new maps next to the old ones. Seen on 2027-01-02: Hetzner, used server with 64 GB memory and
2 × 512 GB NVMe, from €53 a month plus tax, no setup fee, paid by the hour. Check the prices again.

**In this order:**

1. Measure the server's disk first, with the script below. At least the numbers of Railway's container disk.
2. Austria, then a big country (Germany). **Nobody has built a country bigger than Austria with this yet**: memory and
   time of the build are the open question. openrouteservice's own docs name 128 GB per way of travel for the whole
   planet in one build, which is why we go country by country.
3. Compare about 100 routes with the free service: at least 95% within 5% of its time. **This check was still to do when
   we stopped.**
4. A week on staging, then production, then country by country. Norway, Sweden, Finland and Iceland last: heights are
   only tested up to 60° north.
5. Name the source of the height data on the licences page before production.

Other ways we saw: HeiGIT, the makers of openrouteservice, have ready-built maps of the whole world in a closed beta
(support@smartmobility.heigit.org). Worth asking first: it would save us all the building.

## Scripts

Both run inside the `ors` container (Railway: right-click the service → Copy SSH Command).

**Clear the map from memory**, for an honest test. It changes no file. Pieces that a route has just used can stay:

```sh
cat > /tmp/c.py <<'PY'
import os
def cached():
    try: return [int(l.split()[1]) // 10**6 for l in open("/sys/fs/cgroup/memory.stat") if l.startswith("file ")][0]
    except Exception: return "?"
before, size = cached(), 0
os.sync()
for folder, _, names in os.walk("/tmp/maps"):
    for name in names:
        f = os.open(os.path.join(folder, name), os.O_RDONLY)
        size += os.fstat(f).st_size
        os.posix_fadvise(f, 0, 0, os.POSIX_FADV_DONTNEED)
        os.close(f)
print(f"map {size // 10**6} MB, in memory before {before} MB, now {cached()} MB")
PY
python3 /tmp/c.py
```

**Measure a disk.** Writes 1 GB into each folder, reads 4 KB pieces from random places, deletes it again:

```sh
cat > /tmp/t.py <<'PY'
import os, random, time
from concurrent.futures import ThreadPoolExecutor
def test(name, folder):
    path, mb = folder + "/speedtest.bin", 1000
    try:
        with open(path, "wb") as f:
            for _ in range(mb): f.write(os.urandom(1 << 20))
            f.flush(); os.fsync(f.fileno())
        f = os.open(path, os.O_RDONLY)
        def go(people, seconds=8):
            os.posix_fadvise(f, 0, 0, os.POSIX_FADV_DONTNEED)
            os.posix_fadvise(f, 0, 0, os.POSIX_FADV_RANDOM)
            end = time.time() + seconds
            def reader(_):
                n = 0
                while time.time() < end:
                    os.pread(f, 4096, random.randrange(mb * 256) * 4096); n += 1
                return n
            with ThreadPoolExecutor(people) as pool:
                return sum(pool.map(reader, range(people))) / seconds
        one, many = go(1), go(32)
        print(f"{name}: {one:.0f} reads/s alone ({1000/one:.2f} ms each), {many:.0f} reads/s with 32 at once")
    finally:
        if os.path.exists(path): os.remove(path)
test("attached disk", "/data")
test("container disk", "/tmp")
PY
python3 /tmp/t.py
```
