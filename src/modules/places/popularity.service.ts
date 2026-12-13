import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import type { Prisma } from '../../generated/prisma/client';
import { recomputeAllPopularity, recomputePopularity } from './popularity';

type Tx = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * Recomputes places' popularity (their counted flames, see popularity.ts) with
 * today's APP_MIN_ACCOUNT_DAYS, so no caller passes the age itself.
 */
@Injectable()
export class PopularityService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  /** After any change that can move these places' popularity (popularity.ts lists them). */
  recompute(tx: Tx, placeIds: Iterable<string>): Promise<void> {
    return recomputePopularity(tx, placeIds, this.minAccountDays());
  }

  /** Nightly: every place's, which also counts flames whose accounts got old enough. */
  recomputeAll(tx: Tx): Promise<number> {
    return recomputeAllPopularity(tx, this.minAccountDays());
  }

  private minAccountDays(): number {
    return this.config.get('APP_MIN_ACCOUNT_DAYS', { infer: true });
  }
}

/** Global, like Prisma: every module that changes flames, stops or trips recomputes popularity. */
@Global()
@Module({ providers: [PopularityService], exports: [PopularityService] })
export class PopularityModule {}
