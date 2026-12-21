import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/auth/auth.decorators';
import { AUTH_RATE_LIMIT } from '../../common/throttling/throttling.module';
import { AppealTokenDto } from '../moderation/appeals.dto';
import { AccountDeletionDto } from './account.dto';
import { AccountService } from './account.service';

/** Delete account on the suspended screen, where Settings can't be reached. */
@ApiTags('auth')
@Controller('auth/appeal')
export class SuspendedAccountController {
  constructor(private readonly account: AccountService) {}

  @Post('delete-account')
  @Public()
  @Throttle({ default: AUTH_RATE_LIMIT })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Delete my suspended account (signed out)',
    description:
      'With the appealToken from the ACCOUNT_SUSPENDED sign-in error, no second sign-in. The full account deletion, like DELETE /me; a pending appeal goes with it. 401 APPEAL_TOKEN_INVALID when the token expired or the account is not suspended.',
  })
  @ApiAcceptedResponse({ type: AccountDeletionDto })
  @ApiUnauthorizedResponse({ description: 'APPEAL_TOKEN_INVALID' })
  delete(@Body() body: AppealTokenDto): Promise<AccountDeletionDto> {
    return this.account.deleteSuspended(body.appealToken);
  }
}
