import { Module } from '@nestjs/common';
import { PhotoCleanupService } from './photo-cleanup.service';
import { PhotoProcessingService } from './photo-processing.service';
import { ThumbCropBackfillService } from './thumb-crop-backfill.service';

/** Processing and file cleanup, without a queue consumer (the worker module adds that). */
@Module({
  providers: [
    PhotoProcessingService,
    PhotoCleanupService,
    ThumbCropBackfillService,
  ],
  exports: [
    PhotoProcessingService,
    PhotoCleanupService,
    ThumbCropBackfillService,
  ],
})
export class PhotoProcessingModule {}
