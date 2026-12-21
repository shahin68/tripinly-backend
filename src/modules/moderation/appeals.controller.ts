import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  type AuthUser,
  CurrentUser,
  Public,
} from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import {
  AUTH_RATE_LIMIT,
  REPORT_RATE_LIMIT,
} from '../../common/throttling/throttling.module';
import { AdminOnly } from './admin.guard';
import {
  AdminAppealDto,
  AdminAppealsDto,
  AdminAppealsQueryDto,
  AppealDto,
  CreateAppealDto,
  DecideAppealDto,
  SuspensionAppealDto,
} from './appeals.dto';
import { AppealsService } from './appeals.service';

@ApiTags('moderation')
@Controller()
export class AppealsController {
  constructor(private readonly appeals: AppealsService) {}

  @Post('appeals')
  @ApiBearerAuth()
  @Throttle({ default: REPORT_RATE_LIMIT })
  @ApiOperation({
    summary: 'Appeal my hidden spot or photo',
    description:
      'One appeal per item, from any device: a second one is 409 ALREADY_APPEALED and the app shows Appealed. 404 when it is not mine or not hidden. The answer is a center row (appeal_decided), no push.',
  })
  @ApiCreatedResponse({ type: AppealDto })
  @ApiConflictResponse({ description: 'ALREADY_APPEALED' })
  create(
    @CurrentUser() user: AuthUser,
    @Body() body: CreateAppealDto,
  ): Promise<AppealDto> {
    return this.appeals.create(user.id, body);
  }

  @Post('auth/appeal')
  @Public()
  @Throttle({ default: AUTH_RATE_LIMIT })
  @ApiOperation({
    summary: 'Appeal my suspension (signed out)',
    description:
      'With the appealToken from the ACCOUNT_SUSPENDED sign-in error. One appeal per suspension: 409 ALREADY_APPEALED once one is open or was declined (sign-in then says appealStatus open or upheld). 401 APPEAL_TOKEN_INVALID when the token expired or the account is no longer suspended. The answer comes by email.',
  })
  @ApiCreatedResponse({ type: AppealDto })
  @ApiConflictResponse({ description: 'ALREADY_APPEALED' })
  @ApiUnauthorizedResponse({ description: 'APPEAL_TOKEN_INVALID' })
  appealSuspension(@Body() body: SuspensionAppealDto): Promise<AppealDto> {
    return this.appeals.appealSuspension(body.appealToken, body.message);
  }

  @Get('admin/appeals')
  @ApiBearerAuth()
  @AdminOnly()
  @ApiOperation({
    summary: 'Appeals to review (admins)',
    description:
      'Oldest first, with the appealed spot, photo or account and the reason it was hidden.',
  })
  @ApiOkResponse({ type: AdminAppealsDto })
  list(@Query() query: AdminAppealsQueryDto): Promise<AdminAppealsDto> {
    return this.appeals.list(query);
  }

  @Patch('admin/appeals/:id')
  @ApiBearerAuth()
  @AdminOnly()
  @ApiOperation({
    summary: 'Answer an appeal (admins)',
    description:
      'restore puts the item back exactly as before (a new spot gets fresh days) and removes its strike, or makes the account active again; uphold keeps it. Answers the open reports on it and writes the audit log. 404 once answered.',
  })
  @ApiOkResponse({ type: AdminAppealDto })
  decide(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: DecideAppealDto,
  ): Promise<AdminAppealDto> {
    return this.appeals.decide(user.id, id, body);
  }
}
