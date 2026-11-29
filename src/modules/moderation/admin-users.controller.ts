import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { AdminOnly } from './admin.guard';
import { AdminUsersService } from './admin-users.service';
import {
  AdminStrikeBodyDto,
  AdminStrikeDto,
  AdminSuspendBodyDto,
} from './reports.dto';

@ApiTags('moderation')
@ApiBearerAuth()
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Post(':id/strike')
  @AdminOnly()
  @ApiOperation({
    summary: 'Give a user a strike (admins)',
    description:
      'Any time, with or without a report (for example false reports). APP_MAP_STRIKES_TO_SUSPEND counting strikes suspend the account, as with hidden items. Never shown to the user. Written to the audit log. 403 for another admin.',
  })
  @ApiCreatedResponse({ type: AdminStrikeDto })
  @ApiNotFoundResponse({
    description: 'No such account, or it is being deleted',
  })
  strike(
    @CurrentUser() admin: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: AdminStrikeBodyDto,
  ): Promise<AdminStrikeDto> {
    return this.users.strike(admin.id, id, body);
  }

  @Post(':id/suspend')
  @AdminOnly()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Suspend a user (admins)',
    description:
      'At once, with or without a report: signed out everywhere, their spots leave the map; they can appeal on the next sign-in. Already suspended: nothing changes. Written to the audit log. 403 for another admin.',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({
    description: 'No such account, or it is being deleted',
  })
  async suspend(
    @CurrentUser() admin: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: AdminSuspendBodyDto,
  ): Promise<void> {
    await this.users.suspend(admin.id, id, body.note);
  }
}
