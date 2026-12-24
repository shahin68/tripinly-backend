import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import type { StorageService } from '../../common/storage/storage.service';
import { DeletionNotesService } from './deletion-notes.service';

const DAY_MS = 24 * 60 * 60 * 1000;

function notesWith(objects: { key: string; modifiedAt: Date }[]) {
  const deleted: string[] = [];
  const storage = {
    enabled: true,
    list: jest.fn(() => Promise.resolve(objects)),
    deletePrefix: jest.fn((key: string) => {
      deleted.push(key);
      return Promise.resolve(1);
    }),
  } as unknown as StorageService;
  const config = {
    get: () => 30,
  } as unknown as ConfigService<Env, true>;
  return { notes: new DeletionNotesService(storage, config), deleted };
}

describe('DeletionNotesService', () => {
  const now = new Date('2026-12-24T12:00:00Z');

  it('lists notes newest first and removes the ones past APP_DELETED_ACCOUNTS_KEEP_DAYS', async () => {
    const { notes, deleted } = notesWith([
      {
        key: 'deleted-accounts/a',
        modifiedAt: new Date(now.getTime() - 2 * DAY_MS),
      },
      {
        key: 'deleted-accounts/b',
        modifiedAt: new Date(now.getTime() - 31 * DAY_MS),
      },
      {
        key: 'deleted-accounts/c',
        modifiedAt: new Date(now.getTime() - DAY_MS),
      },
    ]);

    expect(await notes.list(now)).toEqual([
      { userId: 'c', deletedAt: new Date(now.getTime() - DAY_MS) },
      { userId: 'a', deletedAt: new Date(now.getTime() - 2 * DAY_MS) },
    ]);
    expect(deleted).toEqual(['deleted-accounts/b']);
  });

  it('keeps nothing without storage', async () => {
    const notes = new DeletionNotesService(
      { enabled: false } as unknown as StorageService,
      { get: () => 30 } as unknown as ConfigService<Env, true>,
    );
    await notes.write('a');
    expect(await notes.list(now)).toEqual([]);
  });
});
