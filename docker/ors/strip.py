"""strip.py border.poly km out.geojson: a country's border, widened by that many kilometres."""

import json
import math
import sys

from shapely.affinity import scale
from shapely.geometry import Polygon, mapping
from shapely.ops import unary_union

KM_PER_DEGREE = 111.2


def read_poly(path):
    """Osmosis' .poly format: a name, then rings of "lng lat" lines; a ring named "!…" is a hole."""
    rings, holes, name, points = [], [], None, []
    with open(path) as file:
        for line in file.read().splitlines()[1:]:
            words = line.split()
            if not words:
                continue
            if words == ["END"]:
                if name:
                    (holes if name.startswith("!") else rings).append(Polygon(points).buffer(0))
                name, points = None, []
            elif name is None:
                name = words[0]
            else:
                points.append((float(words[0]), float(words[1])))
    return unary_union(rings).difference(unary_union(holes))


def main():
    source, km, target = sys.argv[1:]
    border = read_poly(source)
    # A degree of longitude is shorter than one of latitude: widen in a picture where both are equal.
    squeeze = math.cos(math.radians(border.centroid.y))
    wide = scale(border, squeeze, 1, origin=(0, 0)).buffer(float(km) / KM_PER_DEGREE).simplify(0.005)
    wide = scale(wide, 1 / squeeze, 1, origin=(0, 0))
    with open(target, "w") as file:
        json.dump({"type": "Feature", "properties": {}, "geometry": mapping(wide)}, file)


main()
