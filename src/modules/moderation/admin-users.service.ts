import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { ReportReason } from '../../generated/prisma/client';
import { AutoModerationService } from './auto-moderation.service';
import { ModerationService } from './moderation.service';
import type { AdminStrikeDto } from './reports.dto';
import { TrustService } from '../users/trust.service';

/**
 * An admin strikes or suspends anyone, any time, with or without a report
 * (02-domain-rules.md, "Reports, strikes and appeals"): for example people who
 * ganged up with false reports. Both go in the audit log.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly moderation: ModerationService,
    private readonly autoModeration: AutoModerationService,
    private readonly trust: TrustService,
  ) {}

  /** One strike against the account itself; APP_MAP_STRIKES_TO_SUSPEND of them suspend it, as always. */
  async strike(
    adminId: string,
    userId: string,
    input: { reason: ReportReason; note?: string },
  ): Promise<AdminStrikeDto> {
    const user = await this.target(userId);
    await this.prisma.$transaction([
      this.prisma.userStrike.create({
        data: {
          userId,
          targetType: 'user',
          targetId: userId,
          reason: input.reason,
        },
      }),
      this.prisma.adminAuditLog.create({
        data: {
          adminId,
          action: 'strike_user',
          targetType: 'user',
          targetId: userId,
          note: input.note ?? input.reason,
        },
      }),
    ]);
    await this.trust.refresh([userId]);
    let suspended = user.status === 'suspended';
    if (!suspended && (await this.autoModeration.strikesReached(userId))) {
      await this.moderation.suspendUser(adminId, userId);
      suspended = true;
    }
    return {
      activeStrikes: await this.autoModeration.activeStrikes(userId),
      suspended,
    };
  }

  /** Suspends at once; an appeal can still bring the account back. */
  async suspend(
    adminId: string,
    userId: string,
    note: string | undefined,
  ): Promise<void> {
    const user = await this.target(userId);
    if (user.status === 'suspended') return;
    await this.moderation.suspendUser(adminId, userId);
    await this.prisma.adminAuditLog.create({
      data: {
        adminId,
        action: 'suspend_user',
        targetType: 'user',
        targetId: userId,
        note,
      },
    });
  }

  /** 404 for a missing or deleting account, 403 for another admin. */
  private async target(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, status: true },
    });
    if (!user || user.status === 'deleting') throw AppException.notFound();
    if (user.role === 'admin') throw AppException.forbidden();
    return user;
  }
}
