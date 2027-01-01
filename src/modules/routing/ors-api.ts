import type { LatLng } from './geo';
import {
  type ProviderRoute,
  type RoutingMode,
  RoutingUnavailableError,
} from './routing.provider';

/**
 * openrouteservice's questions and answers, the same for HeiGIT's service and
 * our own copy. Coordinates go out as [lng, lat].
 */
export const ORS_PROFILES: Record<RoutingMode, string> = {
  walking: 'foot-walking',
  cycling: 'cycling-regular',
  driving: 'driving-car',
};

export const directionsPath = (profile: string) =>
  `/v2/directions/${profile}/geojson`;

export const directionsBody = (points: LatLng[]) => ({
  coordinates: points.map((p) => [p.lng, p.lat]),
  // Snap markers to the nearest road however far (parks, squares, peaks).
  radiuses: points.map(() => -1),
});

export const matrixPath = (profile: string) => `/v2/matrix/${profile}`;

export const matrixBody = (points: LatLng[]) => ({
  locations: points.map((p) => [p.lng, p.lat]),
  metrics: ['duration'],
});

export function readDirections(body: unknown, points: LatLng[]): ProviderRoute {
  const feature = (body as OrsDirections).features?.[0];
  const coordinates = feature?.geometry?.coordinates;
  if (!feature || !Array.isArray(coordinates)) {
    throw new RoutingUnavailableError('failed');
  }
  const summary = feature.properties?.summary ?? {};
  const segments = feature.properties?.segments ?? [];
  return {
    line: coordinates.map(([lng, lat]) => ({ lat, lng })),
    distanceMeters: summary.distance ?? 0,
    durationSeconds: summary.duration ?? 0,
    legs: points.slice(1).map((_, i) => ({
      distanceMeters: segments[i]?.distance ?? 0,
      durationSeconds: segments[i]?.duration ?? 0,
    })),
  };
}

export function readMatrix(
  body: unknown,
  points: LatLng[],
): (number | null)[][] {
  const { durations } = body as { durations?: unknown };
  if (!Array.isArray(durations) || durations.length !== points.length) {
    throw new RoutingUnavailableError('failed');
  }
  return durations as (number | null)[][];
}

interface OrsDirections {
  features?: {
    geometry?: { coordinates?: [number, number][] };
    properties?: {
      summary?: { distance?: number; duration?: number };
      segments?: { distance?: number; duration?: number }[];
    };
  }[];
}
