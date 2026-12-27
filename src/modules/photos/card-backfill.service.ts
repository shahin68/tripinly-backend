import { Injectable, Logger } from '@nestjs/common';
import sharp from 'sharp';
import {
  MIGRATIONS_MAX_WAIT_MS,
  MIGRATIONS_POLL_MS,
  waitForMigrations,
} from '../../common/prisma/migrations';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { placeImageKeys } from '../places/place-image-keys';
import { photoKeys } from './photo-keys';
import { THUMB_SIZE } from './photo-processing.service';
import { cropOf } from './thumb-crop-backfill.service';
import { cardCopy } from './thumb-crop';

/** Rows read per round. */
export const CARD_BATCH = 50;
/** A progress line every this many pictures. */
export const CARD_PROGRESS_EVERY = 1000;

interface CardRow {
  id: string;
  thumbCrop: number | null;
}

/** The rows of one table that need a card, and how to mark one done. */
interface CardSource {
  next(after: string): Promise<CardRow[]>;
  keys(id: string): { display: string; card: string };
  /** False when the row is gone, no longer ready, or got its card meanwhile. */
  save(id: string): Promise<boolean>;
  hasCard(id: string): Promise<boolean>;
}

/**
 * Once per deploy: makes the 640 px card copy of every ready photo and Commons image from before that size existed
 * (Shahin, 2026-12-28), cut from the display copy where its thumb was cut. The picture's credit (XMP) stays in the
 * copy. One picture at a time, so the worker's memory stays low, and a new deploy carries on where this one stopped.
 * A picture whose file can't be read is skipped; the next deploy tries it again.
 */
@Injectable()
export class CardBackfillService {
  private readonly logger = new Logger(CardBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async run(
    pollMs = MIGRATIONS_POLL_MS,
    maxWaitMs = MIGRATIONS_MAX_WAIT_MS,
  ): Promise<{ made: number; skipped: number }> {
    const result = { made: 0, skipped: 0 };
    if (!this.storage.enabled) return result;
    await waitForMigrations(
      this.prisma,
      (pending) =>
        this.logger.log(
          `Card photo backfill waits for the database update (${pending})`,
        ),
      pollMs,
      maxWaitMs,
    );
    const missing = { status: 'ready', hasCard: false } as const;
    const page = {
      select: { id: true, thumbCrop: true },
      orderBy: { id: 'asc' },
      take: CARD_BATCH,
    } as const;
    await this.fill(
      {
        next: (after) =>
          this.prisma.photo.findMany({
            where: { ...missing, id: { gt: after } },
            ...page,
          }),
        keys: photoKeys,
        save: async (id) =>
          (
            await this.prisma.photo.updateMany({
              where: { ...missing, id },
              data: { hasCard: true },
            })
          ).count > 0,
        hasCard: async (id) =>
          (await this.prisma.photo.count({ where: { id, hasCard: true } })) > 0,
      },
      result,
    );
    await this.fill(
      {
        next: (after) =>
          this.prisma.placeImage.findMany({
            where: { ...missing, id: { gt: after } },
            ...page,
          }),
        keys: placeImageKeys,
        save: async (id) =>
          (
            await this.prisma.placeImage.updateMany({
              where: { ...missing, id },
              data: { hasCard: true },
            })
          ).count > 0,
        hasCard: async (id) =>
          (await this.prisma.placeImage.count({
            where: { id, hasCard: true },
          })) > 0,
      },
      result,
    );
    return result;
  }

  private async fill(
    source: CardSource,
    result: { made: number; skipped: number },
  ): Promise<void> {
    // Ids go up, so a skipped row isn't read again in this run.
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await source.next(after);
      for (const row of rows) {
        after = row.id;
        try {
          if (await this.make(source, row)) result.made++;
        } catch (error) {
          result.skipped++;
          this.logger.warn(
            `Card photo of ${row.id} not made: ${(error as Error).message}`,
          );
        }
      }
      const done = result.made + result.skipped;
      if (rows.length > 0 && done % CARD_PROGRESS_EVERY < rows.length)
        this.logger.log(
          `Card photo backfill: ${result.made} made, ${result.skipped} skipped so far`,
        );
      if (rows.length < CARD_BATCH) return;
    }
  }

  private async make(source: CardSource, row: CardRow): Promise<boolean> {
    const keys = source.keys(row.id);
    const display = await this.storage.get(keys.display);
    const image = sharp(display, { failOn: 'error' });
    const { width, height } = await image.metadata();
    const crop = row.thumbCrop ?? (await cropOf(display, THUMB_SIZE));
    const card = await cardCopy(image.keepXmp(), crop, width, height);
    await this.storage.put(keys.card, card, 'image/webp');
    if (await source.save(row.id)) return true;
    // Deleted or taken down while we worked, after its files were removed: don't leave this one behind.
    if (!(await source.hasCard(row.id)))
      await this.storage.deletePrefix(keys.card);
    return false;
  }
}
