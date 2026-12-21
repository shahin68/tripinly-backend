import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { SpotStateModule } from './spot-state.module';
import { SpotsProcessor, SpotsScheduler } from './spots.processor';
import { SPOTS_QUEUE } from './spots.queue';

/** Worker side: the every-15-minutes spot check (02-domain-rules.md, "Custom spots on the map"). */
@Module({
  imports: [BullModule.registerQueue({ name: SPOTS_QUEUE }), SpotStateModule],
  providers: [SpotsProcessor, SpotsScheduler],
})
export class SpotsWorkerModule {}
