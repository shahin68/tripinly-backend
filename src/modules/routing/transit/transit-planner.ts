import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../../common/config/env';
import { REDIS } from '../../../common/redis/redis.module';
import type { LatLng } from '../geo';
import {
  type TransitItinerary,
  type TransitPlan,
  TransitProvider,
  TransitTimeRejectedError,
} from './transit.provider';

const MINUTE = 60_000;
const WEEK = 7 * 86_400_000;

export interface PlannedTrip {
  itinerary: TransitItinerary;
  /** The times come from the same weekday in the current timetable, not the requested date's. */
  typicalTimes: boolean;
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

  /** Null when there is no connection, not even on foot. */
  async trip(input: {
    from: LatLng;
    to: LatLng;
    time: Date;
    arriveBy: boolean;
    timeZone: string;
    now?: Date;
  }): Promise<PlannedTrip | null> {
    const time = new Date(Math.floor(input.time.getTime() / MINUTE) * MINUTE);
    const found = await this.pickAt(input, time);
    if (found) return { itinerary: found, typicalTimes: false };

    // Past the published timetable (or before it): the same weekday and
    // clock time in the coming week, then in the past week (a timetable
    // can end within days, before the next one is out), its times moved
    // back to the requested day.
    for (const stand of typicalTimes(
      time,
      input.now ?? new Date(),
      input.timeZone,
    )) {
      const typical = await this.pickAt(input, stand);
      if (typical) {
        return {
          itinerary: shiftItinerary(typical, time.getTime() - stand.getTime()),
          typicalTimes: true,
        };
      }
    }
    return null;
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
    const key = `routes:transit:v1:${createHash('sha256')
      .update(
        [
          input.from.lat.toFixed(5),
          input.from.lng.toFixed(5),
          input.to.lat.toFixed(5),
          input.to.lng.toFixed(5),
          input.time.toISOString(),
          input.arriveBy,
          input.car ? 'car' : 'walk',
        ].join(';'),
      )
      .digest('base64url')}`;
    try {
      const cached = await this.redis.get(key);
      if (cached) return JSON.parse(cached) as TransitPlan;
    } catch {
      // Redis down: uncached.
    }
    let plan: TransitPlan;
    try {
      plan = await this.provider.plan(input);
    } catch (error) {
      if (!(error instanceof TransitTimeRejectedError)) throw error;
      // A time MOTIS doesn't plan (outside its loaded days) has no trip;
      // the stand-in weeks may still have one.
      return { itineraries: [], walk: null };
    }
    try {
      await this.redis.set(
        key,
        JSON.stringify(plan),
        'EX',
        this.config.get('TRANSIT_CACHE_SECONDS', { infer: true }),
      );
    } catch (error) {
      this.logger.warn(`Transit cache write failed: ${(error as Error).name}`);
    }
    return plan;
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
