import { Module } from '@nestjs/common';
import { ConsentsModule } from '../consents/consents.module';
import { ModerationModule } from '../moderation/moderation.module';
import { PlaceCoversModule } from '../places/place-covers.module';
import { DevicesService } from './devices.service';
import { FollowsController } from './follows.controller';
import { FollowsService } from './follows.service';
import { MeController } from './me.controller';
import { UsersController } from './users.controller';
import { StarScreenService } from './star-screen.service';
import { UsersService } from './users.service';

@Module({
  imports: [ConsentsModule, ModerationModule, PlaceCoversModule],
  controllers: [MeController, UsersController, FollowsController],
  providers: [UsersService, DevicesService, FollowsService, StarScreenService],
  exports: [UsersService, DevicesService, FollowsService],
})
export class UsersModule {}
