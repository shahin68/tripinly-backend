import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AccountService } from './account.service';
import type { DeletedAccountDto } from './admin-backups.dto';
import { DeletionNotesService } from './deletion-notes.service';

/**
 * After a restore of the whole database from a backup: which deleted accounts
 * it brought back, and deleting them again (docs/cookbook.md, "Backups and
 * restores").
 */
@Injectable()
export class AdminBackupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notes: DeletionNotesService,
    private readonly accounts: AccountService,
  ) {}

  async deletedAccounts(): Promise<DeletedAccountDto[]> {
    const notes = await this.notes.list();
    const rows = await this.prisma.user.findMany({
      where: { id: { in: notes.map((note) => note.userId) } },
      select: { id: true, status: true },
    });
    const status = new Map(rows.map((row) => [row.id, row.status]));
    return notes.map((note) => {
      const now = status.get(note.userId);
      return {
        userId: note.userId,
        deletedAt: note.deletedAt.toISOString(),
        state: !now ? 'gone' : now === 'deleting' ? 'deleting' : 'back',
      };
    });
  }

  /** Deletes again every deleted account that is back. Each goes in the audit log. */
  async deleteAgain(adminId: string): Promise<number> {
    const back = (await this.deletedAccounts()).filter(
      (account) => account.state === 'back',
    );
    for (const { userId } of back) {
      await this.accounts.deleteAgain(userId);
      await this.prisma.adminAuditLog.create({
        data: {
          adminId,
          action: 'redelete_account',
          targetType: 'user',
          targetId: userId,
        },
      });
    }
    return back.length;
  }
}
