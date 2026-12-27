import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { I18nLang } from 'nestjs-i18n';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { AppException } from '../../common/errors/app.exception';
import { ExplorePageDto, ExploreQueryDto } from './explore.dto';
import { ExploreService } from './explore.service';

@ApiTags('discovery')
@ApiBearerAuth()
@Controller('explore')
export class ExploreController {
  constructor(private readonly explore: ExploreService) {}

  @Get()
  @ApiOperation({
    summary: 'Explore: public trips and spots in one list',
    description:
      'One list for the Explore tab (Shahin 2026-12-03). kind all mixes trips and spots (each page holds at least APP_EXPLORE_MIN_PER_KIND of each while there are, the rest by scaled likes and flames; with a search phrase one score of name match, fame, and likes or flames), trips or spots alone. Trips: public, dated, with a stop, the caller\'s own included (role owner or editor: offer no Save), never while running (a day before the start to a day after the end). Where: lat+lng (Near me, within APP_EXPLORE_NEARBY_RADIUS_KM) or bbox (a picked place), never both (400 fields.bbox = ["notWithLocation"]). The ranking is frozen at the first page: pass nextCursor with the same filters. 503 SERVICE_UNAVAILABLE only when every kind asked for fails.',
  })
  @ApiOkResponse({ type: ExplorePageDto })
  feed(
    @CurrentUser() user: AuthUser,
    @Query() query: ExploreQueryDto,
    @I18nLang() lang: string,
  ): Promise<ExplorePageDto> {
    return this.explore.feed(user.id, query, lang);
  }

  @Get('trips')
  @ApiOperation({
    deprecated: true,
    summary: 'Gone: the old Explore trips list (now GET /explore)',
    description:
      '410 APP_UPDATE_REQUIRED for app builds from before the one Explore tab (Shahin 2026-12-03).',
  })
  trips(): never {
    throw AppException.appUpdateRequired();
  }
}
