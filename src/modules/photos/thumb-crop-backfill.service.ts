import { Injectable, Logger } from '@nestjs/common';
import sharp from 'sharp';
import { pendingMigrations } from '../../common/prisma/migrations';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { placeImageKeys } from '../places/place-image-keys';
import { PLACE_THUMB_SIZE } from '../places/place-images.service';
import { photoKeys } from './photo-keys';
import { THUMB_SIZE } from './photo-processing.service';
import { attentionThumb } from './thumb-crop';

/** Rows read per round. */
export const THUMB_CROP_BATCH = 50;
/** A progress line every this many pictures. */
export const THUMB_CROP_PROGRESS_EVERY = 1000;
/** How often it looks whether the deploy's database update is done, and for how long at most. */
export const MIGRATIONS_POLL_MS = 10_000;
export const MIGRATIONS_MAX_WAIT_MS = 15 * 60_000;

/**
 * Once per deploy: works out where the thumbs made before thumbCrop existed were cut, for every ready photo and
 * Commons image that has none. It cuts the display copy the same way again (sharp's attention crop looks at the
 * picture scaled to the thumb, so the display copy gives the same cut) and saves only the number; the thumbs stay
 * as they are. One picture at a time, so the worker's memory stays low. A picture whose file can't be read is
 * skipped; the next deploy tries it again.
 */
@Injectable()
export class ThumbCropBackfillService {
  private readonly logger = new Logger(ThumbCropBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async run(
    pollMs = MIGRATIONS_POLL_MS,
    maxWaitMs = MIGRATIONS_MAX_WAIT_MS,
  ): Promise<{ filled: number; skipped: number }> {
    const result = { filled: 0, skipped: 0 };
    if (!this.storage.enabled) return result;
    await this.waitForMigrations(pollMs, maxWaitMs);
    await this.fill(
      (after) =>
        this.prisma.photo.findMany({
          where: { status: 'ready', thumbCrop: null, id: { gt: after } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: THUMB_CROP_BATCH,
        }),
      (id) => photoKeys(id).display,
      THUMB_SIZE,
      async (id, thumbCrop) =>
        (
          await this.prisma.photo.updateMany({
            where: { id, thumbCrop: null },
            data: { thumbCrop },
          })
        ).count,
      result,
    );
    await this.fill(
      (after) =>
        this.prisma.placeImage.findMany({
          where: { status: 'ready', thumbCrop: null, id: { gt: after } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: THUMB_CROP_BATCH,
        }),
      (id) => placeImageKeys(id).display,
      PLACE_THUMB_SIZE,
      async (id, thumbCrop) =>
        (
          await this.prisma.placeImage.updateMany({
            where: { id, thumbCrop: null },
            data: { thumbCrop },
          })
        ).count,
      result,
    );
    return result;
  }

  /**
   * The worker starts with the api on a deploy, while the api's release step is still updating the database (Shahin,
   * 2026-12-07: the first run failed on a column that wasn't there yet). It waits for that update instead of failing.
   */
  private async waitForMigrations(
    pollMs: number,
    maxWaitMs: number,
  ): Promise<void> {
    const until = Date.now() + maxWaitMs;
    for (;;) {
      const pending = await pendingMigrations(this.prisma);
      if (pending.length === 0) return;
      if (Date.now() >= until) {
        throw new Error(
          `the database update didn't finish in ${maxWaitMs / 60_000} minutes: ${pending.join(', ')}`,
        );
      }
      this.logger.log(
        `Thumb crop backfill waits for the database update (${pending.join(', ')})`,
      );
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  private async fill(
    next: (after: string) => Promise<{ id: string }[]>,
    displayKey: (id: string) => string,
    size: number,
    save: (id: string, crop: number) => Promise<number>,
    result: { filled: number; skipped: number },
  ): Promise<void> {
    // Ids go up, so a skipped row isn't read again in this run.
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await next(after);
      for (const { id } of rows) {
        after = id;
        try {
          const crop = await cropOf(
            await this.storage.get(displayKey(id)),
            size,
          );
          result.filled += await save(id, crop);
        } catch (error) {
          result.skipped++;
          this.logger.warn(
            `Thumb crop of ${id} not worked out: ${(error as Error).message}`,
          );
        }
      }
      const done = result.filled + result.skipped;
      if (rows.length > 0 && done % THUMB_CROP_PROGRESS_EVERY < rows.length)
        this.logger.log(
          `Thumb crop backfill: ${result.filled} filled, ${result.skipped} skipped so far`,
        );
      if (rows.length < THUMB_CROP_BATCH) return;
    }
  }
}

/** Where a square thumb of `size` cut from this display copy is cut. */
export async function cropOf(display: Buffer, size: number): Promise<number> {
  const image = sharp(display, { failOn: 'error' });
  const { width, height } = await image.metadata();
  return (await attentionThumb(image, size, width, height)).crop;
}
