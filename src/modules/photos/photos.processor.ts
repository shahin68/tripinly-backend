import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { CardBackfillService } from './card-backfill.service';
import { PhotoCleanupService } from './photo-cleanup.service';
import { PhotoProcessingService } from './photo-processing.service';
import {
  type DeleteFilesJob,
  PhotoJobs,
  PHOTOS_QUEUE,
  type ProcessJob,
} from './photos.queue';
import { ThumbCropBackfillService } from './thumb-crop-backfill.service';

/** The once-per-deploy jobs, as the logs name them. */
const BACKFILL_LABELS: Record<string, string | undefined> = {
  [PhotoJobs.BACKFILL_THUMB_CROP]: 'Thumb crop',
  [PhotoJobs.BACKFILL_CARDS]: 'Card photo',
};

@Processor(PHOTOS_QUEUE, { concurrency: 4 })
export class PhotosProcessor extends WorkerHost {
  private readonly logger = new Logger(PhotosProcessor.name);

  constructor(
    private readonly processing: PhotoProcessingService,
    private readonly cleanup: PhotoCleanupService,
    private readonly thumbCrops: ThumbCropBackfillService,
    private readonly cards: CardBackfillService,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case PhotoJobs.PROCESS:
        return this.processing.process((job.data as ProcessJob).photoId);
      case PhotoJobs.DELETE_FILES:
        return this.cleanup.deleteFiles((job.data as DeleteFilesJob).photoIds);
      case PhotoJobs.CLEANUP:
        return this.cleanup.removeStale();
      case PhotoJobs.BACKFILL_THUMB_CROP: {
        this.logger.log(
          `Thumb crop backfill started (try ${job.attemptsMade + 1})`,
        );
        const result = await this.thumbCrops.run();
        this.logger.log(
          `Thumb crop backfill: ${result.filled} filled, ${result.skipped} skipped (next deploy tries them again)`,
        );
        return result;
      }
      case PhotoJobs.BACKFILL_CARDS: {
        this.logger.log(
          `Card photo backfill started (try ${job.attemptsMade + 1})`,
        );
        const result = await this.cards.run();
        this.logger.log(
          `Card photo backfill: ${result.made} made, ${result.skipped} skipped (next deploy tries them again)`,
        );
        return result;
      }
      default:
        throw new Error(`unknown photos job ${job.name}`);
    }
  }

  /** A processing job that won't be retried again leaves the photo failed. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error): Promise<void> {
    const backfill = job && BACKFILL_LABELS[job.name];
    if (backfill) {
      const left = (job.opts.attempts ?? 1) - job.attemptsMade;
      this.logger.error(
        `${backfill} backfill failed: ${error.message} (${left > 0 ? `tries again, ${left} tries left` : 'no tries left, the next deploy runs it again'})`,
      );
      return;
    }
    if (!job || job.name !== PhotoJobs.PROCESS) return;
    const final =
      error.name === 'UnrecoverableError' ||
      job.attemptsMade >= (job.opts.attempts ?? 1);
    if (final) {
      await this.processing.markFailed(
        (job.data as ProcessJob).photoId,
        error.message,
      );
    }
  }
}
