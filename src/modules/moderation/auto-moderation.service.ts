import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import type {
  ReportReason,
  ReportTargetType,
} from '../../generated/prisma/client';
import { lockTrip } from '../trips/trips.service';
import { refreshStopCovers } from '../photos/stop-covers';
import { DAY_MS } from '../places/spot-rules';
import { SpotStateService } from '../places/spot-state.service';
import { ModerationService } from './moderation.service';
import { SEVERE_REASONS } from './reports.dto';
import { TrustService } from '../users/trust.service';

/** What auto-hiding looks at: a custom spot or a photo. */
type HideableType = Extract<ReportTargetType, 'place' | 'photo'>;

/**
 * Reports that act on their own (02-domain-rules.md, "Reports, strikes and
 * appeals"): a custom spot or a photo is hidden at APP_MAP_REPORTS_TO_HIDE
 * counted reports, or at APP_MAP_SEVERE_REPORTS_TO_HIDE severe ones, which
 * also suspend its maker at once until reviewed. Only reports from accounts
 * older than APP_MIN_ACCOUNT_DAYS count; every report still reaches the
 * admin queue. Each hidden item is a strike against its maker; strikes expire
 * after APP_MAP_STRIKE_EXPIRY_DAYS, and APP_MAP_STRIKES_TO_SUSPEND of them
 * suspend the account. Nobody is shown these numbers.
 */
@Injectable()
export class AutoModerationService {
  private readonly logger = new Logger(AutoModerationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly spots: SpotStateService,
    private readonly moderation: ModerationService,
    private readonly trust: TrustService,
  ) {}

  /** After a new report: hides, strikes and suspends when the counts say so. Never fails the report. */
  async afterReport(
    targetType: ReportTargetType,
    targetId: string,
  ): Promise<void> {
    if (targetType !== 'place' && targetType !== 'photo') return;
    try {
      await this.evaluate(targetType, targetId);
    } catch (error) {
      this.logger.warn(
        `Auto-moderation of ${targetType} skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async evaluate(type: HideableType, targetId: string): Promise<void> {
    const target = await this.target(type, targetId);
    if (!target || target.hidden || !target.makerId) return;

    const minAge = this.config.get('APP_MIN_ACCOUNT_DAYS', {
      infer: true,
    });
    const reports = await this.prisma.report.findMany({
      where: {
        targetType: type,
        targetId,
        status: 'open',
        // The maker reporting their own item doesn't count.
        reporterId: { not: target.makerId },
        reporter: {
          createdAt: { lte: new Date(Date.now() - minAge * DAY_MS) },
          status: 'active',
        },
      },
      orderBy: { createdAt: 'asc' },
      select: { reason: true },
    });
    const severe = reports.filter((report) =>
      (SEVERE_REASONS as readonly string[]).includes(report.reason),
    );
    const severeHit =
      severe.length >=
      this.config.get('APP_MAP_SEVERE_REPORTS_TO_HIDE', { infer: true });
    const countHit =
      reports.length >=
      this.config.get('APP_MAP_REPORTS_TO_HIDE', { infer: true });
    if (!severeHit && !countHit) return;

    const reason = severeHit
      ? mostCommon(severe.map((report) => report.reason))
      : mostCommon(reports.map((report) => report.reason));
    const hidden = await this.hide(type, targetId, reason);
    if (!hidden) return;

    await this.prisma.$transaction([
      this.prisma.userStrike.create({
        data: { userId: target.makerId, targetType: type, targetId, reason },
      }),
      // The reports stay open for an admin's review: dismissing them puts the item back.
      this.prisma.report.updateMany({
        where: { targetType: type, targetId, status: 'open' },
        data: { action: 'auto_hide' },
      }),
      this.prisma.adminAuditLog.create({
        data: {
          adminId: null,
          action: 'auto_hide',
          targetType: type,
          targetId,
          note: reason,
        },
      }),
    ]);
    // A strike pauses the star at once.
    await this.trust.refresh([target.makerId]);

    if (severeHit || (await this.strikesReached(target.makerId))) {
      await this.moderation.suspendUser(target.makerId, target.makerId);
    }
  }

  /** Who made it and whether it is hidden already. */
  private async target(
    type: HideableType,
    id: string,
  ): Promise<{ makerId: string | null; hidden: boolean } | null> {
    if (type === 'place') {
      const place = await this.prisma.place.findUnique({
        where: { id },
        select: { source: true, createdById: true, mapState: true },
      });
      if (!place || place.source !== 'user') return null;
      return {
        makerId: place.createdById,
        hidden: place.mapState === 'hidden',
      };
    }
    const photo = await this.prisma.photo.findUnique({
      where: { id },
      select: { uploaderId: true, hiddenAt: true },
    });
    return (
      photo && { makerId: photo.uploaderId, hidden: photo.hiddenAt !== null }
    );
  }

  /** Hides the spot (SpotStateService) or the photo; false when it already was. */
  private async hide(
    type: HideableType,
    id: string,
    reason: ReportReason,
  ): Promise<boolean> {
    if (type === 'place') {
      const change = await this.prisma.$transaction((tx) =>
        this.spots.hide(tx, id, reason),
      );
      if (!change) return false;
      await this.spots.announce(null, [change]);
      return true;
    }
    return this.prisma.$transaction(async (tx) => {
      const photo = await tx.photo.findUnique({
        where: { id },
        select: { tripId: true, markerId: true },
      });
      if (!photo) return false;
      // Trip first, like every other photo write, so locks never cross.
      if (photo.tripId) await lockTrip(tx, photo.tripId);
      const { count } = await tx.photo.updateMany({
        where: { id, hiddenAt: null },
        data: { hiddenAt: new Date() },
      });
      // A hidden cover passes to the stop's next best photo.
      await refreshStopCovers(tx, [photo.markerId]);
      await tx.user.updateMany({
        where: { avatarPhotoId: id },
        data: { avatarPhotoId: null },
      });
      return count === 1;
    });
  }

  /** Whether the strikes that count now reach APP_MAP_STRIKES_TO_SUSPEND. */
  async strikesReached(userId: string): Promise<boolean> {
    return (
      (await this.activeStrikes(userId)) >=
      this.config.get('APP_MAP_STRIKES_TO_SUSPEND', { infer: true })
    );
  }

  /** Strikes not removed and younger than APP_MAP_STRIKE_EXPIRY_DAYS. */
  async activeStrikes(userId: string): Promise<number> {
    const days = this.config.get('APP_MAP_STRIKE_EXPIRY_DAYS', { infer: true });
    return this.prisma.userStrike.count({
      where: {
        userId,
        removedAt: null,
        createdAt: { gt: new Date(Date.now() - days * DAY_MS) },
      },
    });
  }
}

/** The reason most reports gave, the earliest on a tie. */
function mostCommon(reasons: ReportReason[]): ReportReason {
  const counts = new Map<ReportReason, number>();
  for (const reason of reasons)
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  let best = reasons[0];
  for (const [reason, count] of counts) {
    if (count > (counts.get(best) ?? 0)) best = reason;
  }
  return best;
}
