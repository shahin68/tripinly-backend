import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { PlaceCoversModule } from '../places/place-covers.module';
import { TripsModule } from '../trips/trips.module';
import { NotificationRenderer } from './notification-renderer';
import { NotificationsController } from './notifications.controller';
import { NotificationsListener } from './notifications.listener';
import { NOTIFICATIONS_QUEUE } from './notifications.queue';
import { SpotNoticesListener } from './spot-notices.listener';
import { NotificationsService } from './notifications.service';

/** API side: the in-app list and settings, and domain events → plan jobs. */
@Module({
  imports: [
    BullModule.registerQueue({ name: NOTIFICATIONS_QUEUE }),
    PlaceCoversModule,
    TripsModule,
  ],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationRenderer,
    NotificationsListener,
    SpotNoticesListener,
  ],
})
export class NotificationsModule {}
