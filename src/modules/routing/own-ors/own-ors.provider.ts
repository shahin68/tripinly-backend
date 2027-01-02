import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../common/config/env';
import type { LatLng } from '../geo';
import {
  directionsBody,
  directionsPath,
  matrixBody,
  matrixPath,
  ORS_PROFILES,
  readDirections,
  readMatrix,
} from '../ors-api';
import {
  type ProviderRoute,
  type RoutingMode,
  RoutingProvider,
} from '../routing.provider';
import { Border, type Ring, TOP_SPEED_KMH } from './own-ors-border';

/** It answered within this time, so it is surely awake. */
const AWAKE_MS = 60_000;
/** How long its list of countries counts for places outside all of them. */
const COUNTRIES_MS = 60 * 60_000;

/** Why our own openrouteservice left a route to the free one. */
export class OwnOrsUnavailableError extends Error {
  constructor(
    readonly reason: string,
    /** In none of our countries, so not ours to answer. */
    readonly isElsewhere = false,
  ) {
    super(reason);
  }
}

/** What the "ors" service answers on /countries. */
export interface ServedCountry {
  name: string;
  border: Ring[];
}

/**
 * Our own copy of openrouteservice: the "ors" service on Railway's private
 * network (docs/deploy/own-ors.md), one map per country. It gets the pins and
 * the way of travel, nothing else. It answers only where its map surely has
 * the fastest way; FallbackRoutingProvider asks the free openrouteservice for
 * the rest. Logs never contain coordinates.
 */
@Injectable()
export class OwnOrsProvider extends RoutingProvider {
  private countries: { name: string; border: Border }[] = [];
  private askedAt = 0;
  private answeredAt = 0;

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  async route(points: LatLng[], mode: RoutingMode): Promise<ProviderRoute> {
    const { profile, border } = await this.mapFor(points, mode);
    const answer = await this.call(
      directionsPath(profile),
      directionsBody(points),
    );
    const route = readDirections(answer, points);
    this.assertFastest(
      border,
      points,
      route.legs.map((leg, i) => ({
        from: i,
        to: i + 1,
        seconds: leg.durationSeconds,
      })),
      mode,
    );
    return route;
  }

  async matrix(
    points: LatLng[],
    mode: RoutingMode,
  ): Promise<(number | null)[][]> {
    const { profile, border } = await this.mapFor(points, mode);
    const answer = await this.call(matrixPath(profile), matrixBody(points));
    const durations = readMatrix(answer, points);
    this.assertFastest(
      border,
      points,
      durations.flatMap((row, from) =>
        row.flatMap((seconds, to) =>
          // No way inside the map: there may be one outside.
          from === to ? [] : [{ from, to, seconds: seconds ?? Infinity }],
        ),
      ),
      mode,
    );
    return durations;
  }

  private assertFastest(
    border: Border,
    points: LatLng[],
    trips: { from: number; to: number; seconds: number }[],
    mode: RoutingMode,
  ): void {
    const topSpeed =
      mode === 'driving'
        ? this.config.get('OWN_ORS_TOP_SPEED_KMH', { infer: true })
        : TOP_SPEED_KMH[mode];
    if (border.couldBeFasterOutside(points, trips, topSpeed)) {
      throw new OwnOrsUnavailableError('a way outside its map may be faster');
    }
  }

  /** The map that holds every stop, once the service is awake. */
  private async mapFor(
    points: LatLng[],
    mode: RoutingMode,
  ): Promise<{ profile: string; border: Border }> {
    const find = () => {
      const holding = this.countries.filter(({ border }) =>
        points.every((point) => border.contains(point)),
      );
      if (holding.length < 2) return holding[0];
      // Maps reach into their neighbours: the one that goes on farthest around the stops.
      return holding
        .map((country) => ({ country, depth: country.border.depth(points) }))
        .sort((a, b) => b.depth - a.depth)[0].country;
    };
    const now = Date.now();
    // Places outside our countries must not wake it each time.
    if (find() ? now - this.answeredAt > AWAKE_MS : this.isListOld(now)) {
      await this.askCountries();
    }
    const country = find();
    if (!country) throw new OwnOrsUnavailableError('no map of this area', true);
    return {
      profile: `${country.name}-${ORS_PROFILES[mode]}`,
      border: country.border,
    };
  }

  private isListOld(now: number): boolean {
    return now - this.askedAt > COUNTRIES_MS;
  }

  /** Asking also wakes it when it sleeps. */
  private async askCountries(): Promise<void> {
    try {
      const response = await fetch(this.url('/countries'), {
        signal: AbortSignal.timeout(
          this.config.get('OWN_ORS_READY_MS', { infer: true }),
        ),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(String(response.status));
      }
      const served = (await response.json()) as ServedCountry[];
      this.countries = served.map(({ name, border }) => ({
        name,
        border: new Border(border),
      }));
      this.askedAt = this.answeredAt = Date.now();
    } catch {
      throw new OwnOrsUnavailableError('was asleep or starting');
    }
  }

  private async call(path: string, body: object): Promise<unknown> {
    const started = Date.now();
    let reason: string;
    try {
      const response = await fetch(this.url(`/ors${path}`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, application/geo+json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(
          this.config.get('OWN_ORS_TIMEOUT_MS', { infer: true }),
        ),
      });
      // Otherwise asks first next time: it may be restarting.
      this.answeredAt = response.status < 500 ? Date.now() : 0;
      if (response.ok) return await response.json();
      await response.body?.cancel();
      reason =
        response.status === 404
          ? 'found no way'
          : `answered ${response.status}`;
    } catch (error) {
      this.answeredAt = 0;
      reason = `failed (${error instanceof Error ? error.name : 'unknown error'})`;
    }
    throw new OwnOrsUnavailableError(
      `${reason} after ${Date.now() - started} ms`,
    );
  }

  private url(path: string): string {
    const base = this.config.get('OWN_ORS_BASE_URL', { infer: true });
    return `${base.replace(/\/+$/, '')}${path}`;
  }
}
