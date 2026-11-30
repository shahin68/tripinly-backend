import { Module } from '@nestjs/common';
import { PlaceCoversModule } from '../places/place-covers.module';
import { ExploreController } from './explore.controller';
import { ExploreService } from './explore.service';

/** Explore. Place discovery (in-view, nearby, popular) lives in the places module. */
@Module({
  imports: [PlaceCoversModule],
  controllers: [ExploreController],
  providers: [ExploreService],
})
export class DiscoveryModule {}
