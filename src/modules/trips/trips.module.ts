import { Module } from '@nestjs/common';
import { ModerationModule } from '../moderation/moderation.module';
import { PhotoJobsModule } from '../photos/photo-jobs.module';
import { DestinationsModule } from '../places/destinations.module';
import { PlaceCoversModule } from '../places/place-covers.module';
import { MembersService } from './members.service';
import { TripAccessService } from './trip-access.service';
import { TripSharingService } from './trip-sharing.service';
import { TripsController } from './trips.controller';
import { TripsService } from './trips.service';

@Module({
  imports: [
    ModerationModule,
    PhotoJobsModule,
    PlaceCoversModule,
    DestinationsModule,
  ],
  controllers: [TripsController],
  providers: [
    TripsService,
    TripAccessService,
    MembersService,
    TripSharingService,
  ],
  exports: [TripsService, TripAccessService, MembersService],
})
export class TripsModule {}
