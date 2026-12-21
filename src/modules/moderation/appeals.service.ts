import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Env } from '../../common/config/env';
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
import { type Appeal, Prisma } from '../../generated/prisma/client';
import { AppealTokenService } from '../auth/appeal-token.service';
import { EmailService } from '../notifications/email/email.service';
import { thumbUrl } from '../photos/photo-keys';
import type {
  AdminAppealDto,
  AdminAppealsQueryDto,
  AppealDto,
  CreateAppealDto,
  DecideAppealDto,
} from './appeals.dto';
import { ModerationService } from './moderation.service';
import { describeTargets, targetKey } from './report-targets';

/**
 * Appeals (02-domain-rules.md, "Reports, strikes and appeals"): one per
 * hidden spot or photo, from any device, and one per suspension, sent with
 * the appeal token. An admin restores or upholds it; the answer is a center
 * row (spots and photos) or an email (accounts), never a push.
 */
@Injectable()
export class AppealsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly tokens: AppealTokenService,
    private readonly moderation: ModerationService,
    private readonly email: EmailService,
    private readonly storage: StorageService,
    private readonly events: EventEmitter2,
  ) {}

  /** My hidden spot, photo, trip, stop or comment; 404 when it isn't mine or isn't hidden. */
  async create(userId: string, input: CreateAppealDto): Promise<AppealDto> {
    this.assertMessage(input.message);
    const hidden =
      input.targetType === 'place'
        ? await this.prisma.place.count({
            where: {
              id: input.targetId,
              source: 'user',
              createdById: userId,
              mapState: 'hidden',
            },
          })
        : input.targetType === 'marker'
          ? await this.prisma.marker.count({
              where: {
                id: input.targetId,
                createdById: userId,
                hiddenAt: { not: null },
              },
            })
          : input.targetType === 'trip'
            ? await this.prisma.trip.count({
                where: {
                  id: input.targetId,
                  ownerId: userId,
                  hiddenAt: { not: null },
                },
              })
            : input.targetType === 'comment'
              ? await this.prisma.comment.count({
                  where: {
                    id: input.targetId,
                    authorId: userId,
                    deletion: null,
                    hiddenAt: { not: null },
                  },
                })
              : await this.prisma.photo.count({
                  where: {
                    id: input.targetId,
                    uploaderId: userId,
                    hiddenAt: { not: null },
                  },
                });
    if (hidden === 0) throw AppException.notFound();
    return this.insert(userId, input.targetType, input.targetId, input.message);
  }

  /**
   * POST /auth/appeal: the suspended person, signed out, with the appeal
   * token. One appeal per suspension: an open or upheld one is ALREADY_APPEALED.
   */
  async appealSuspension(token: string, message?: string): Promise<AppealDto> {
    const userId = await this.suspended(token);
    this.assertMessage(message);
    const last = await this.prisma.appeal.findFirst({
      where: { userId, targetType: 'user', targetId: userId },
      orderBy: { createdAt: 'desc' },
      select: { status: true },
    });
    if (last && last.status !== 'restored') throw alreadyAppealed();
    return this.insert(userId, 'user', userId, message);
  }

  /** The user behind a valid appeal token, while still suspended. */
  async suspended(token: string): Promise<string> {
    const userId = await this.tokens.verify(token);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { status: true },
    });
    if (user?.status !== 'suspended') {
      throw new AppException(
        ErrorCode.APPEAL_TOKEN_INVALID,
        HttpStatus.UNAUTHORIZED,
      );
    }
    return userId;
  }

  /** Oldest first, like reports, so nothing waits forever. */
  async list(query: AdminAppealsQueryDto): Promise<Page<AdminAppealDto>> {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeCursor(query.cursor) : undefined;
    const rows = await this.prisma.appeal.findMany({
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

  /** Restore or uphold an open appeal; a decided one is 404. */
  async decide(
    adminId: string,
    appealId: string,
    input: DecideAppealDto,
  ): Promise<AdminAppealDto> {
    const appeal = await this.prisma.appeal.findUnique({
      where: { id: appealId },
    });
    if (!appeal || appeal.status !== 'open') throw AppException.notFound();
    const restore = input.decision === 'restore';
    if (restore) {
      if (appeal.targetType === 'user') {
        await this.moderation.restoreUser(appeal.userId);
      } else {
        await this.moderation.restoreContent(appeal);
      }
    }
    const action = restore ? 'appeal_restored' : 'appeal_upheld';
    const decidedAt = new Date();
    const [{ count }] = await this.prisma.$transaction([
      this.prisma.appeal.updateMany({
        where: { id: appeal.id, status: 'open' },
        data: {
          status: restore ? 'restored' : 'upheld',
          decidedById: adminId,
          decidedAt,
        },
      }),
      // The reports that hid it are answered with it.
      this.prisma.report.updateMany({
        where: {
          targetType: appeal.targetType,
          targetId: appeal.targetId,
          status: 'open',
        },
        data: {
          status: restore ? 'dismissed' : 'actioned',
          action,
          reviewedById: adminId,
          reviewedAt: decidedAt,
        },
      }),
      this.prisma.adminAuditLog.create({
        data: {
          adminId,
          action,
          targetType: appeal.targetType,
          targetId: appeal.targetId,
          note: input.note,
        },
      }),
    ]);
    if (count === 1) {
      this.events.emit(
        DomainEvents.APPEAL_DECIDED,
        domainEvent(DomainEvents.APPEAL_DECIDED, adminId, {
          appealId: appeal.id,
        }),
      );
      // A suspended person has no push token: the answer comes by email.
      if (appeal.targetType === 'user') {
        await this.emailAnswer(appeal.userId, restore);
      }
    }
    const updated = await this.prisma.appeal.findUniqueOrThrow({
      where: { id: appeal.id },
    });
    return (await this.toDtos([updated]))[0];
  }

  private async insert(
    userId: string,
    targetType: Appeal['targetType'],
    targetId: string,
    message: string | undefined,
  ): Promise<AppealDto> {
    try {
      const appeal = await this.prisma.appeal.create({
        data: { userId, targetType, targetId, message },
      });
      return toAppealDto(appeal);
    } catch (error) {
      // One appeal per item, whichever device sends it first.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw alreadyAppealed();
      }
      throw error;
    }
  }

  private assertMessage(message: string | undefined): void {
    const max = this.config.get('APP_APPEAL_MAX_CHARS', { infer: true });
    if (message && message.length > max) {
      throw AppException.validation({ message: ['tooLong'] });
    }
  }

  private async emailAnswer(userId: string, restored: boolean): Promise<void> {
    const [identity, user] = await Promise.all([
      this.prisma.authIdentity.findFirst({
        where: { userId, email: { not: null } },
        orderBy: { createdAt: 'asc' },
        select: { email: true },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { locale: true },
      }),
    ]);
    if (!identity?.email || !user) return;
    await this.email.send(
      restored ? 'appeal_restored' : 'appeal_upheld',
      identity.email,
      user.locale,
      {},
    );
  }

  private async toDtos(rows: Appeal[]): Promise<AdminAppealDto[]> {
    if (rows.length === 0) return [];
    const userIds = [...new Set(rows.map((row) => row.userId))];
    const placeIds = rows
      .filter((row) => row.targetType === 'place')
      .map((row) => row.targetId);
    const [infos, users, places] = await Promise.all([
      describeTargets(this.prisma, rows),
      this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, username: true },
      }),
      this.prisma.place.findMany({
        where: { id: { in: placeIds } },
        select: { id: true, hiddenReason: true },
      }),
    ]);
    const userOf = new Map(users.map((user) => [user.id, user]));
    const reasonOf = new Map(places.map((p) => [p.id, p.hiddenReason]));
    return rows.map((row) => {
      const info = infos.get(targetKey(row))!;
      const user = userOf.get(row.userId) ?? { id: row.userId, username: null };
      return {
        id: row.id,
        targetType: row.targetType as AdminAppealDto['targetType'],
        targetId: row.targetId,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        message: row.message,
        user,
        hiddenReason:
          row.targetType === 'place'
            ? (reasonOf.get(row.targetId) ?? null)
            : null,
        decidedAt: row.decidedAt?.toISOString() ?? null,
        target: {
          exists: info.exists,
          owner: user,
          text: info.text,
          thumbUrl: thumbUrl(this.storage, info.photoId),
          tripId: info.tripId,
          hidden: info.hidden,
        },
      };
    });
  }
}

export function toAppealDto(appeal: Appeal): AppealDto {
  return {
    id: appeal.id,
    targetType: appeal.targetType as AppealDto['targetType'],
    targetId: appeal.targetId,
    status: appeal.status,
    createdAt: appeal.createdAt.toISOString(),
  };
}

function alreadyAppealed(): AppException {
  return new AppException(ErrorCode.ALREADY_APPEALED, HttpStatus.CONFLICT);
}
