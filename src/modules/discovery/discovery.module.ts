import { Module } from '@nestjs/common';
import { PlaceCoversModule } from '../places/place-covers.module';
import { PlacesModule } from '../places/places.module';
import { ExploreController } from './explore.controller';
import { ExploreService } from './explore.service';

/** Explore: trips and spots in one list. Map place discovery (in-view, around, popular) lives in the places module. */
@Module({
  imports: [PlaceCoversModule, PlacesModule],
  controllers: [ExploreController],
  providers: [ExploreService],
})
export class DiscoveryModule {}
