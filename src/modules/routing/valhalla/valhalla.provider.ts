import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../common/config/env';
import { OSM_ATTRIBUTION } from '../../places/places.dto';
import { decodePolyline, type LatLng } from '../geo';
import {
  type ProviderRoute,
  type RoutingMode,
  RoutingProvider,
  RoutingUnavailableError,
} from '../routing.provider';

const COSTING: Record<RoutingMode, string> = {
  walking: 'pedestrian',
  cycling: 'bicycle',
  driving: 'auto',
};

/**
 * Walking: a boat only where there is no other way (a walk along the Thames
 * took one, islands need one), and mountain paths up to "demanding", not
 * climbing (without them the next valley is a day's walk around).
 */
const COSTING_OPTIONS = {
  pedestrian: { use_ferry: 0.1, max_hiking_difficulty: 3 },
};

/**
 * Second try for pins no way leads to (a closed-off yard, a pedestrian square
 * by car): any well-connected road within 100 m.
 */
const NEARBY = { radius: 100, minimum_reachability: 100 };

/** Valhalla answered within this time, so it is surely awake. */
const AWAKE_MS = 60_000;

/**
 * Our own street routes: the "valhalla" service on Railway's private network
 * (docs/deploy/valhalla.md). It gets the pins and the way of travel, nothing
 * else. FallbackRoutingProvider asks openrouteservice when it can't answer.
 * Logs never contain coordinates.
 */
@Injectable()
export class ValhallaProvider extends RoutingProvider {
  private readonly logger = new Logger(ValhallaProvider.name);
  private answeredAt = 0;

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  /** Whether it can take a route now. Asking also wakes it when it sleeps. */
  async isReady(): Promise<boolean> {
    if (Date.now() - this.answeredAt < AWAKE_MS) return true;
    try {
      const response = await fetch(this.url('/status'), {
        signal: AbortSignal.timeout(
          this.config.get('VALHALLA_READY_MS', { infer: true }),
        ),
      });
      await response.body?.cancel();
      if (response.ok) this.answeredAt = Date.now();
      return response.ok;
    } catch {
      return false;
    }
  }

  async route(points: LatLng[], mode: RoutingMode): Promise<ProviderRoute> {
    const signal = this.timeout();
    const ask = (near?: object) =>
      this.call<ValhallaRoute>('/route', routeBody(points, mode, near), signal);
    const answer = (await ask()) ?? (await ask(NEARBY));
    const legs = answer?.trip?.legs;
    if (legs?.length !== points.length - 1) {
      throw new RoutingUnavailableError('failed');
    }
    const summaries = legs.map(({ summary }) => ({
      distanceMeters: summary.length * 1000,
      durationSeconds: summary.time,
    }));
    return {
      // Each leg starts where the one before ended.
      line: legs.flatMap(({ shape }, i) =>
        decodePolyline(shape, 6).slice(i === 0 ? 0 : 1),
      ),
      distanceMeters: sum(summaries.map((leg) => leg.distanceMeters)),
      durationSeconds: sum(summaries.map((leg) => leg.durationSeconds)),
      legs: summaries,
      attribution: OSM_ATTRIBUTION,
    };
  }

  async matrix(
    points: LatLng[],
    mode: RoutingMode,
  ): Promise<(number | null)[][]> {
    const signal = this.timeout();
    const ask = async (near?: object) => {
      const answer = await this.call<ValhallaMatrix>(
        '/sources_to_targets',
        {
          sources: locations(points, near),
          targets: locations(points, near),
          verbose: false,
          ...travel(mode),
        },
        signal,
      );
      return answer?.sources_to_targets?.durations;
    };
    const first = await ask();
    const durations =
      first && !first.flat().includes(null)
        ? first
        : ((await ask(NEARBY)) ?? first);
    if (durations?.length !== points.length) {
      throw new RoutingUnavailableError('failed');
    }
    return durations;
  }

  /** Null when Valhalla works but finds no way (or refuses the distance). */
  private async call<T>(
    path: string,
    body: object,
    signal: AbortSignal,
  ): Promise<T | null> {
    const started = Date.now();
    try {
      const response = await fetch(this.url(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (response.ok || response.status === 400) this.answeredAt = Date.now();
      if (response.ok) return (await response.json()) as T;
      await response.body?.cancel();
      if (response.status === 400) return null;
      this.failed(path, String(response.status), started);
    } catch (error) {
      this.failed(
        path,
        error instanceof Error ? error.name : 'unknown error',
        started,
      );
    }
    throw new RoutingUnavailableError('failed');
  }

  /** One for both tries: the api has to leave time for openrouteservice. */
  private timeout(): AbortSignal {
    return AbortSignal.timeout(
      this.config.get('VALHALLA_TIMEOUT_MS', { infer: true }),
    );
  }

  private failed(path: string, reason: string, started: number): void {
    // Asks first next time: it may be asleep or restarting.
    this.answeredAt = 0;
    this.logger.warn(
      `Valhalla ${path} failed after ${Date.now() - started} ms: ${reason}`,
    );
  }

  private url(path: string): string {
    const base = this.config.get('VALHALLA_BASE_URL', { infer: true });
    return `${base.replace(/\/+$/, '')}${path}`;
  }
}

/** What Valhalla's /route is asked. */
export const routeBody = (
  points: LatLng[],
  mode: RoutingMode,
  near?: object,
) => ({
  locations: locations(points, near),
  directions_type: 'none',
  ...travel(mode),
});

const travel = (mode: RoutingMode) => ({
  costing: COSTING[mode],
  costing_options: COSTING_OPTIONS,
});

const locations = (points: LatLng[], near: object = {}) =>
  points.map(({ lat, lng }) => ({ lat, lon: lng, ...near }));

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

interface ValhallaRoute {
  trip?: {
    /** `length` in kilometres, `time` in seconds, `shape` with precision 6. */
    legs?: { summary: { length: number; time: number }; shape: string }[];
  };
}

interface ValhallaMatrix {
  sources_to_targets?: { durations?: (number | null)[][] };
}
