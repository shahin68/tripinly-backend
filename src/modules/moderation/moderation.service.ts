import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  type Page,
  toPage,
} from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type {
  ModerationAction,
  Report,
  ReportReason,
  ReportTargetType,
} from '../../generated/prisma/client';
import { RefreshTokenService } from '../auth/refresh-token.service';
import { SessionRevocationService } from '../auth/session-revocation.service';
import { MarkersService } from '../markers/markers.service';
import { thumbUrl } from '../photos/photo-keys';
import { PhotosService } from '../photos/photos.service';
import { placeImageThumbUrl } from '../places/place-image-keys';
import { PopularityService } from '../places/popularity.service';
import { SpotStateService } from '../places/spot-state.service';
import { CommentsService } from '../social/comments.service';
import { commentCountOf, countOff } from '../social/comment-deletion';
import { lockTrip, TripsService, userPlaceIds } from '../trips/trips.service';
import { refreshStopCovers } from '../photos/stop-covers';
import {
  describeTargets,
  type TargetInfo,
  targetKey,
  type TargetRef,
} from './report-targets';
import type {
  AdminReportDto,
  AdminReportsQueryDto,
  ReviewAction,
  ReviewReportDto,
} from './reports.dto';
import { TrustService } from '../users/trust.service';

/** A photo, trip or stop just hidden after reports, for its owner's notice (DomainEvents.CONTENT_HIDDEN). */
export interface ContentHidden {
  ownerId: string;
  targetType: 'photo' | 'trip' | 'marker' | 'comment';
  targetId: string;
  reason: ReportReason;
}

type ReportWithReporter = Report & {
  reporter: { id: string; username: string | null } | null;
};

/**
 * Admin review of reports (moderation skill). Every action is written to the
 * audit log and resolves all open reports on the same target.
 */
@Injectable()
export class ModerationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly trips: TripsService,
    private readonly markers: MarkersService,
    private readonly photos: PhotosService,
    private readonly comments: CommentsService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly revocations: SessionRevocationService,
    private readonly events: EventEmitter2,
    private readonly spots: SpotStateService,
    private readonly popularity: PopularityService,
    private readonly trust: TrustService,
  ) {}

  /** Oldest first, so nothing waits forever. */
  async list(query: AdminReportsQueryDto): Promise<Page<AdminReportDto>> {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeCursor(query.cursor) : undefined;
    const rows = await this.prisma.report.findMany({
      where: {
        status: query.status ?? 'open',
        ...(after && {
          OR: [
            { createdAt: { gt: new Date(after.at) } },
            { createdAt: new Date(after.at), id: { gt: after.id } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      include: { reporter: { select: { id: true, username: true } } },
    });
    const dtos = await this.toDtos(rows);
    const byId = new Map(dtos.map((dto) => [dto.id, dto]));
    return toPage(
      rows,
      limit,
      (row) => ({ at: row.createdAt.toISOString(), id: row.id }),
      (row) => byId.get(row.id)!,
    );
  }

  async review(
    adminId: string,
    reportId: string,
    input: ReviewReportDto,
  ): Promise<AdminReportDto> {
    const report = await this.prisma.report.findUnique({
      where: { id: reportId },
    });
    if (!report) throw AppException.notFound();
    const ref: TargetRef = report;
    const info = (await describeTargets(this.prisma, [ref])).get(
      targetKey(ref),
    )!;

    let audited: TargetRef = ref;
    switch (input.action) {
      case 'dismiss':
        // Reports that hid a spot, photo, trip or stop by themselves were wrong: it comes back.
        if (info.hidden && (await this.autoHidden(ref))) {
          await this.restoreContent(ref);
        }
        break;
      case 'hide_content':
        this.requireContent(ref, info, input.action);
        await this.hide(ref, report.reason);
        // A hidden spot, photo, trip or stop is a strike against its maker (AutoModerationService counts them;
        // trips and stops too, Shahin 2026-12-13).
        if (
          info.ownerId &&
          !info.hidden &&
          (ref.targetType === 'place' ||
            ref.targetType === 'photo' ||
            ref.targetType === 'trip' ||
            ref.targetType === 'marker' ||
            ref.targetType === 'comment')
        ) {
          await this.prisma.userStrike.create({
            data: {
              userId: info.ownerId,
              targetType: ref.targetType,
              targetId: ref.targetId,
              reason: report.reason,
            },
          });
          this.announceHidden(
            info.ownerId,
            ref.targetType,
            ref.targetId,
            report.reason,
          );
          await this.trust.refresh([info.ownerId]);
        }
        break;
      case 'delete_content':
        this.requireContent(ref, info, input.action);
        // A deleted Commons image would come back with the next sync; hide it.
        // A custom spot is hidden, never deleted: other people's stops use it.
        if (ref.targetType === 'place_image' || ref.targetType === 'place') {
          throw notApplicable(input.action);
        }
        await this.remove(adminId, ref);
        break;
      case 'suspend_user': {
        if (!info.exists || !info.ownerId) throw notApplicable(input.action);
        await this.suspendUser(adminId, info.ownerId);
        audited = { targetType: 'user', targetId: info.ownerId };
        break;
      }
    }

    const reviewedAt = new Date();
    const action: ModerationAction = input.action;
    await this.prisma.$transaction([
      this.prisma.report.updateMany({
        where: {
          OR: [
            { id: report.id },
            {
              targetType: report.targetType,
              targetId: report.targetId,
              status: 'open',
            },
          ],
        },
        data: {
          status: action === 'dismiss' ? 'dismissed' : 'actioned',
          action,
          reviewedById: adminId,
          reviewedAt,
        },
      }),
      this.prisma.adminAuditLog.create({
        data: {
          adminId,
          action,
          targetType: audited.targetType,
          targetId: audited.targetId,
          reportId: report.id,
          note: input.note,
        },
      }),
    ]);

    const updated = await this.prisma.report.findUniqueOrThrow({
      where: { id: report.id },
      include: { reporter: { select: { id: true, username: true } } },
    });
    return (await this.toDtos([updated]))[0];
  }

  private requireContent(
    ref: TargetRef,
    info: TargetInfo,
    action: ReviewAction,
  ): void {
    if (ref.targetType === 'user') throw notApplicable(action);
    if (!info.exists) throw AppException.notFound();
  }

  /**
   * Hidden content disappears for everyone but admins and its author, who sees
   * it marked hidden. Hiding a public trip or liked marker updates popularity.
   */
  private async hide(ref: TargetRef, reason: ReportReason): Promise<void> {
    const now = new Date();
    switch (ref.targetType) {
      case 'place': {
        const change = await this.prisma.$transaction((tx) =>
          this.spots.hide(tx, ref.targetId, reason),
        );
        if (change) await this.spots.announce(null, [change]);
        return;
      }
      case 'trip':
        await this.setTripHidden(ref.targetId, now);
        return;
      case 'marker':
        await this.setMarkerHidden(ref.targetId, now);
        return;
      case 'photo':
        await this.prisma.$transaction(async (tx) => {
          const { tripId, markerId } = await tx.photo.findUniqueOrThrow({
            where: { id: ref.targetId },
            select: { tripId: true, markerId: true },
          });
          // Trip first, like every other photo write, so locks never cross.
          if (tripId) await lockTrip(tx, tripId);
          await tx.photo.update({
            where: { id: ref.targetId },
            data: { hiddenAt: now },
          });
          // A hidden cover passes to the stop's next best photo.
          await refreshStopCovers(tx, [markerId]);
          // A hidden profile photo stops being the avatar (letter avatar again).
          await tx.user.updateMany({
            where: { avatarPhotoId: ref.targetId },
            data: { avatarPhotoId: null },
          });
        });
        return;
      case 'comment':
        await this.setCommentHidden(ref.targetId, now);
        return;
      case 'place_image':
        await this.prisma.placeImage.updateMany({
          where: { id: ref.targetId, status: { not: 'hidden' } },
          data: { status: 'hidden' },
        });
        return;
      case 'user':
        return;
    }
  }

  private async autoHidden(ref: TargetRef): Promise<boolean> {
    if (
      ref.targetType !== 'place' &&
      ref.targetType !== 'photo' &&
      ref.targetType !== 'trip' &&
      ref.targetType !== 'marker' &&
      ref.targetType !== 'comment'
    ) {
      return false;
    }
    const count = await this.prisma.report.count({
      where: {
        targetType: ref.targetType,
        targetId: ref.targetId,
        status: 'open',
        action: 'auto_hide',
      },
    });
    return count > 0;
  }

  /**
   * A hidden spot, photo, trip or stop back exactly as before (an appeal, or reports that
   * hid it by themselves dismissed), and its strike gone. A new spot gets a
   * fresh APP_SPOT_TRIAL_DAYS; a photo that was a profile photo does not
   * become the avatar again.
   */
  async restoreContent(ref: TargetRef): Promise<void> {
    if (ref.targetType === 'place') {
      const change = await this.prisma.$transaction((tx) =>
        this.spots.restore(tx, ref.targetId),
      );
      if (change) await this.spots.announce(null, [change]);
    } else if (ref.targetType === 'trip') {
      await this.setTripHidden(ref.targetId, null);
    } else if (ref.targetType === 'marker') {
      await this.setMarkerHidden(ref.targetId, null);
    } else if (ref.targetType === 'comment') {
      await this.setCommentHidden(ref.targetId, null);
    } else if (ref.targetType === 'photo') {
      await this.prisma.$transaction(async (tx) => {
        const photo = await tx.photo.findUnique({
          where: { id: ref.targetId },
          select: { tripId: true, markerId: true },
        });
        if (!photo) return;
        if (photo.tripId) await lockTrip(tx, photo.tripId);
        await tx.photo.update({
          where: { id: ref.targetId },
          data: { hiddenAt: null },
        });
        await refreshStopCovers(tx, [photo.markerId]);
      });
    } else {
      return;
    }
    const struck = await this.prisma.userStrike.findMany({
      where: {
        targetType: ref.targetType,
        targetId: ref.targetId,
        removedAt: null,
      },
      select: { userId: true },
    });
    await this.prisma.userStrike.updateMany({
      where: {
        targetType: ref.targetType,
        targetId: ref.targetId,
        removedAt: null,
      },
      data: { removedAt: new Date() },
    });
    // Without that strike the star may come back.
    await this.trust.refresh([...new Set(struck.map((row) => row.userId))]);
  }

  /**
   * Tells the owner of a photo, trip, stop or comment just hidden after reports (a spot tells its maker through its own
   * move): a notice they can open to appeal (Shahin, 2026-12-13; comments and no reason shown, 2026-12-18).
   */
  announceHidden(
    ownerId: string,
    targetType: ReportTargetType,
    targetId: string,
    reason: ReportReason,
  ): void {
    if (
      targetType !== 'photo' &&
      targetType !== 'trip' &&
      targetType !== 'marker' &&
      targetType !== 'comment'
    ) {
      return;
    }
    const data: ContentHidden = { ownerId, targetType, targetId, reason };
    this.events.emit(
      DomainEvents.CONTENT_HIDDEN,
      domainEvent(DomainEvents.CONTENT_HIDDEN, ownerId, data),
    );
  }

  /**
   * Hides a trip ([at]) or brings it back (null): gone for everyone but its owner (and admins), out of Explore and
   * place popularity, and back again; false when nothing changed. Reports, admins and appeals share it.
   */
  async setTripHidden(tripId: string, at: Date | null): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, tripId);
      const { count } = await tx.trip.updateMany({
        where: { id: tripId, hiddenAt: at ? null : { not: null } },
        data: { hiddenAt: at },
      });
      if (count === 1) {
        await this.popularity.recompute(tx, await userPlaceIds(tx, { tripId }));
      }
      return count === 1;
    });
  }

  /**
   * Hides a stop ([at]) or brings it back (null): gone for everyone but whoever added it (and admins), its place's
   * popularity recounted; false when nothing changed. Reports, admins and appeals share it.
   */
  async setMarkerHidden(markerId: string, at: Date | null): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const marker = await tx.marker.findUnique({
        where: { id: markerId },
        select: { tripId: true, placeId: true },
      });
      if (!marker) return false;
      await lockTrip(tx, marker.tripId);
      const { count } = await tx.marker.updateMany({
        where: { id: markerId, hiddenAt: at ? null : { not: null } },
        data: { hiddenAt: at },
      });
      if (count === 1) await this.popularity.recompute(tx, [marker.placeId]);
      return count === 1;
    });
  }

  /**
   * Hides a comment ([at]) or brings it back (null), Shahin 2026-12-18: its writer still sees it, marked with Appeal;
   * everyone else sees the grey "Comment removed" line, its replies stay. Off its stop's comment count while hidden.
   * False when nothing changed. Reports, admins and appeals share it.
   */
  async setCommentHidden(commentId: string, at: Date | null): Promise<boolean> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const comment = await tx.comment.findUnique({
        where: { id: commentId },
        select: { tripId: true, markerId: true, placeId: true, authorId: true },
      });
      if (!comment) return null;
      if (comment.tripId) await lockTrip(tx, comment.tripId);
      const { count } = await tx.comment.updateMany({
        where: {
          id: commentId,
          deletion: null,
          hiddenAt: at ? null : { not: null },
        },
        data: { hiddenAt: at },
      });
      if (count === 0) return null;
      if (comment.markerId) await countOff(tx, [comment.markerId], at ? 1 : -1);
      return {
        ...comment,
        commentCount: await commentCountOf(tx, comment.markerId),
      };
    });
    if (!changed) return false;
    this.events.emit(
      DomainEvents.COMMENT_HIDDEN,
      domainEvent(
        DomainEvents.COMMENT_HIDDEN,
        // Its writer, so people with a block with them hear nothing, as for the comment itself.
        changed.authorId ?? '',
        {
          commentId,
          markerId: changed.markerId,
          placeId: changed.placeId,
          hidden: at !== null,
          commentCount: changed.commentCount,
        },
        changed.tripId ?? undefined,
      ),
    );
    return true;
  }

  /** A suspended account active again; the app greets it once (GET /me welcomeBack). */
  async restoreUser(userId: string): Promise<void> {
    const now = new Date();
    const [, { count }] = await this.prisma.$transaction([
      // An admin gave the account a fresh start (Shahin, 2026-11-29): its
      // strikes go, so one more hidden item doesn't suspend it again. First,
      // while the account still reads as suspended.
      this.prisma.userStrike.updateMany({
        where: { userId, removedAt: null, user: { status: 'suspended' } },
        data: { removedAt: now },
      }),
      this.prisma.user.updateMany({
        where: { id: userId, status: 'suspended' },
        data: { status: 'active', restoredAt: now },
      }),
    ]);
    if (count === 0) return;
    await this.revocations.clear(userId);
    await this.trust.refresh([userId]);
    // Their spots are back on the map.
    await this.spots.dropMapCache();
  }

  /** Hard delete through the owning service, with storage cleanup and events. */
  private async remove(adminId: string, ref: TargetRef): Promise<void> {
    switch (ref.targetType) {
      case 'trip':
        return this.trips.remove(adminId, ref.targetId);
      case 'marker':
        await this.markers.remove(adminId, ref.targetId);
        return;
      case 'photo':
        await this.photos.remove(adminId, ref.targetId);
        return;
      case 'comment':
        await this.comments.remove(adminId, ref.targetId);
        return;
      case 'place_image':
      case 'user':
        return;
    }
  }

  /**
   * Signs the user out everywhere at once and keeps them out; their public
   * content leaves discovery while suspended. [actorId] is the admin, or the
   * user themselves when reports suspended them (AutoModerationService).
   */
  async suspendUser(actorId: string, userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, status: true },
    });
    if (!user || user.status === 'deleting') throw AppException.notFound();
    if (user.role === 'admin') throw AppException.forbidden();
    await this.prisma.user.update({
      where: { id: userId },
      data: { status: 'suspended', trustedAt: null },
    });
    await this.refreshTokens.revokeAll(userId);
    await this.revocations.revoke(userId, ErrorCode.ACCOUNT_SUSPENDED);
    this.events.emit(
      DomainEvents.ACCOUNT_CLOSED,
      domainEvent(DomainEvents.ACCOUNT_CLOSED, actorId, {
        userId,
        reason: 'suspended',
      }),
    );
    // Their spots leave the map with them (LISTED needs an active maker).
    await this.spots.dropMapCache();
  }

  private async toDtos(rows: ReportWithReporter[]): Promise<AdminReportDto[]> {
    if (rows.length === 0) return [];
    const [infos, counts] = await Promise.all([
      describeTargets(this.prisma, rows),
      this.prisma.report.groupBy({
        by: ['targetType', 'targetId'],
        where: {
          status: 'open',
          OR: rows.map((row) => ({
            targetType: row.targetType,
            targetId: row.targetId,
          })),
        },
        _count: { _all: true },
      }),
    ]);
    const countOf = new Map(counts.map((c) => [targetKey(c), c._count._all]));
    const ownerIds = [
      ...new Set(
        [...infos.values()].flatMap((info) =>
          info.ownerId ? [info.ownerId] : [],
        ),
      ),
    ];
    const owners = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: ownerIds } },
          select: { id: true, username: true },
        })
      ).map((user) => [user.id, user]),
    );
    return rows.map((row) => {
      const info = infos.get(targetKey(row))!;
      return {
        id: row.id,
        targetType: row.targetType,
        targetId: row.targetId,
        reason: row.reason,
        details: row.details,
        status: row.status,
        // restore_trip and redelete_account are audit-log only, never on a report.
        action: row.action as AdminReportDto['action'],
        createdAt: row.createdAt.toISOString(),
        reviewedAt: row.reviewedAt?.toISOString() ?? null,
        reporter: row.reporter,
        openReportCount: countOf.get(targetKey(row)) ?? 0,
        target: {
          exists: info.exists,
          owner: info.ownerId ? (owners.get(info.ownerId) ?? null) : null,
          text: info.text,
          thumbUrl:
            thumbUrl(this.storage, info.photoId) ??
            placeImageThumbUrl(this.storage, info.placeImageId),
          tripId: info.tripId,
          hidden: info.hidden,
        },
      };
    });
  }
}

function notApplicable(action: ReviewAction): AppException {
  return new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, {
    fields: { action: [`notApplicable:${action}`] },
  });
}
