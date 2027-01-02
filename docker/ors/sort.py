"""
sort.py in.osm.pbf out.osm.pbf: what routes need, neighbours next to each other.

openrouteservice numbers crossings and roads in the order of its file. In
OpenStreetMap's own order neighbours lie far apart on the disk, and one route
reads from hundreds of places (story log #594).
"""

import os
import re
import signal
import subprocess
import sys
import tempfile
from functools import lru_cache

# All that openrouteservice's walk, bike and car read.
WANTED = [
    "w/highway", "w/route", "w/railway", "w/man_made=pier", "w/public_transport",
    "r/type=restriction", "r/route",
]
# OPL, one object a line: "n1 x16.3 y48.2", "w1 Thighway=path Nn1x16.3y48.2,n2x…".
NODE = re.compile(rb" x(-?[\d.]+) y(-?[\d.]+)")
WAY_NODE = re.compile(rb"n\d+x(-?[\d.]+)y(-?[\d.]+)")
WAY_PLACE = re.compile(rb"(n\d+)x[^,\n]*")
# 2^20 steps around the earth: squares of about 40 m.
BITS = 20
running = []


@lru_cache(maxsize=1 << 20)
def along_curve(x, y):
    """Where a square lies on a Hilbert curve: near on the curve is near on the map."""
    place, half = 0, 1 << (BITS - 1)
    while half:
        right, up = bool(x & half), bool(y & half)
        place += half * half * ((3 * right) ^ up)
        if not up:
            if right:
                x, y = (1 << BITS) - 1 - x, (1 << BITS) - 1 - y
            x, y = y, x
        half >>= 1
    return place


def key(lng, lat):
    steps = (1 << BITS) / 360
    return b"%013d\t" % along_curve(int((float(lng) + 180) * steps), int((float(lat) + 90) * steps))


def nodes(lines):
    for line in lines:
        place = NODE.search(line)
        if place:
            yield key(*place.groups()) + line


def ways(lines):
    for line in lines:
        if not line.startswith(b"w"):
            continue
        start = line.rindex(b" N") + 2
        places = WAY_NODE.findall(line, start)
        if places:
            yield key(*places[len(places) // 2]) + line[:start] + WAY_PLACE.sub(rb"\1", line[start:])


def start(*command, **pipes):
    process = subprocess.Popen(command, env={**os.environ, "LC_ALL": "C"}, **pipes)
    running.append(process)
    return process


def finish():
    while running:
        process = running[0]
        if process.wait():
            sys.exit(f"{process.args[0]} exited with {process.returncode}")
        running.pop(0)


def write_sorted(read, with_keys, out, folder):
    """Sorts on the disk: a big country doesn't fit into memory."""
    source = start(*read, stdout=subprocess.PIPE)
    sort = start("sort", "-S", "500M", "-T", folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    cut = start("cut", "-f2-", stdin=sort.stdout, stdout=subprocess.PIPE)
    start("osmium", "cat", "-F", "opl", "-", "-o", out, stdin=cut.stdout)
    # Only the next program in the row may hold a pipe's end, or a failure would hang.
    sort.stdout.close()
    cut.stdout.close()
    count = 0
    for line in with_keys(source.stdout):
        sort.stdin.write(line)
        count += 1
    sort.stdin.close()
    finish()
    if not count:
        sys.exit(f"Nothing to sort for {os.path.basename(out)}")


def main():
    source, target = sys.argv[1:]
    with tempfile.TemporaryDirectory(dir=os.path.dirname(os.path.abspath(target))) as folder:
        wanted, by_place, roads, relations = (
            os.path.join(folder, f"{name}.osm.pbf") for name in ("wanted", "nodes", "ways", "relations")
        )
        start("osmium", "tags-filter", source, *WANTED, "-o", wanted)
        finish()
        plain = "opl,add_metadata=none"
        write_sorted(["osmium", "cat", wanted, "-t", "node", "-f", plain], nodes, by_place, folder)
        # A way at the map's edge may miss nodes.
        places = ["osmium", "add-locations-to-ways", "--ignore-missing-nodes", wanted, "-f", plain]
        write_sorted(places, ways, roads, folder)
        start("osmium", "cat", wanted, "-t", "relation", "-o", relations)
        finish()
        start("osmium", "cat", by_place, roads, relations, "-o", target)
        finish()


def stop(*_):
    for process in running:
        process.kill()
    sys.exit("stopped")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    main()
