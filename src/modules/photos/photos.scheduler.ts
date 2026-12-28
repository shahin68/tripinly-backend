import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Env } from '../../common/config/env';
import { StorageService } from '../../common/storage/storage.service';
import { PhotoJobs, PHOTOS_QUEUE } from './photos.queue';

@Injectable()
export class PhotosScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(PhotosScheduler.name);

  constructor(
    @InjectQueue(PHOTOS_QUEUE) private readonly queue: Queue,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.storage.enabled) {
      this.logger.log(
        'Storage is off: no photo cleanup, no thumb crop or card photo backfill',
      );
      await this.queue.removeJobScheduler('photos-cleanup');
      return;
    }
    await this.queue.upsertJobScheduler(
      'photos-cleanup',
      { pattern: '17 * * * *', tz: 'UTC' },
      { name: PhotoJobs.CLEANUP },
    );
    // Once per deploy (the job id is Railway's deployment id): a restart of the same deploy adds nothing.
    const deployment =
      this.config.get('RAILWAY_DEPLOYMENT_ID', { infer: true }) ??
      `local-${Date.now()}`;
    for (const [name, job, label] of [
      [PhotoJobs.BACKFILL_THUMB_CROP, 'thumb-crop', 'Thumb crop'],
      [PhotoJobs.BACKFILL_CARDS, 'cards', 'Card photo'],
    ]) {
      const queued = await this.queue.add(
        name,
        {},
        {
          jobId: `${job}-${deployment}`,
          // A deploy can start the worker before the api has added a new column: try again a few minutes later.
          attempts: 5,
          backoff: { type: 'exponential', delay: 2 * 60_000 },
          removeOnComplete: { count: 10 },
          removeOnFail: { count: 10 },
        },
      );
      this.logger.log(`${label} backfill queued (job ${queued.id})`);
    }
  }
}
