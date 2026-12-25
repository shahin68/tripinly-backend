import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { StorageService } from '../../common/storage/storage.service';

const PREFIX = 'deleted-accounts/';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DeletionNote {
  userId: string;
  deletedAt: Date;
}

/**
 * A note per deleted account, kept in storage (outside the database) for
 * APP_DELETED_ACCOUNTS_KEEP_DAYS: only the account id and the time, nothing
 * personal. A database restored from a backup brings deleted accounts back;
 * these notes say which ones to delete again, and keep their trips from being
 * copied back (docs/cookbook.md, "Backups and restores").
 */
@Injectable()
export class DeletionNotesService {
  private readonly keepMs: number;

  constructor(
    private readonly storage: StorageService,
    config: ConfigService<Env, true>,
  ) {
    this.keepMs =
      config.get('APP_DELETED_ACCOUNTS_KEEP_DAYS', { infer: true }) * DAY_MS;
  }

  /** Written before any of the account's rows go. Skipped without storage (local). */
  async write(userId: string): Promise<void> {
    if (!this.storage.enabled) return;
    await this.storage.put(`${PREFIX}${userId}`, Buffer.alloc(0), 'text/plain');
  }

  /** The notes still kept, newest first; older ones are removed on the way. */
  async list(now = new Date()): Promise<DeletionNote[]> {
    if (!this.storage.enabled) return [];
    const notes: DeletionNote[] = [];
    for (const { key, modifiedAt } of await this.storage.list(PREFIX)) {
      if (now.getTime() - modifiedAt.getTime() > this.keepMs) {
        await this.storage.deletePrefix(key);
      } else {
        notes.push({ userId: key.slice(PREFIX.length), deletedAt: modifiedAt });
      }
    }
    return notes.sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime());
  }
}
