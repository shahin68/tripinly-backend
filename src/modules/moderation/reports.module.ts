import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MarkersModule } from '../markers/markers.module';
import { EmailModule } from '../notifications/email/email.module';
import { PhotosModule } from '../photos/photos.module';
import { PlacesModule } from '../places/places.module';
import { SocialModule } from '../social/social.module';
import { TripsModule } from '../trips/trips.module';
import { AdminGuard } from './admin.guard';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';
import { AppealsController } from './appeals.controller';
import { AppealsService } from './appeals.service';
import { AutoModerationService } from './auto-moderation.service';
import { ModerationService } from './moderation.service';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * Reports and admin review. Separate from ModerationModule (blocks), which
 * the trip modules depend on, because this one depends on them.
 */
@Module({
  imports: [
    AuthModule,
    TripsModule,
    MarkersModule,
    PhotosModule,
    PlacesModule,
    SocialModule,
    EmailModule,
  ],
  controllers: [ReportsController, AppealsController, AdminUsersController],
  providers: [
    ReportsService,
    ModerationService,
    AutoModerationService,
    AppealsService,
    AdminUsersService,
    AdminGuard,
  ],
})
export class ReportsModule {}
