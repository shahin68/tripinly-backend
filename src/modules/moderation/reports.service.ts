import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../common/prisma/prisma.service';
import { type Report, Prisma } from '../../generated/prisma/client';
import { PlaceMatchingService } from '../places/place-matching.service';
import { TripAccessService } from '../trips/trip-access.service';
import { AutoModerationService } from './auto-moderation.service';
import {
  type CreateReportDto,
  REASON_TARGETS,
  type ReportDto,
} from './reports.dto';

/**
 * Report intake (moderation skill). The reporter must be able to see what
 * they report; reporting hides nothing by itself.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly places: PlaceMatchingService,
    private readonly config: ConfigService<Env, true>,
    private readonly autoModeration: AutoModerationService,
  ) {}

  /** `created` is false when an open report by this user already existed. */
  async create(
    userId: string,
    input: CreateReportDto,
  ): Promise<{ report: ReportDto; created: boolean }> {
    this.assertFits(input);
    await this.assertCanSee(userId, input);
    const existing = await this.openReport(userId, input);
    if (existing) return { report: toReportDto(existing), created: false };
    try {
      const report = await this.prisma.report.create({
        data: {
          reporterId: userId,
          targetType: input.targetType,
          targetId: input.targetId,
          reason: input.reason,
          details: input.details,
        },
      });
      // Counting reports may hide the item and suspend its maker; never fails the report.
      await this.autoModeration.afterReport(input.targetType, input.targetId);
      return { report: toReportDto(report), created: true };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const report = (await this.openReport(userId, input))!;
        return { report: toReportDto(report), created: false };
      }
      throw error;
    }
  }

  /** A reason only some targets offer (fake_place: spots), and the note limit. */
  private assertFits(input: CreateReportDto): void {
    const fields: Record<string, string[]> = {};
    const targets = REASON_TARGETS[input.reason];
    if (targets && !targets.includes(input.targetType)) {
      fields.reason = ['notApplicable'];
    }
    const max = this.config.get('APP_REPORT_NOTE_MAX_CHARS', { infer: true });
    if (input.details && input.details.length > max) {
      fields.details = ['tooLong'];
    }
    if (Object.keys(fields).length > 0) throw AppException.validation(fields);
  }

  private openReport(
    userId: string,
    input: CreateReportDto,
  ): Promise<Report | null> {
    return this.prisma.report.findFirst({
      where: {
        reporterId: userId,
        targetType: input.targetType,
        targetId: input.targetId,
        status: 'open',
      },
    });
  }

  /**
   * NOT_FOUND unless the reporter can view the target. A user can be reported
   * even across a block, so blocking and reporting work in either order.
   */
  private async assertCanSee(
    userId: string,
    input: CreateReportDto,
  ): Promise<void> {
    switch (input.targetType) {
      case 'user': {
        const target = await this.prisma.user.findFirst({
          where: { id: input.targetId, onboardedAt: { not: null } },
          select: { id: true },
        });
        if (!target || target.id === userId) throw AppException.notFound();
        return;
      }
      case 'trip':
        await this.access.assert(userId, input.targetId, 'view');
        return;
      case 'marker':
        await this.access.assertForMarker(userId, input.targetId, 'view');
        return;
      case 'photo': {
        const photo = await this.prisma.photo.findUnique({
          where: { id: input.targetId },
          select: {
            tripId: true,
            placeId: true,
            uploaderId: true,
            hiddenAt: true,
            status: true,
          },
        });
        if (!photo || photo.status !== 'ready') throw AppException.notFound();
        if (photo.tripId) {
          await this.access.assert(userId, photo.tripId, 'view');
        } else if (photo.placeId) {
          await this.places.assertVisible(this.prisma, userId, photo.placeId);
        } else {
          // A profile photo: reportable while it is someone's avatar.
          const shown = await this.prisma.user.count({
            where: { avatarPhotoId: input.targetId, status: 'active' },
          });
          if (shown === 0) throw AppException.notFound();
        }
        if (photo.hiddenAt && photo.uploaderId !== userId) {
          throw AppException.notFound();
        }
        return;
      }
      case 'comment': {
        const comment = await this.prisma.comment.findUnique({
          where: { id: input.targetId },
          select: {
            markerId: true,
            placeId: true,
            authorId: true,
            hiddenAt: true,
            deletion: true,
          },
        });
        if (!comment || comment.deletion) throw AppException.notFound();
        if (comment.markerId) {
          await this.access.assertForMarker(userId, comment.markerId, 'view');
        } else {
          // A spot comment: whoever sees the spot (Two worlds, 2026-12-13).
          await this.places.assertVisible(
            this.prisma,
            userId,
            comment.placeId!,
          );
        }
        if (comment.hiddenAt && comment.authorId !== userId) {
          throw AppException.notFound();
        }
        return;
      }
      case 'place': {
        // Only custom spots: OSM places have nothing of a person's to report.
        const place = await this.prisma.place.findUnique({
          where: { id: input.targetId },
          select: { source: true, createdById: true },
        });
        if (!place || place.source !== 'user' || place.createdById === userId) {
          throw AppException.notFound();
        }
        await this.places.assertVisible(this.prisma, userId, input.targetId);
        return;
      }
      case 'place_image': {
        // Commons images are shown to everyone once ready on an active place.
        const image = await this.prisma.placeImage.findFirst({
          where: {
            id: input.targetId,
            status: 'ready',
            place: { isActive: true },
          },
          select: { id: true },
        });
        if (!image) throw AppException.notFound();
        return;
      }
    }
  }
}

export function toReportDto(report: Report): ReportDto {
  return {
    id: report.id,
    targetType: report.targetType,
    targetId: report.targetId,
    reason: report.reason,
    status: report.status,
    createdAt: report.createdAt.toISOString(),
  };
}
