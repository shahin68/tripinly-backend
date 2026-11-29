import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { SpotStateService } from './spot-state.service';
import { SPOTS_QUEUE, SpotJobs } from './spots.queue';

@Processor(SPOTS_QUEUE)
export class SpotsProcessor extends WorkerHost {
  private readonly logger = new Logger(SpotsProcessor.name);

  constructor(private readonly spots: SpotStateService) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case SpotJobs.CHECK: {
        const result = await this.spots.check();
        if (result.changed > 0 || result.deleted > 0) {
          this.logger.log(
            `Spot check: ${result.changed} changed, ${result.deleted} deleted`,
          );
        }
        return result;
      }
      default:
        throw new Error(`unknown spots job ${job.name}`);
    }
  }
}

@Injectable()
export class SpotsScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(SPOTS_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'spots-check',
      { pattern: '*/15 * * * *', tz: 'UTC' },
      {
        name: SpotJobs.CHECK,
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    );
  }
}
