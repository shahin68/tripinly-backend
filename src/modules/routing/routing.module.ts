import { Module } from '@nestjs/common';
import { MarkersModule } from '../markers/markers.module';
import { PlacesModule } from '../places/places.module';
import { TripsModule } from '../trips/trips.module';
import { FallbackRoutingProvider } from './fallback.provider';
import { OrsProvider } from './ors.provider';
import { RoutingController } from './routing.controller';
import { RoutingProvider } from './routing.provider';
import { RoutingService } from './routing.service';
import { TransitPlanner } from './transit/transit-planner';
import { TransitProvider } from './transit/transit.provider';
import { ValhallaProvider } from './valhalla/valhalla.provider';

@Module({
  imports: [TripsModule, PlacesModule, MarkersModule],
  controllers: [RoutingController],
  providers: [
    RoutingService,
    TransitPlanner,
    TransitProvider,
    OrsProvider,
    ValhallaProvider,
    { provide: RoutingProvider, useClass: FallbackRoutingProvider },
  ],
})
export class RoutingModule {}
