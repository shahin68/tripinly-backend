import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { PhotonClient } from './photon.client';
import {
  PlaceAreasProcessor,
  PlaceAreasBackfill,
} from './place-areas.processor';
import { PLACE_AREAS_QUEUE } from './place-areas.queue';
import { PlaceAreasService } from './place-areas.service';

/** Worker side: the area lookup of single places, and the backfill once per deploy (Explore's picked place). */
@Module({
  imports: [BullModule.registerQueue({ name: PLACE_AREAS_QUEUE })],
  providers: [
    PhotonClient,
    PlaceAreasService,
    PlaceAreasProcessor,
    PlaceAreasBackfill,
  ],
})
export class PlaceAreasWorkerModule {}
