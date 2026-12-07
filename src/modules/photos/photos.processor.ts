import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PhotoCleanupService } from './photo-cleanup.service';
import { PhotoProcessingService } from './photo-processing.service';
import {
  type DeleteFilesJob,
  PhotoJobs,
  PHOTOS_QUEUE,
  type ProcessJob,
} from './photos.queue';
import { ThumbCropBackfillService } from './thumb-crop-backfill.service';

@Processor(PHOTOS_QUEUE, { concurrency: 4 })
export class PhotosProcessor extends WorkerHost {
  private readonly logger = new Logger(PhotosProcessor.name);

  constructor(
    private readonly processing: PhotoProcessingService,
    private readonly cleanup: PhotoCleanupService,
    private readonly thumbCrops: ThumbCropBackfillService,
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
      default:
        throw new Error(`unknown photos job ${job.name}`);
    }
  }

  /** A processing job that won't be retried again leaves the photo failed. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (job?.name === PhotoJobs.BACKFILL_THUMB_CROP) {
      const left = (job.opts.attempts ?? 1) - job.attemptsMade;
      this.logger.error(
        `Thumb crop backfill failed: ${error.message} (${left > 0 ? `tries again, ${left} tries left` : 'no tries left, the next deploy runs it again'})`,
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
