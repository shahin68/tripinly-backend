import { Module } from '@nestjs/common';
import { PhotoJobsModule } from '../photos/photo-jobs.module';
import { SpotStateService } from './spot-state.service';

/** A custom spot's life on the map, for every module that moves one (flames, stops, reports, the worker check). */
@Module({
  imports: [PhotoJobsModule],
  providers: [SpotStateService],
  exports: [SpotStateService],
})
export class SpotStateModule {}
