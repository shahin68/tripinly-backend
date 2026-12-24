import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AccountController } from './account.controller';
import { AdminBackupsController } from './admin-backups.controller';
import { AdminBackupsService } from './admin-backups.service';
import { DeletionNotesService } from './deletion-notes.service';
import { TripRestoreService } from './trip-restore.service';
import { DevAccountController } from './dev-account.controller';
import { ACCOUNT_QUEUE, AccountJobsService } from './account.queue';
import { AccountService } from './account.service';
import { SuspendedAccountController } from './suspended-account.controller';

/** API side of account deletion and data export; the work runs in the worker. */
@Module({
  imports: [AuthModule, BullModule.registerQueue({ name: ACCOUNT_QUEUE })],
  controllers: [
    AccountController,
    DevAccountController,
    SuspendedAccountController,
    AdminBackupsController,
  ],
  providers: [
    AccountService,
    AccountJobsService,
    AdminBackupsService,
    DeletionNotesService,
    TripRestoreService,
  ],
})
export class AccountModule {}
