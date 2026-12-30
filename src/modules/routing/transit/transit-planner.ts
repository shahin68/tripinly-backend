import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../../common/config/env';
import { REDIS } from '../../../common/redis/redis.module';
import { haversineMeters, type LatLng } from '../geo';
import { RoutingUnavailableError } from '../routing.provider';
import {
  MAX_REACHED_STOPS,
  type TransitItinerary,
  type TransitPlace,
  type TransitPlan,
  TransitProvider,
  type TransitStep,
  TransitTimeRejectedError,
} from './transit.provider';

const MINUTE = 60_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** The first circle around a pin to look for stops in, then doubled. */
const FIRST_CIRCLE_METERS = 5_000;
/** Circles asked for at most: a few milliseconds each. */
const MAX_CIRCLES = 20;
/** Batches of stops tried at most: about 0.1 s each. */
const MAX_BATCHES = 5;
/** Stops up to a fifth farther than the closest one count as close, too. */
const ABOUT_AS_CLOSE = 1.2;
/** Stops tried near the destination when both ends are far from any. */
const SERVED_STOP_TRIES = 3;
/** A straight walk's speed (m/s). */
const WALK_SPEED = 5 / 3.6;

export interface PlannedTrip {
  itinerary: TransitItinerary;
  /** The times come from the same weekday in the current timetable, not the requested date's. */
  typicalTimes: boolean;
  /** Public transport doesn't get all the way: a straight walk at one end or both. */
  partial: boolean;
}

/**
 * Picks one public transport trip for a time: leaving at `time` (the
 * earliest arrival wins, fewer changes on a tie) or arriving by it (the
 * latest departure wins). Walking wins when it arrives no later. Answers
 * are cached per minute for TRANSIT_CACHE_SECONDS.
 */
@Injectable()
export class TransitPlanner {
  private readonly logger = new Logger(TransitPlanner.name);

  constructor(
    private readonly provider: TransitProvider,
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /**
   * Null when there is no connection, not even on foot. `partial`: public
   * transport can't do all of it, so it goes as far as it can and the rest
   * is missing at one end or both (Shahin, 2026-12-30: "show the last
   * working leg and the rest can be a line").
   */
  async trip(input: {
    from: LatLng;
    to: LatLng;
    time: Date;
    arriveBy: boolean;
    timeZone: string;
    /** Both ends are inside the covered area; otherwise only a part can ride. */
    covered: boolean;
    now?: Date;
  }): Promise<PlannedTrip | null> {
    const time = new Date(Math.floor(input.time.getTime() / MINUTE) * MINUTE);
    if (input.covered) {
      const found = await this.pickAt(input, time);
      if (found) {
        return { itinerary: found, typicalTimes: false, partial: false };
      }
    }
    // Past the published timetable (or before it): the same weekday and
    // clock time in the coming week, then in the past week (a timetable
    // can end within days, before the next one is out), its times moved
    // back to the requested day.
    const stands = typicalTimes(time, input.now ?? new Date(), input.timeZone);
    const onOtherWeek = async (
      partial: boolean,
      find: (at: Date) => Promise<TransitItinerary | null>,
    ): Promise<PlannedTrip | null> => {
      for (const stand of stands) {
        const found = await find(stand);
        if (!found) continue;
        const shift = time.getTime() - stand.getTime();
        return {
          itinerary: shiftItinerary(found, shift),
          typicalTimes: true,
          partial,
        };
      }
      return null;
    };
    // Where the whole way was asked and there is none, a part only adds to
    // the answer: failing to find one leaves none. Otherwise it is an outage.
    const whenUnavailable = (error: unknown): undefined => {
      if (input.covered && error instanceof RoutingUnavailableError) return;
      throw error;
    };
    // Together, to save time; the whole way on another week wins.
    const [whole, part] = await Promise.all([
      input.covered ? onOtherWeek(false, (at) => this.pickAt(input, at)) : null,
      this.asFarAsPossible(input, time).catch(whenUnavailable),
    ]);
    if (whole) return whole;
    if (part) return { itinerary: part, typicalTimes: false, partial: true };
    if (part === undefined) return null;
    return onOtherWeek(true, (at) => this.asFarAsPossible(input, at)).catch(
      (error) => whenUnavailable(error) ?? null,
    );
  }

  /**
   * The ride that gets closest: to the stop nearest the destination that
   * can be reached, or from the stop nearest the start that leads there, or
   * both, with a straight walk for the rest. Null when no stop is closer to
   * an end than the other end is. Kept like a plan, null too: finding out
   * takes several calls.
   */
  private asFarAsPossible(
    input: { from: LatLng; to: LatLng; arriveBy: boolean },
    time: Date,
  ): Promise<TransitItinerary | null> {
    return this.cached('part', { ...input, time }, async () => {
      try {
        return await this.findPart(input, time);
      } catch (error) {
        // A time MOTIS doesn't plan has no part either.
        if (error instanceof TransitTimeRejectedError) return null;
        throw error;
      }
    });
  }

  private async findPart(
    input: { from: LatLng; to: LatLng; arriveBy: boolean },
    time: Date,
  ): Promise<TransitItinerary | null> {
    const { from, to, arriveBy } = input;
    // MOTIS leaves from one place at a time or arrives at one by it: where
    // the time is the other end's, a day in between is enough to find out.
    const leaving = arriveBy ? new Date(time.getTime() - DAY) : time;
    const arriving = arriveBy ? time : new Date(time.getTime() + DAY);
    const firstStop = (end: LatLng) =>
      this.closestStop(from, to, { one: end, time: arriving, arriveBy: true });
    const last = await this.closestStop(to, from, {
      one: from,
      time: leaving,
      arriveBy: false,
    });
    if (last) return await this.rideBetween(input, time, from, last);
    const first = await firstStop(to);
    if (first) return await this.rideBetween(input, time, first, to);
    // Both ends are far from any stop: one near the destination that is
    // served, and the closest to the start that leads there.
    let tries = 0;
    for await (const stops of this.stopsAround(to, haversineMeters(from, to))) {
      for (const last of stops) {
        if (++tries > SERVED_STOP_TRIES) return null;
        const first = await firstStop(last);
        if (first) return await this.rideBetween(input, time, first, last);
      }
    }
    return null;
  }

  /** The ride from `first` to `last`, walked straight to and from the trip's own ends; null without a ride. */
  private async rideBetween(
    { from, to, arriveBy }: { from: LatLng; to: LatLng; arriveBy: boolean },
    time: Date,
    first: LatLng,
    last: LatLng,
  ): Promise<TransitItinerary | null> {
    const missing = arriveBy ? [last, to] : [from, first];
    const walk = straightWalkSeconds(missing[0], missing[1]) * 1000;
    const found = await this.pickAt(
      { from: first, to: last, arriveBy },
      new Date(time.getTime() + (arriveBy ? -walk : walk)),
    );
    const isRide = (step: TransitStep) => step.kind === 'ride';
    if (!found?.steps.some(isRide)) return null;
    // The walk between a stop's own point and its platform is part of the straight one.
    const steps = found.steps.slice(
      first === from ? 0 : found.steps.findIndex(isRide),
      last === to ? undefined : found.steps.findLastIndex(isRide) + 1,
    );
    if (first !== from) {
      const { from: stop } = steps[0];
      const seconds = straightWalkSeconds(from, stop);
      const start = new Date(Date.parse(stop.time) - seconds * 1000);
      steps.unshift(straightWalk({ ...from, name: null }, stop, start));
    }
    if (last !== to) {
      const { to: stop } = steps[steps.length - 1];
      steps.push(
        straightWalk(stop, { ...to, name: null }, new Date(stop.time)),
      );
    }
    return {
      ...found,
      departure: steps[0].from.time,
      arrival: steps[steps.length - 1].to.time,
      steps,
    };
  }

  /**
   * The stop closest to `pin` that `one` gets to (or, `arriveBy`, that gets
   * to `one`), closer than `opposite`. Of stops about as close, the quickest.
   */
  private async closestStop(
    pin: LatLng,
    opposite: LatLng,
    towards: { one: LatLng; time: Date; arriveBy: boolean },
  ): Promise<LatLng | null> {
    for await (const many of this.stopsAround(
      pin,
      haversineMeters(pin, opposite),
    )) {
      const seconds = await this.provider.reach({ ...towards, many });
      const reached = many
        .map((stop, i) => ({
          stop,
          meters: haversineMeters(stop, pin),
          seconds: seconds[i],
        }))
        .filter((found) => found.seconds !== null);
      if (reached.length === 0) continue;
      const close = reached[0].meters * ABOUT_AS_CLOSE;
      return reached
        .filter(({ meters }) => meters <= close)
        .sort((a, b) => a.seconds! - b.seconds!)[0].stop;
    }
    return null;
  }

  /**
   * The stops around a pin, nearest first, in batches for one reach each:
   * the circle doubles until it holds some, and again while the caller asks
   * for more (a stop can be there without anything running).
   */
  private async *stopsAround(
    pin: LatLng,
    maxMeters: number,
  ): AsyncGenerator<LatLng[]> {
    let searched = 0;
    let radius = FIRST_CIRCLE_METERS;
    let batches = 0;
    for (let tries = 0; searched < maxMeters && tries < MAX_CIRCLES; tries++) {
      radius = Math.min(radius, maxMeters);
      const found = await this.provider.stops(pin, radius);
      if (!found) {
        // Too many to list (a pin abroad whose circle reaches a whole region).
        radius = (searched + radius) / 2;
        continue;
      }
      // One of the platforms of a stop, about 100 m apart.
      const stops = new Map<string, { stop: LatLng; meters: number }>();
      for (const stop of found) {
        const meters = haversineMeters(stop, pin);
        if (meters < searched || meters >= radius) continue;
        const key = `${stop.lat.toFixed(3)},${stop.lng.toFixed(3)}`;
        const same = stops.get(key);
        if (!same || meters < same.meters) stops.set(key, { stop, meters });
      }
      const nearest = [...stops.values()]
        .sort((a, b) => a.meters - b.meters)
        .map(({ stop }) => stop);
      for (let i = 0; i < nearest.length; i += MAX_REACHED_STOPS) {
        yield nearest.slice(i, i + MAX_REACHED_STOPS);
        if (++batches === MAX_BATCHES) return;
      }
      searched = radius;
      radius *= 2;
    }
  }

  /**
   * Walking to and from the stops first; when that finds nothing, a car may
   * do those parts, so a pin far from any stop still rides as far as it can.
   */
  private async pickAt(
    input: { from: LatLng; to: LatLng; arriveBy: boolean },
    time: Date,
  ): Promise<TransitItinerary | null> {
    for (const car of [false, true]) {
      const found = pick(
        await this.cachedPlan({ ...input, time, car }),
        time,
        input.arriveBy,
      );
      if (found) return found;
    }
    return null;
  }

  private async cachedPlan(input: {
    from: LatLng;
    to: LatLng;
    time: Date;
    arriveBy: boolean;
    car: boolean;
  }): Promise<TransitPlan> {
    try {
      return await this.cached(input.car ? 'car' : 'walk', input, () =>
        this.provider.plan(input),
      );
    } catch (error) {
      if (!(error instanceof TransitTimeRejectedError)) throw error;
      // A time MOTIS doesn't plan (outside its loaded days) has no trip;
      // the stand-in weeks may still have one.
      return { itineraries: [], walk: null };
    }
  }

  /** Redis for TRANSIT_CACHE_SECONDS, under a hash: keys never show places. */
  private async cached<T>(
    kind: 'walk' | 'car' | 'part',
    input: { from: LatLng; to: LatLng; time: Date; arriveBy: boolean },
    find: () => Promise<T>,
  ): Promise<T> {
    const key = `routes:transit:v1:${createHash('sha256')
      .update(
        [
          input.from.lat.toFixed(5),
          input.from.lng.toFixed(5),
          input.to.lat.toFixed(5),
          input.to.lng.toFixed(5),
          input.time.toISOString(),
          input.arriveBy,
          kind,
        ].join(';'),
      )
      .digest('base64url')}`;
    try {
      const cached = await this.redis.get(key);
      if (cached) return JSON.parse(cached) as T;
    } catch {
      // Redis down: uncached.
    }
    const found = await find();
    try {
      await this.redis.set(
        key,
        JSON.stringify(found),
        'EX',
        this.config.get('TRANSIT_CACHE_SECONDS', { infer: true }),
      );
    } catch (error) {
      this.logger.warn(`Transit cache write failed: ${(error as Error).name}`);
    }
    return found;
  }
}

/** The trip to show for `time`, or null. */
export function pick(
  plan: TransitPlan,
  time: Date,
  arriveBy: boolean,
): TransitItinerary | null {
  const at = time.getTime();
  const ms = (iso: string) => Date.parse(iso);
  const rides = plan.itineraries.filter((ride) =>
    arriveBy ? ms(ride.arrival) <= at : ms(ride.departure) >= at,
  );
  const best = rides.sort((a, b) =>
    arriveBy
      ? ms(b.departure) - ms(a.departure) || a.transfers - b.transfers
      : ms(a.arrival) - ms(b.arrival) || a.transfers - b.transfers,
  )[0];
  if (!plan.walk) return best ?? null;
  // MOTIS times the walk from the requested time, in whole minutes; the
  // walk's own seconds are exact.
  const walkSeconds = plan.walk.steps.reduce(
    (sum, step) => sum + step.durationSeconds,
    0,
  );
  const walk = shiftItinerary(
    plan.walk,
    (arriveBy ? at - walkSeconds * 1000 : at) - ms(plan.walk.departure),
  );
  if (!best) return walk;
  const walkWins = arriveBy
    ? ms(walk.departure) >= ms(best.departure)
    : ms(walk.arrival) <= ms(best.arrival);
  return walkWins ? walk : best;
}

/**
 * Stand-ins for a time with no connection, in the order to try: the same
 * weekday and local clock time in the coming week, then in the past week.
 * The requested time itself is never one of them: when it is the past
 * week's (a time of today, already passed by the clock, like "now"), the
 * week before stands in instead.
 */
export function typicalTimes(time: Date, now: Date, timeZone: string): Date[] {
  const coming = Math.ceil((now.getTime() - time.getTime()) / WEEK);
  const past = coming - 1 === 0 ? -1 : coming - 1;
  return [coming, past]
    .filter((weeks) => weeks !== 0)
    .map((weeks) => {
      const moved = new Date(time.getTime() + weeks * WEEK);
      // Keep the local clock time across a daylight saving change.
      const drift =
        offsetMinutes(time, timeZone) - offsetMinutes(moved, timeZone);
      return new Date(moved.getTime() + drift * MINUTE);
    });
}

/** Minutes the zone is ahead of UTC at that moment. */
function offsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const value = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  const local = Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
  );
  return Math.round(
    (local - Math.floor(at.getTime() / MINUTE) * MINUTE) / MINUTE,
  );
}

export function shiftItinerary(
  itinerary: TransitItinerary,
  deltaMs: number,
): TransitItinerary {
  const shift = (iso: string) =>
    new Date(Date.parse(iso) + deltaMs).toISOString();
  return {
    ...itinerary,
    departure: shift(itinerary.departure),
    arrival: shift(itinerary.arrival),
    steps: itinerary.steps.map((step) => ({
      ...step,
      from: { ...step.from, time: shift(step.from.time) },
      to: { ...step.to, time: shift(step.to.time) },
    })),
  };
}

/** A straight walk estimate, where nothing better is known. */
export function straightWalk(
  from: Omit<TransitPlace, 'time'>,
  to: Omit<TransitPlace, 'time'>,
  at: Date,
): TransitStep {
  const seconds = straightWalkSeconds(from, to);
  const ends = [from, to].map(({ name, lat, lng }, i) => ({
    name,
    lat,
    lng,
    time: new Date(at.getTime() + i * seconds * 1000).toISOString(),
  }));
  return {
    kind: 'walk',
    vehicle: null,
    line: null,
    headsign: null,
    from: ends[0],
    to: ends[1],
    stops: 0,
    distanceMeters: Math.round(haversineMeters(from, to)),
    durationSeconds: seconds,
    path: ends.map(({ lat, lng }) => ({ lat, lng })),
  };
}

export function straightWalkSeconds(from: LatLng, to: LatLng): number {
  return Math.round(haversineMeters(from, to) / WALK_SPEED);
}
