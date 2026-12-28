import { Module } from '@nestjs/common';
import { CardBackfillService } from './card-backfill.service';
import { PhotoCleanupService } from './photo-cleanup.service';
import { PhotoProcessingService } from './photo-processing.service';
import { ThumbCropBackfillService } from './thumb-crop-backfill.service';

/** Processing and file cleanup, without a queue consumer (the worker module adds that). */
@Module({
  providers: [
    CardBackfillService,
    PhotoProcessingService,
    PhotoCleanupService,
    ThumbCropBackfillService,
  ],
  exports: [
    CardBackfillService,
    PhotoProcessingService,
    PhotoCleanupService,
    ThumbCropBackfillService,
  ],
})
export class PhotoProcessingModule {}
