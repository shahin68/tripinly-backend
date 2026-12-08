import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { I18nLang } from 'nestjs-i18n';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { DEFAULT_PAGE_SIZE } from '../../common/pagination/pagination';
import { SEARCH_RATE_LIMIT } from '../../common/throttling/throttling.module';
import { TripSummaryPageDto } from '../trips/trips.dto';
import { UsernameParamDto } from '../users/users.dto';
import { BboxQueryDto, PlaceDetailDto } from './places.dto';
import {
  MySpotPinsDto,
  ProfileSpotPageDto,
  PublishSpotDto,
  SimilarSpotsBodyDto,
  SimilarSpotsDto,
  SpotListQueryDto,
  SpotTripsQueryDto,
  UpdateSpotDto,
} from './spots.dto';
import { SpotsService } from './spots.service';

/** Custom spots on the map (02-domain-rules.md, "Custom spots on the map"). */
@ApiTags('places')
@ApiBearerAuth()
@Controller()
export class SpotsController {
  constructor(private readonly spots: SpotsService) {}

  @Post('places/similar')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'The similar-spot check',
    description:
      'Before a new custom spot (Public on or off) and a rename: OSM places and spots on the map within APP_SPOT_NEARBY_CHECK_METERS with a similar name. No matches: no sheet. The point is used for this check only. Saving checks again unless confirmed when the spot goes on the map (POST /days/{id}/markers with putOnMap, POST /places/{id}/publish) and on a rename (PATCH /places/{id}).',
  })
  @ApiOkResponse({ type: SimilarSpotsDto })
  similar(
    @CurrentUser() user: AuthUser,
    @Body() body: SimilarSpotsBodyDto,
    @I18nLang() lang: string,
  ): Promise<SimilarSpotsDto> {
    return this.spots.similar(user.id, body, lang);
  }

  @Post('places/:id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Put my spot on the map (Public on)',
    description:
      'A private spot of mine goes public: new on the map for what is left of its APP_SPOT_TRIAL_DAYS days (counted from its first share, never restarting), hot at once with enough flames; with its days over, hot with enough flames, else public (on the map, ranked by flames; 2026-12-04). 409 SIMILAR_SPOTS_FOUND (details.matches) unless confirmed; 403 SPOT_MAP_LIMIT in the first APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS days of a new account once its one spot was shared (not for a spot that was on the map before, mySpot.sharedBefore); 429 SPOT_MAP_COOLDOWN at the hidden cap; 404 for a spot not mine. Answers the spot with mySpot.',
  })
  @ApiOkResponse({ type: PlaceDetailDto })
  publish(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: PublishSpotDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.spots.publish(user.id, id, body.confirmed ?? false, lang);
  }

  @Patch('places/:id')
  @ApiOperation({
    summary: 'Edit my spot',
    description:
      'Name, kind and description while private, new or public; only the description once hot; nothing while hidden (409 SPOT_NOT_EDITABLE, details.field). A rename runs the similar-spot check (409 SIMILAR_SPOTS_FOUND) unless confirmed. `public` switches it on or off the map (see POST /places/{id}/publish). All or nothing, except over a share limit: 403 SPOT_MAP_LIMIT or 429 SPOT_MAP_COOLDOWN with details.saved true, the rest of the edit saved and the spot still private. 404 for a spot not mine.',
  })
  @ApiOkResponse({ type: PlaceDetailDto })
  update(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: UpdateSpotDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.spots.update(user.id, id, body, lang);
  }

  @Get('places/:id/trips')
  @ApiOperation({
    summary: 'Trips that have this place',
    description:
      "Most liked first: my own trips (owned or joined, private too) and everyone else's public trips, leaving out the trip given as tripId (the one on screen). Not trips of people with a block with me either way, nor hidden trips or suspended owners of others. 404 for a place I cannot see.",
  })
  @ApiOkResponse({ type: TripSummaryPageDto })
  trips(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() query: SpotTripsQueryDto,
  ): Promise<TripSummaryPageDto> {
    return this.spots.trips(
      user.id,
      id,
      query.cursor,
      query.limit,
      query.tripId,
    );
  }

  @Get('me/spots')
  @ApiOperation({
    summary: 'My spots (Profile, Spots)',
    description:
      'Every spot of mine, private ones too (only in my trips, never shared or taken off the map), hot spots first, then new on the map, then public, then hidden, then private, most flames first in each, each with mySpot: its state word and Appeal.',
  })
  @ApiOkResponse({ type: ProfileSpotPageDto })
  mine(
    @CurrentUser() user: AuthUser,
    @Query() query: SpotListQueryDto,
    @I18nLang() lang: string,
  ): Promise<ProfileSpotPageDto> {
    return this.spots.listOf(
      user.id,
      user.id,
      query.cursor,
      query.limit ?? DEFAULT_PAGE_SIZE,
      lang,
    );
  }

  @Get('me/spots/in-view')
  @ApiOperation({
    summary: 'My spots in the map view (My spots on)',
    description:
      'Every spot of mine in the view, any state, private ones too, the most flamed first, at most APP_MAP_MAX_PINS. The app draws them on top of in-view, past the pin cap, only for me (Shahin, 2026-12-04). Not cached; the view is used for the query only.',
  })
  @ApiOkResponse({ type: MySpotPinsDto })
  mineInView(
    @CurrentUser() user: AuthUser,
    @Query() query: BboxQueryDto,
    @I18nLang() lang: string,
  ): Promise<MySpotPinsDto> {
    return this.spots.pinsInView(user.id, query, lang);
  }

  @Get('users/:username/spots')
  @ApiOperation({
    summary: "Someone's spots on the map",
    description:
      'Their spots on the map (new, hot or public), hot ones first, then new, then public, most flames first in each. Unknown users and users with a block either way: 404.',
  })
  @ApiOkResponse({ type: ProfileSpotPageDto })
  ofUser(
    @CurrentUser() user: AuthUser,
    @Param() { username }: UsernameParamDto,
    @Query() query: SpotListQueryDto,
    @I18nLang() lang: string,
  ): Promise<ProfileSpotPageDto> {
    return this.spots.listByUsername(
      user.id,
      username,
      query.cursor,
      query.limit ?? DEFAULT_PAGE_SIZE,
      lang,
    );
  }
}
