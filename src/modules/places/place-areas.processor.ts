import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import type { Env } from '../../common/config/env';
import {
  type FillPlaceJob,
  PLACE_AREAS_QUEUE,
  PlaceAreaJobs,
} from './place-areas.queue';
import { PlaceAreasService } from './place-areas.service';

@Processor(PLACE_AREAS_QUEUE)
export class PlaceAreasProcessor extends WorkerHost {
  private readonly logger = new Logger(PlaceAreasProcessor.name);

  constructor(private readonly areas: PlaceAreasService) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case PlaceAreaJobs.FILL_PLACE:
        return this.areas.fillPlace((job.data as FillPlaceJob).placeId);
      case PlaceAreaJobs.BACKFILL: {
        const result = await this.areas.backfill();
        this.logger.log(
          `Place areas backfill: ${result.filled} filled, ${result.skipped} skipped (next deploy tries them again)`,
        );
        return result;
      }
      default:
        throw new Error(`unknown place-areas job ${job.name}`);
    }
  }
}

/**
 * Queues the backfill once per deploy, so a merge into develop (staging) or master (production) runs it once and
 * nothing repeats in between. The job id is Railway's deployment id: a restart of the same deploy adds nothing.
 */
@Injectable()
export class PlaceAreasBackfill implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(PLACE_AREAS_QUEUE) private readonly queue: Queue,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const deployment =
      this.config.get('RAILWAY_DEPLOYMENT_ID', { infer: true }) ??
      `local-${Date.now()}`;
    await this.queue.add(
      PlaceAreaJobs.BACKFILL,
      {},
      {
        jobId: `backfill-${deployment}`,
        // A few tries while Photon is down; after that the next deploy.
        attempts: 3,
        backoff: { type: 'exponential', delay: 5 * 60_000 },
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 10 },
      },
    );
  }
}
