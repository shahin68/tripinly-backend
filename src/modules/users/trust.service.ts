import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '../../generated/prisma/client';
import type { Env } from '../../common/config/env';
import { DomainEvents, domainEvent } from '../../common/events/domain-events';
import { PrismaService } from '../../common/prisma/prisma.service';

type Db = Pick<PrismaService, '$queryRaw'>;

/** A star that changed for its person, as the notice tells it. */
export type TrustChangeKind = 'earned' | 'paused' | 'back';

/** Data of DomainEvents.TRUST_CHANGED. */
export interface TrustChange {
  userId: string;
  change: TrustChangeKind;
}

/**
 * The trust star (Two worlds, 2026-12-13; earned and kept, Shahin 2026-12-13). Earned once (users.trustEarnedAt) by an
 * active account older than APP_TRUST_MIN_ACCOUNT_DAYS, Pro or not, with no active strike, once others confirmed its
 * work: APP_TRUST_MIN_APPROVED_SPOTS approved spots, or APP_TRUST_MIN_PHOTO_LIKES likes on its shown photos. Then it is
 * kept: fewer likes or a deleted spot never take it away. Shown (users.trustedAt) while the account is active and has no
 * strike younger than APP_MAP_STRIKE_EXPIRY_DAYS: a strike pauses it, and it is back when that strike stops counting.
 * Runs nightly for everyone, and for one person after a spot approval, a photo like, a strike, or a strike taken back.
 * Each change tells its person (push and center), except a pause by suspension.
 */
@Injectable()
export class TrustService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly events: EventEmitter2,
  ) {}

  /** Earns, pauses or brings back the star of these people (everyone when [userIds] is null); returns how many changed. */
  async refresh(
    userIds: string[] | null,
    db: Db = this.prisma,
  ): Promise<number> {
    if (userIds?.length === 0) return 0;
    const days = this.config.get('APP_TRUST_MIN_ACCOUNT_DAYS', { infer: true });
    const spots = this.config.get('APP_TRUST_MIN_APPROVED_SPOTS', {
      infer: true,
    });
    const likes = this.config.get('APP_TRUST_MIN_PHOTO_LIKES', { infer: true });
    const strikeDays = this.config.get('APP_MAP_STRIKE_EXPIRY_DAYS', {
      infer: true,
    });
    const who =
      userIds === null
        ? Prisma.sql`true`
        : Prisma.sql`u.id IN (${Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`))})`;
    const changed = await db.$queryRaw<
      { id: string; change: TrustChangeKind; active: boolean }[]
    >`
      WITH clean AS (
        SELECT u.id, u."trustEarnedAt" IS NOT NULL AS "earnedBefore", u."trustedAt" IS NOT NULL AS shown,
          u.status = 'active' AS active,
          (u.status = 'active' AND NOT EXISTS (SELECT 1 FROM user_strikes s WHERE s."userId" = u.id
            AND s."removedAt" IS NULL AND s."createdAt" > now() - make_interval(days => ${strikeDays}::int))) AS clean
        FROM users u WHERE ${who}
      ), checked AS (
        SELECT c.*, c."earnedBefore" OR (c.clean
          AND u."createdAt" <= now() - make_interval(days => ${days}::int)
          AND (
            (SELECT count(*) FROM places p WHERE p."createdById" = u.id
              AND p."approvedAt" IS NOT NULL AND p."spotDeletedAt" IS NULL) >= ${spots}
            OR (SELECT coalesce(sum(ph."likeCount"), 0) FROM photos ph WHERE ph."uploaderId" = u.id
              AND ph.status = 'ready' AND ph."hiddenAt" IS NULL) >= ${likes}
          )) AS earned
        FROM clean c JOIN users u ON u.id = c.id
      )
      UPDATE users u SET
        "trustEarnedAt" = coalesce(u."trustEarnedAt", CASE WHEN checked.earned THEN now() END),
        "trustedAt" = CASE WHEN checked.earned AND checked.clean THEN coalesce(u."trustedAt", now()) END
      FROM checked
      WHERE u.id = checked.id AND (checked.earned AND checked.clean) <> checked.shown
      RETURNING u.id, checked.active,
        CASE WHEN checked.shown THEN 'paused' WHEN checked."earnedBefore" THEN 'back' ELSE 'earned' END AS change`;
    for (const row of changed) {
      // A suspended account can't open the app: it hears nothing now, and "back" once it is let back in.
      if (row.change === 'paused' && !row.active) continue;
      this.events.emit(
        DomainEvents.TRUST_CHANGED,
        domainEvent<TrustChange>(DomainEvents.TRUST_CHANGED, row.id, {
          userId: row.id,
          change: row.change,
        }),
      );
    }
    return changed.length;
  }
}

/** Global, so likes, spots, moderation and the worker's nightly job share one check. */
@Global()
@Module({ providers: [TrustService], exports: [TrustService] })
export class TrustModule {}
