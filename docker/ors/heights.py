"""heights.py N47E012.hgt.gz N47E012.hgt.zip: one height tile, thinned from 30 m to the 90 m grid openrouteservice reads."""

import gzip
import sys
import zipfile
from pathlib import Path

FINE = 3601


def main():
    source, target = sys.argv[1:]
    heights = memoryview(gzip.decompress(Path(source).read_bytes())).cast("H")
    if len(heights) != FINE * FINE:
        raise SystemExit(f"{source} is not a height tile")
    rows = (heights[row * FINE : (row + 1) * FINE] for row in range(0, FINE, 3))
    thinned = b"".join(row[::3].tobytes() for row in rows)
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as file:
        file.writestr(Path(target).name.removesuffix(".zip"), thinned)


main()
