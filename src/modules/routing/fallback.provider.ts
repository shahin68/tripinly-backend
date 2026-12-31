import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../common/config/env';
import { REDIS } from '../../common/redis/redis.module';
import type { LatLng } from './geo';
import { OrsProvider } from './ors.provider';
import {
  type ProviderRoute,
  type RoutingMode,
  RoutingProvider,
  RoutingUnavailableError,
} from './routing.provider';
import { ValhallaProvider } from './valhalla/valhalla.provider';

/**
 * Our own Valhalla first, openrouteservice whenever it can't answer (Shahin,
 * 2026-12-31): asleep or starting (known within VALHALLA_READY_MS, and the
 * question wakes it), too slow, down, or no way found. VALHALLA_ENABLED off,
 * everything runs on openrouteservice.
 */
@Injectable()
export class FallbackRoutingProvider extends RoutingProvider {
  private readonly logger = new Logger(FallbackRoutingProvider.name);

  constructor(
    private readonly valhalla: ValhallaProvider,
    private readonly ors: OrsProvider,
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
    if (!this.config.get('VALHALLA_ENABLED', { infer: true })) {
      return ask(this.ors);
    }
    let reason = 'was asleep or starting';
    if (await this.valhalla.isReady()) {
      try {
        const answer = await ask(this.valhalla);
        await this.count('valhalla');
        return answer;
      } catch (error) {
        if (!(error instanceof RoutingUnavailableError)) throw error;
        reason = 'had no answer';
      }
    }
    const share = await this.count('ors');
    this.logger.warn(
      `openrouteservice takes a ${what}: Valhalla ${reason}${share}`,
    );
    return ask(this.ors);
  }

  /** Today's share of openrouteservice, to see when Valhalla should be kept warm. */
  private async count(answeredBy: 'valhalla' | 'ors'): Promise<string> {
    const key = `routing:answered:${new Date().toISOString().slice(0, 10)}`;
    try {
      await this.redis.hincrby(key, answeredBy, 1);
      await this.redis.expire(key, 2 * 86_400);
      if (answeredBy === 'valhalla') return '';
      const { valhalla = 0, ors = 0 } = await this.redis.hgetall(key);
      return ` (${ors} of ${Number(ors) + Number(valhalla)} today)`;
    } catch {
      // Without Redis there is only the reason.
      return '';
    }
  }
}
