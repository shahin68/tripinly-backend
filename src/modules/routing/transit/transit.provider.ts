import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../../common/config/env';
import { REDIS } from '../../../common/redis/redis.module';
import { decodePolyline, haversineMeters, type LatLng } from '../geo';
import { RoutingUnavailableError } from '../routing.provider';

export const TRANSIT_VEHICLES = [
  'tram',
  'subway',
  'bus',
  'train',
  'ferry',
  'cable_car',
  'other',
] as const;
export type TransitVehicle = (typeof TRANSIT_VEHICLES)[number];

export interface TransitPlace extends LatLng {
  /** Null at the trip's own start and end. */
  name: string | null;
  time: string;
}

export interface TransitStep {
  /** drive: by car to the first stop or from the last one, when walking finds nothing. */
  kind: 'walk' | 'ride' | 'drive';
  vehicle: TransitVehicle | null;
  line: { name: string; color: string | null; textColor: string | null } | null;
  headsign: string | null;
  from: TransitPlace;
  to: TransitPlace;
  /** Stops passed between getting on and off. */
  stops: number;
  distanceMeters: number;
  durationSeconds: number;
  path: LatLng[];
}

export interface TransitItinerary {
  departure: string;
  arrival: string;
  transfers: number;
  steps: TransitStep[];
}

export interface TransitPlan {
  /** Rides, best first as MOTIS orders them. */
  itineraries: TransitItinerary[];
  /** Walking the whole way, when it is possible. */
  walk: TransitItinerary | null;
}

const MODE_VEHICLES: Record<string, TransitVehicle> = {
  TRAM: 'tram',
  SUBWAY: 'subway',
  METRO: 'subway',
  BUS: 'bus',
  COACH: 'bus',
  RAIL: 'train',
  HIGHSPEED_RAIL: 'train',
  LONG_DISTANCE: 'train',
  NIGHT_RAIL: 'train',
  REGIONAL_FAST_RAIL: 'train',
  REGIONAL_RAIL: 'train',
  SUBURBAN: 'train',
  FERRY: 'ferry',
  FUNICULAR: 'cable_car',
  AERIAL_LIFT: 'cable_car',
  CABLE_CAR: 'cable_car',
};

/** Longest walk to the first station or from the last one. */
const MAX_WALK_TO_STATION_SECONDS = 30 * 60;
/** Longest walk between a stop's own point and its platforms. */
const MAX_WALK_TO_PLATFORM_SECONDS = 2 * 60;
/** Longest walk all the way, when no ride helps. */
const MAX_WALK_SECONDS = 60 * 60;
/**
 * Longest way to the first station or from the last one when a car may do
 * it: a pin kilometres from any stop still rides as far as the nearest town
 * (Shahin, 2026-12-16: "Short walk, else car").
 */
const MAX_CAR_TO_STATION_SECONDS = 60 * 60;
/** Most stops MOTIS takes in one reach (its onetomany_max_many is 128). */
export const MAX_REACHED_STOPS = 100;
const METERS_PER_DEGREE = 111_195;
/** MOTIS street modes that are a car. */
const CAR_MODES = new Set(['CAR', 'CAR_PARKING', 'CAR_DROPOFF']);

/**
 * Our MOTIS service ("transit" on Railway's private network), the public
 * transport counterpart of openrouteservice. One retry after a timeout, a
 * network error or a 5xx: the first try already brought much of the data
 * into MOTIS's memory (Shahin, 2026-12-30). Calls are counted per UTC day
 * against TRANSIT_DAILY_QUOTA. Logs never contain coordinates.
 */
@Injectable()
export class TransitProvider {
  private readonly logger = new Logger(TransitProvider.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async plan(input: {
    from: LatLng;
    to: LatLng;
    time: Date;
    arriveBy: boolean;
    /** Walk or drive to the first stop and from the last one. */
    car?: boolean;
  }): Promise<TransitPlan> {
    await this.countCall();
    const toStation = String(
      input.car ? MAX_CAR_TO_STATION_SECONDS : MAX_WALK_TO_STATION_SECONDS,
    );
    const plan = await this.ask<MotisPlan>('/api/v5/plan', {
      fromPlace: `${input.from.lat},${input.from.lng}`,
      toPlace: `${input.to.lat},${input.to.lng}`,
      time: input.time.toISOString(),
      arriveBy: String(input.arriveBy),
      // MOTIS walks 15 min to a station and 30 min door to door by default:
      // a stop by the Danube in inner Vienna is a 23 min walk from the
      // nearest bus and got nothing (Shahin, 2026-12-15).
      maxPreTransitTime: toStation,
      maxPostTransitTime: toStation,
      maxDirectTime: String(MAX_WALK_SECONDS),
      ...(input.car && {
        preTransitModes: 'WALK,CAR',
        postTransitModes: 'WALK,CAR',
      }),
    });
    return toPlan(plan);
  }

  /**
   * The stops in the box of [radiusMeters] around a point, one per platform,
   * in no order; null when there are more than MOTIS lists (8,192).
   */
  async stops(around: LatLng, radiusMeters: number): Promise<LatLng[] | null> {
    await this.countCall();
    const lat = radiusMeters / METERS_PER_DEGREE;
    const lng = lat / Math.cos((around.lat * Math.PI) / 180);
    const stops = await this.ask<MotisPlace[] | null>(
      '/api/v1/map/stops',
      {
        min: `${around.lat - lat},${around.lng - lng}`,
        max: `${around.lat + lat},${around.lng + lng}`,
      },
      { 422: null },
    );
    return stops?.map((stop) => ({ lat: stop.lat, lng: stop.lon })) ?? null;
  }

  /**
   * Seconds from `one` to each of `many` (at most MAX_REACHED_STOPS) leaving
   * at `time`, or from each of them to `one` arriving by it; null where
   * public transport doesn't get to within a day.
   */
  async reach(input: {
    one: LatLng;
    many: LatLng[];
    time: Date;
    arriveBy: boolean;
  }): Promise<(number | null)[]> {
    await this.countCall();
    const toStation = String(MAX_WALK_TO_STATION_SECONDS);
    const toPlatform = String(MAX_WALK_TO_PLATFORM_SECONDS);
    const point = ({ lat, lng }: LatLng) => `${lat};${lng}`;
    const { transit_durations: found } = await this.ask<MotisReach>(
      '/api/experimental/one-to-many-intermodal',
      {
        one: point(input.one),
        many: input.many.map(point).join(','),
        time: input.time.toISOString(),
        arriveBy: String(input.arriveBy),
        maxTravelTime: '1440',
        // The many are stops themselves: long walks from each cost most of the time.
        maxPreTransitTime: input.arriveBy ? toPlatform : toStation,
        maxPostTransitTime: input.arriveBy ? toStation : toPlatform,
      },
    );
    return input.many.map((_, i) => {
      const seconds = (found[i] ?? []).map((way) => way.duration);
      return seconds.length > 0 ? Math.min(...seconds) : null;
    });
  }

  private async ask<T>(
    path: string,
    query: Record<string, string>,
    /** Statuses that are an answer, and what they mean. */
    answers: Record<number, T> = {},
  ): Promise<T> {
    const base = this.config.get('TRANSIT_BASE_URL', { infer: true });
    const url = `${base.replace(/\/+$/, '')}${path}?${new URLSearchParams(query)}`;
    const timeout = this.config.get('TRANSIT_TIMEOUT_MS', { infer: true });
    // What the log lines call it: plan, stops, one-to-many-intermodal.
    const name = `Transit ${path.slice(path.lastIndexOf('/') + 1)}`;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let status = 0;
      try {
        const response = await fetch(url, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(timeout),
        });
        status = response.status;
        if (response.ok) {
          const answer = (await response.json()) as T;
          if (attempt > 1) {
            this.logger.log(
              `${name} answered on the second try after ${Date.now() - started} ms`,
            );
          }
          return answer;
        }
        if (status in answers) return answers[status];
      } catch (error) {
        this.logger.warn(
          `${name} failed after ${Date.now() - started} ms: ${error instanceof Error ? error.name : 'unknown error'}`,
        );
        if (attempt === 1) continue;
        throw new RoutingUnavailableError('failed');
      }
      this.logger.warn(
        `${name} answered ${status} after ${Date.now() - started} ms`,
      );
      if (status >= 500 && attempt === 1) continue;
      // MOTIS turns down a time outside the days it loaded (from the build
      // day on, for a year): no trip then, not a failure.
      if (status === 400) throw new TransitTimeRejectedError();
      throw new RoutingUnavailableError('failed');
    }
  }

  private async countCall(): Promise<void> {
    const quota = this.config.get('TRANSIT_DAILY_QUOTA', { infer: true });
    const counter = `transit:calls:${new Date().toISOString().slice(0, 10)}`;
    let used: number;
    try {
      used = await this.redis.incr(counter);
      if (used === 1) await this.redis.expire(counter, 2 * 86_400);
    } catch {
      return;
    }
    if (used > quota) {
      if (used === quota + 1) {
        this.logger.error(
          `Transit daily quota (${quota}) used up; public transport routes answer ROUTING_UNAVAILABLE until 00:00 UTC`,
        );
      }
      throw new RoutingUnavailableError('quota');
    }
    if (used === Math.ceil(quota * 0.8)) {
      this.logger.warn(`Transit at 80% of the daily quota (${quota})`);
    }
  }
}

/** MOTIS answered 400: it doesn't plan at that time. */
export class TransitTimeRejectedError extends Error {
  constructor() {
    super('transit time rejected');
    this.name = 'TransitTimeRejectedError';
  }
}

/** MOTIS /api/v5/plan, only the parts we read. */
export interface MotisPlan {
  direct?: MotisItinerary[];
  itineraries?: MotisItinerary[];
}

/** MOTIS one-to-many-intermodal: per place asked, its ways there (fewer changes, or faster). */
interface MotisReach {
  transit_durations: { duration: number }[][];
}

interface MotisItinerary {
  startTime: string;
  endTime: string;
  transfers?: number;
  legs: MotisLeg[];
}

interface MotisPlace {
  name?: string;
  lat: number;
  lon: number;
  departure?: string;
  arrival?: string;
  vertexType?: string;
}

interface MotisLeg {
  mode: string;
  from: MotisPlace;
  to: MotisPlace;
  startTime: string;
  endTime: string;
  duration: number;
  distance?: number;
  headsign?: string;
  routeShortName?: string;
  displayName?: string;
  routeColor?: string;
  routeTextColor?: string;
  intermediateStops?: unknown[];
  legGeometry?: { points: string; precision?: number };
}

export function toPlan(body: MotisPlan): TransitPlan {
  const itineraries = (body.itineraries ?? []).map(toItinerary);
  const direct = (body.direct ?? []).find((itinerary) =>
    itinerary.legs.every((leg) => leg.mode === 'WALK'),
  );
  return {
    // A "ride" without a ride (walk only) is the walk below, not a ride.
    itineraries: itineraries.filter((itinerary) =>
      itinerary.steps.some((step) => step.kind === 'ride'),
    ),
    walk: direct ? toItinerary(direct) : null,
  };
}

function toItinerary(itinerary: MotisItinerary): TransitItinerary {
  return {
    departure: iso(itinerary.startTime),
    arrival: iso(itinerary.endTime),
    transfers: itinerary.transfers ?? 0,
    steps: itinerary.legs.map(toStep),
  };
}

function toStep(leg: MotisLeg): TransitStep {
  const drive = CAR_MODES.has(leg.mode);
  const walk = leg.mode === 'WALK' || drive;
  const path = leg.legGeometry?.points
    ? decodePolyline(leg.legGeometry.points, leg.legGeometry.precision ?? 6)
    : [
        { lat: leg.from.lat, lng: leg.from.lon },
        { lat: leg.to.lat, lng: leg.to.lon },
      ];
  const name = leg.routeShortName || leg.displayName;
  return {
    kind: drive ? 'drive' : walk ? 'walk' : 'ride',
    vehicle: walk ? null : (MODE_VEHICLES[leg.mode] ?? 'other'),
    line:
      walk || !name
        ? null
        : {
            name,
            color: hexColor(leg.routeColor),
            textColor: hexColor(leg.routeTextColor),
          },
    headsign: walk ? null : (leg.headsign ?? null),
    from: place(leg.from, leg.startTime),
    to: place(leg.to, leg.endTime),
    stops: walk ? 0 : (leg.intermediateStops?.length ?? 0),
    distanceMeters: Math.round(leg.distance ?? pathMeters(path)),
    durationSeconds: leg.duration,
    path,
  };
}

function place(value: MotisPlace, time: string): TransitPlace {
  // MOTIS names the request's own points START and END.
  const own = value.vertexType === 'NORMAL';
  return {
    name: own || !value.name ? null : value.name,
    lat: value.lat,
    lng: value.lon,
    time: iso(time),
  };
}

/** One format for every time: 2026-11-17T09:44:00.000Z. */
function iso(value: string): string {
  return new Date(value).toISOString();
}

function hexColor(value: string | undefined): string | null {
  return value && /^[0-9a-fA-F]{6}$/.test(value)
    ? `#${value.toUpperCase()}`
    : null;
}

export function pathMeters(path: LatLng[]): number {
  return path
    .slice(1)
    .reduce((sum, point, i) => sum + haversineMeters(path[i], point), 0);
}
