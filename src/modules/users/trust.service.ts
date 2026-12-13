import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PREMIUM_FEATURES } from '../billing/entitlements';

type Db = Pick<PrismaService, '$executeRaw'>;

/**
 * The trust star (Two worlds, 2026-12-13): users.trustedAt, set and cleared by this check. An active account gets it
 * once it is older than APP_TRUST_MIN_ACCOUNT_DAYS (Pro: APP_TRUST_PRO_MIN_ACCOUNT_DAYS), has no active strike, and
 * others confirmed its work: APP_TRUST_MIN_APPROVED_SPOTS approved spots, or APP_TRUST_MIN_PHOTO_LIKES likes on its
 * shown photos. It runs nightly for everyone, and for one person after a spot of theirs is approved or a photo of theirs
 * is liked. A strike clears the star at once ([clear]).
 */
@Injectable()
export class TrustService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Sets or clears the star of these people (everyone when [userIds] is null); returns how many changed. */
  async refresh(
    userIds: string[] | null,
    db: Db = this.prisma,
  ): Promise<number> {
    if (userIds?.length === 0) return 0;
    const days = this.config.get('APP_TRUST_MIN_ACCOUNT_DAYS', { infer: true });
    const proDays = this.config.get('APP_TRUST_PRO_MIN_ACCOUNT_DAYS', {
      infer: true,
    });
    const spots = this.config.get('APP_TRUST_MIN_APPROVED_SPOTS', {
      infer: true,
    });
    const likes = this.config.get('APP_TRUST_MIN_PHOTO_LIKES', { infer: true });
    const strikeDays = this.config.get('APP_MAP_STRIKE_EXPIRY_DAYS', {
      infer: true,
    });
    const devPro = this.config.get('DEV_ACCOUNTS_PRO', { infer: true });
    const who =
      userIds === null
        ? Prisma.sql`true`
        : Prisma.sql`u.id IN (${Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`))})`;
    return db.$executeRaw`
      WITH checked AS (
        SELECT u.id, (
          u.status = 'active'
          AND u."createdAt" <= now() - make_interval(days => CASE WHEN (
            EXISTS (SELECT 1 FROM entitlements e WHERE e."userId" = u.id
              AND e.feature IN (${Prisma.join([...PREMIUM_FEATURES])})
              AND (e."expiresAt" IS NULL OR e."expiresAt" > now()))
            OR (${devPro} AND EXISTS (SELECT 1 FROM auth_identities a WHERE a."userId" = u.id AND a.provider = 'dev'))
          ) THEN ${proDays}::int ELSE ${days}::int END)
          AND NOT EXISTS (SELECT 1 FROM user_strikes s WHERE s."userId" = u.id AND s."removedAt" IS NULL
            AND s."createdAt" > now() - make_interval(days => ${strikeDays}::int))
          AND (
            (SELECT count(*) FROM places p WHERE p."createdById" = u.id
              AND p."approvedAt" IS NOT NULL AND p."spotDeletedAt" IS NULL) >= ${spots}
            OR (SELECT coalesce(sum(ph."likeCount"), 0) FROM photos ph WHERE ph."uploaderId" = u.id
              AND ph.status = 'ready' AND ph."hiddenAt" IS NULL) >= ${likes}
          )
        ) AS trusted
        FROM users u WHERE ${who}
      )
      UPDATE users u SET "trustedAt" = CASE WHEN checked.trusted THEN now() ELSE NULL END
      FROM checked
      WHERE u.id = checked.id AND checked.trusted <> (u."trustedAt" IS NOT NULL)`;
  }

  /** A strike takes the star away at once; the next check gives it back once the strike no longer counts. */
  async clear(userId: string, db: Db = this.prisma): Promise<void> {
    await db.$executeRaw`
      UPDATE users SET "trustedAt" = NULL WHERE id = ${userId}::uuid AND "trustedAt" IS NOT NULL`;
  }
}

/** Global, so likes, spots, moderation and the worker's nightly job share one check. */
@Global()
@Module({ providers: [TrustService], exports: [TrustService] })
export class TrustModule {}
