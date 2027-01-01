import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../common/config/env';
import { REDIS } from '../../common/redis/redis.module';
import type { LatLng } from './geo';
import { OrsProvider } from './ors.provider';
import {
  OwnOrsProvider,
  OwnOrsUnavailableError,
} from './own-ors/own-ors.provider';
import {
  type ProviderRoute,
  type RoutingMode,
  RoutingProvider,
  RoutingUnavailableError,
} from './routing.provider';

/**
 * Our own openrouteservice first, the free one whenever ours can't answer
 * (Shahin, 2027-01-02): in a country we have no map of, asleep or starting,
 * too slow, down, no way found, or a faster way may leave our map.
 * OWN_ORS_ENABLED off, everything runs on the free one.
 */
@Injectable()
export class FallbackRoutingProvider extends RoutingProvider {
  private readonly logger = new Logger(FallbackRoutingProvider.name);

  constructor(
    private readonly own: OwnOrsProvider,
    private readonly free: OrsProvider,
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    super();
  }

  route(points: LatLng[], mode: RoutingMode): Promise<ProviderRoute> {
    return this.first(`${mode} route`, (from) => from.route(points, mode));
  }

  matrix(points: LatLng[], mode: RoutingMode): Promise<(number | null)[][]> {
    return this.first(`${mode} travel times`, (from) =>
      from.matrix(points, mode),
    );
  }

  private async first<T>(
    what: string,
    ask: (from: RoutingProvider) => Promise<T>,
  ): Promise<T> {
    if (!this.config.get('OWN_ORS_ENABLED', { infer: true })) {
      return ask(this.free);
    }
    try {
      const answer = await ask(this.own);
      await this.count('own');
      return answer;
    } catch (error) {
      const reason =
        error instanceof OwnOrsUnavailableError
          ? error.reason
          : error instanceof RoutingUnavailableError
            ? 'had no answer'
            : null;
      if (!reason) throw error;
      if (!(error instanceof OwnOrsUnavailableError && error.isElsewhere)) {
        const share = await this.count('free');
        this.logger.log(
          `The free openrouteservice takes a ${what}, ours: ${reason}${share}`,
        );
      }
    }
    return ask(this.free);
  }

  /** Today's share of the free service within our countries. */
  private async count(answeredBy: 'own' | 'free'): Promise<string> {
    const key = `routing:answered:${new Date().toISOString().slice(0, 10)}`;
    try {
      await this.redis.hincrby(key, answeredBy, 1);
      await this.redis.expire(key, 2 * 86_400);
      if (answeredBy === 'own') return '';
      const { own = 0, free = 0 } = await this.redis.hgetall(key);
      return ` (${free} of ${Number(own) + Number(free)} today)`;
    } catch {
      // Without Redis there is only the reason.
      return '';
    }
  }
}
