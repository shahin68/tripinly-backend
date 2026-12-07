import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Env } from '../../common/config/env';
import { StorageService } from '../../common/storage/storage.service';
import { PhotoJobs, PHOTOS_QUEUE } from './photos.queue';

@Injectable()
export class PhotosScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(PHOTOS_QUEUE) private readonly queue: Queue,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.storage.enabled) {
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
    await this.queue.add(
      PhotoJobs.BACKFILL_THUMB_CROP,
      {},
      {
        jobId: `thumb-crop-${deployment}`,
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 10 },
      },
    );
  }
}
