import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { PlaceAreasListener } from './place-areas.listener';
import { PLACE_AREAS_QUEUE, PlaceAreaJobsService } from './place-areas.queue';

/** API side: queues the area lookup of places that just got a stop or a flame. */
@Module({
  imports: [BullModule.registerQueue({ name: PLACE_AREAS_QUEUE })],
  providers: [PlaceAreaJobsService, PlaceAreasListener],
})
export class PlaceAreasModule {}
