import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { AdminOnly } from '../moderation/admin.guard';
import {
  DeleteAgainDto,
  DeletedAccountsDto,
  RestoreBodyDto,
  TripRestoresDto,
} from './admin-backups.dto';
import { AdminBackupsService } from './admin-backups.service';
import { TripRestoreService } from './trip-restore.service';

const NO_COPY =
  'RESTORE_DATABASE_URL is not set, the restored copy cannot be reached, or its tables are older than this version (SERVICE_UNAVAILABLE, details.service restore_copy, details.reason)';

/** Admin tools for database backups (docs/cookbook.md, "Backups and restores"). */
@ApiTags('moderation')
@ApiBearerAuth()
@Controller('admin')
export class AdminBackupsController {
  constructor(
    private readonly backups: AdminBackupsService,
    private readonly restores: TripRestoreService,
  ) {}

  @Get('deleted-accounts')
  @AdminOnly()
  @ApiOperation({
    summary: 'Deleted accounts (admins)',
    description:
      'Accounts deleted in the last APP_DELETED_ACCOUNTS_KEEP_DAYS, newest first: only the id and the time, kept outside the database. After restoring the whole database from a backup, state "back" shows the ones it brought back.',
  })
  @ApiOkResponse({ type: DeletedAccountsDto })
  async deletedAccounts(): Promise<DeletedAccountsDto> {
    return { items: await this.backups.deletedAccounts() };
  }

  @Post('deleted-accounts/delete-again')
  @AdminOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete again the deleted accounts a backup brought back (admins)',
    description:
      'Every account in the deleted list whose state is "back" is signed out and deleted again, as on the first deletion, but with no email and nothing sent to Apple or RevenueCat. Each is written to the audit log. Safe to repeat.',
  })
  @ApiOkResponse({ type: DeleteAgainDto })
  async deleteAgain(@CurrentUser() admin: AuthUser): Promise<DeleteAgainDto> {
    return { accounts: await this.backups.deleteAgain(admin.id) };
  }

  @Post('restore/trips/:id')
  @AdminOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Copy one trip back from a restored copy (admins)',
    description:
      'Reads the trip from RESTORE_DATABASE_URL and copies it back with its days, stops, the places they use, members, comments, likes and saves. Photos stay gone (their files are removed at once on deletion). Nothing else changes. A trip that is still here is left as it is. People who deleted their account are always left out. dryRun defaults to true: send {"dryRun": false} to copy. Written to the audit log.',
  })
  @ApiOkResponse({ type: TripRestoresDto })
  @ApiNotFoundResponse({ description: 'The copy has no such trip' })
  @ApiServiceUnavailableResponse({ description: NO_COPY })
  async restoreTrip(
    @CurrentUser() admin: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: RestoreBodyDto,
  ): Promise<TripRestoresDto> {
    const dryRun = body.dryRun ?? true;
    return {
      dryRun,
      trips: [await this.restores.restoreTrip(admin.id, id, dryRun)],
    };
  }

  @Post('restore/users/:id/trips')
  @AdminOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Copy a person's trips back from a restored copy (admins)",
    description:
      'Every trip the person owned in the copy, as POST /admin/restore/trips/{id} does for one; trips still here are left as they are. dryRun defaults to true.',
  })
  @ApiOkResponse({ type: TripRestoresDto })
  @ApiNotFoundResponse({
    description:
      'The person is not here, is being deleted, or deleted their account',
  })
  @ApiServiceUnavailableResponse({ description: NO_COPY })
  async restoreUserTrips(
    @CurrentUser() admin: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: RestoreBodyDto,
  ): Promise<TripRestoresDto> {
    const dryRun = body.dryRun ?? true;
    return {
      dryRun,
      trips: await this.restores.restoreUserTrips(admin.id, id, dryRun),
    };
  }
}
