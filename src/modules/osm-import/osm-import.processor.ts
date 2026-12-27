import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { FameService } from './fame.service';
import {
  FAME_JOB,
  OSM_IMPORT_QUEUE,
  type OsmImportJob,
} from './osm-import.queue';
import { type OsmImportResult, OsmImportService } from './osm-import.service';

/** One import at a time; a country takes minutes, and the lock is renewed while it runs. */
@Processor(OSM_IMPORT_QUEUE, { concurrency: 1, lockDuration: 5 * 60_000 })
export class OsmImportProcessor extends WorkerHost {
  constructor(
    private readonly imports: OsmImportService,
    private readonly fame: FameService,
  ) {
    super();
  }

  async process(
    job: Job<OsmImportJob>,
  ): Promise<OsmImportResult | { checked: number; corrected: number }> {
    if (job.name === FAME_JOB) return this.fame.correctPlaces();
    return this.imports.runRegion(job.data.region!);
  }
}
