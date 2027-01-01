import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { TripsModule } from '../trips/trips.module';
import { PlaceCoversModule } from './place-covers.module';
import { BrandPolicy } from './brands';
import { BrandsController } from './brands.controller';
import { BrandsService } from './brands.service';
import { DestinationsModule } from './destinations.module';
import { PhotonClient } from './photon.client';
import { PlaceMatchingService } from './place-matching.service';
import { PlacesController } from './places.controller';
import { PlacesService } from './places.service';
import { SpotsController } from './spots.controller';
import { SpotsService } from './spots.service';
import { SpotStateModule } from './spot-state.module';

@Module({
  // Billing is global in the API, but the worker also loads this module.
  imports: [
    TripsModule,
    PlaceCoversModule,
    BillingModule,
    SpotStateModule,
    DestinationsModule,
  ],
  controllers: [PlacesController, BrandsController, SpotsController],
  providers: [
    PlaceMatchingService,
    PlacesService,
    SpotsService,
    PhotonClient,
    BrandPolicy,
    BrandsService,
  ],
  exports: [
    PhotonClient,
    PlaceMatchingService,
    PlacesService,
    SpotsService,
    PlaceCoversModule,
    SpotStateModule,
    BrandPolicy,
    BrandsService,
  ],
})
export class PlacesModule {}
