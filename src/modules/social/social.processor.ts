import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { TrustService } from '../users/trust.service';
import { CountersService } from './counters.service';
import { SOCIAL_QUEUE, SocialJobs } from './social.queue';

@Processor(SOCIAL_QUEUE)
export class SocialProcessor extends WorkerHost {
  constructor(
    private readonly counters: CountersService,
    private readonly trust: TrustService,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case SocialJobs.RECOUNT:
        return this.counters.recountAll();
      case SocialJobs.TRUST:
        return { changed: await this.trust.refresh(null) };
      default:
        throw new Error(`unknown social job ${job.name}`);
    }
  }
}
