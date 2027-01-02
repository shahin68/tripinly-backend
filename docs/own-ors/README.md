# Our own openrouteservice: what we measured and learned

The story behind `docs/deploy/own-ors.md` (setup, variables, log lines), started on 2027-01-02 with Austria on staging.

## In short

- openrouteservice 10.2.0 with our own map of Austria answers walk, bike and car routes, without a daily limit, and the
  app needed no change.
- The maps stay on the disk. What made Railway's volume too slow at first was the map's random order, see lesson 1.
- **Nobody has built a country bigger than Austria with this yet**: memory and time of that build are the open question.

## How it is built

`ors-builder` cuts a country out of the continent's OpenStreetMap file, with a strip past its border, builds the map,
tests 300 routes on it and puts it in R2. `ors` downloads the map and answers. The api asks ours first and the free
openrouteservice whenever ours can't answer: no map there, asleep, too slow, down, or a faster way may lie outside our
map (the border check). So a broken own server never breaks a route.

Shahin's two ideas made it possible: **country by country** instead of a continent at once (that is where Valhalla got
stuck), and the doubt about a fixed strip, which became the **border check per route**.

## The days

| When                | What happened                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 2026-12-31 to 01-01 | Valhalla for all of Europe in one build on Railway: unfinished after more than 19 hours, reverted (story log #587)      |
| 2027-01-01          | Austria with openrouteservice tried in the workspace: works. Then again with a 50 km strip and hills                    |
| 2027-01-02 00:08    | Go. Built behind the switch `OWN_ORS_ENABLED` (backend PR 236, story log #592)                                          |
| 09:36 to 10:25      | Set up on staging. Railway built the map in 38 minutes, `ors` was ready after 3.6 s                                     |
| 10:33 to 11:10      | 4 of the first 12 routes took longer than 4 s, so the free service answered. Cause: the attached disk                   |
| 11:06               | Keeping the whole map in memory rejected: about $1,200 a month for the world                                            |
| 11:12 to 11:49      | Disks measured, map moved to the container's own disk: no timeout anymore                                               |
| 11:39               | The api log names who answered each route and how fast (PR 237, story log #593)                                         |
| 12:04               | Memory ceiling of 2 GB: as fast as before, about $18 a month                                                            |
| 12:15 to 12:27      | Nearly given up: the world doesn't fit on a container's disk. Shahin: "figure out what we can do to have this ORS"      |
| 13:16 to 13:55      | Shahin: "If it is slow, there's something we're doing wrong". Right: the map's order. Sorted, it is fast on a slow disk |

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

**Sorted or not** (workspace, Austria without strip and hills, 2 GB of memory, a disk held at 1,278 reads per second):

|                                   | As OpenStreetMap comes | Sorted by place  |
| --------------------------------- | ---------------------- | ---------------- |
| First walking route after a start | 1.5–1.9 s, 178 MB      | 0.5 s, 32 MB     |
| First car route                   | 0.8 s, 107 MB          | 0.09 s, 14 MB    |
| A day of 4 stops, walking         | 123 ms, up to 530      | 25 ms, up to 37  |
| Best order, 50 stops, walking     | 1.8 s, up to 2.9       | 1.4 s, up to 2.1 |

53 of 54 answers were identical, the last one (a sum of 2,500 travel times) differed by 46 s in 2.3 million.

**The real thing, sorted** (workspace, Austria with strip and hills, built by `ors-builder`, `ors` started cold, 2 GB of
memory, the same slow disk):

|                                        |                                                   |
| -------------------------------------- | ------------------------------------------------- |
| Build                                  | sorting 11 min, openrouteservice 15 (unsorted 21) |
| Test routes that found a way           | 300 of 300                                        |
| Map                                    | 2.5 GB on disk, 1.3 GB packed                     |
| Ready after a cold start               | 11 s, first routes included                       |
| First routes of 4 stops, 8 cities      | 9–75 ms, 1–6 MB read                              |
| Vienna to Graz                         | 55 ms by car, 100 ms by bike                      |
| Best order, 50 stops                   | 0.3 s by car, 0.2 s by bike, 1.5 s walking        |
| Memory afterwards, file cache left out | 0.4 GB                                            |

**In the workspace, 2 GB, unsorted:** 20 people at once, 400 routes: median 77–123 ms. Best order of 50 stops: 0.5 s by car, 0.7 s
by bike, 1.7 s walking.

## What we learned

1. **The order on the disk decides.** openrouteservice numbers crossings and roads in the order of its file, and in
   OpenStreetMap's order neighbours lie far apart, so one route read from all over the map. Sorted by place it reads 5 to
   8 times less, see "Sorted or not" above.
2. **Memory is a nice-to-have.** The map stays on disk (`graphs_data_access: MMAP`) and the system keeps recently read
   pieces in free memory. Railway counts and bills that. A ceiling (**ors → Settings → Deploy → Replica Limits**, 2 GB)
   stops it, and the routes stayed as fast. Without one it climbed to 2.8 GB within 10 routes.
3. **The container's own disk is empty after every deploy** and ends at 100 GB. It was fast enough, but the maps belong
   on the volume (up to 1 TB).
4. **Test with a cold map.** Right after a download the whole map is in memory and everything looks fast. Clear it first,
   see below.
5. **A country's map needs more than the country.** Salzburg to Innsbruck runs over Germany. With Austria alone it took
   3 h 47 by car, with the strip 2 h 09. What the strip doesn't cover, the border check hands to the free service.
6. **Pins away from a road:** `location_index_search_iterations: 40` when BUILDING, otherwise 22 of 50 random pins in
   the mountains had no route by car.
7. **Keep our own copy of the heights.** The build dies when a height file can't be fetched. They are in R2, `ors/heights/`.
8. **Walking ignores hills**, always 5 km/h. They only change cycling times.
9. **One build per country.** A build that fails costs one country a few days, not the whole world weeks.

## On the way to the world

| Map             | Street files | Map on disk, estimate                  |
| --------------- | ------------ | -------------------------------------- |
| Austria + strip | 2.0 GB       | 2.6 GB, measured                       |
| Europe          | 41 GB        | about 50 GB, more with strips          |
| The world       | about 97 GB  | about 120 GB, up to 200 GB with strips |

1. Compare about 100 routes with the free service: at least 95% within 5% of its time. Still to do.
2. A week on staging, then production.
3. A big country (Germany) on staging, for the memory and time of its build, then country by country. Norway, Sweden,
   Finland and Iceland last: heights are only tested up to 60° north.
4. How many countries one openrouteservice can hold in its memory is not measured yet.
5. Cutting reads the whole continent once per country. With many countries, cut several in one pass.
6. Name the source of the height data on the licences page before production.

If Railway's volume ever gets too small or slow: the same image runs on a rented server with its own fast disk, but
`ors` has no login, because Railway's network is private. Never put it on the internet without one.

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
for folder, _, names in os.walk("/data"):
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
