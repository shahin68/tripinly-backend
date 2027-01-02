import { haversineMeters, type LatLng } from '../geo';
import type { RoutingMode } from '../routing.provider';

/** [lng, lat] pairs, closed, as in GeoJSON. */
export type Ring = [number, number][];

/** Distance between two looks at the border. */
const STEP_METERS = 2_000;

/**
 * Where one of our maps ends. A map knows no road outside it, so its fastest
 * way may not be the fastest: couldBeFasterOutside() tells when that can't be
 * ruled out, and the free openrouteservice, which knows the world, takes the
 * route (Shahin, 2027-01-01: a fixed strip alone is not safe).
 */
export class Border {
  private readonly edge: LatLng[];

  constructor(private readonly rings: Ring[]) {
    this.edge = rings.flatMap(pointsAlong);
  }

  contains({ lat, lng }: LatLng): boolean {
    let isInside = false;
    // Even-odd over all rings: also right for islands and holes.
    for (const ring of this.rings) {
      for (let i = 1; i < ring.length; i++) {
        const [x1, y1] = ring[i - 1];
        const [x2, y2] = ring[i];
        if (
          y1 > lat !== y2 > lat &&
          lng < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1
        ) {
          isInside = !isInside;
        }
      }
    }
    return isInside;
  }

  /** How far the stop nearest to the border is from it. */
  depth(points: LatLng[]): number {
    return points.reduce(
      (least, point) =>
        this.edge.reduce(
          (near, place) => Math.min(near, haversineMeters(point, place)),
          least,
        ),
      Infinity,
    );
  }

  /**
   * Whether some way out of the map and back could beat ours: from one stop
   * straight to the border and straight on to the other, at top speed the
   * whole time. [trips] are ours, between two of the [points].
   */
  couldBeFasterOutside(
    points: LatLng[],
    trips: { from: number; to: number; seconds: number }[],
    topSpeedKmh: number,
  ): boolean {
    const metersPerSecond = topSpeedKmh / 3.6;
    const toEdge = points.map((point) =>
      Float64Array.from(this.edge, (place) => haversineMeters(point, place)),
    );
    return trips.some(({ from, to, seconds }) => {
      // The border's nearest place may lie between two looks.
      const reach = seconds * metersPerSecond + STEP_METERS;
      const [there, back] = [toEdge[from], toEdge[to]];
      return there.some((meters, i) => meters + back[i] < reach);
    });
  }
}

/** The ring's corners and, between them, a point every STEP_METERS. */
function pointsAlong(ring: Ring): LatLng[] {
  return ring.slice(1).flatMap(([lng, lat], i) => {
    const [fromLng, fromLat] = ring[i];
    const steps = Math.ceil(
      haversineMeters({ lat: fromLat, lng: fromLng }, { lat, lng }) /
        STEP_METERS,
    );
    return Array.from({ length: steps }, (_, step) => ({
      lat: fromLat + ((lat - fromLat) * (step + 1)) / steps,
      lng: fromLng + ((lng - fromLng) * (step + 1)) / steps,
    }));
  });
}

/**
 * The fastest anyone goes, straight line over time. openrouteservice walks
 * 5 km/h and cycles about 18; driving is OWN_ORS_TOP_SPEED_KMH.
 */
export const TOP_SPEED_KMH: Record<Exclude<RoutingMode, 'driving'>, number> = {
  walking: 6,
  cycling: 30,
};
