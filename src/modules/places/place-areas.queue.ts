import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';

export const PLACE_AREAS_QUEUE = 'place-areas';

export const PlaceAreaJobs = {
  /** One place just got a stop or a flame and has no country, region and city yet. */
  FILL_PLACE: 'fill-place',
  /** Once per deploy: every place Explore can show that still has none (old places, lookups that failed). */
  BACKFILL: 'backfill',
} as const;

export interface FillPlaceJob {
  placeId: string;
}

/** Enqueues a place's area lookup for the worker. Call after the database transaction commits. */
@Injectable()
export class PlaceAreaJobsService {
  constructor(@InjectQueue(PLACE_AREAS_QUEUE) private readonly queue: Queue) {}

  async fillPlace(placeId: string): Promise<void> {
    // One waiting job per place; a few tries while Photon is busy, then the next deploy's backfill.
    await this.queue.add(
      PlaceAreaJobs.FILL_PLACE,
      { placeId } satisfies FillPlaceJob,
      {
        jobId: `fill-place-${placeId}`,
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }
}
