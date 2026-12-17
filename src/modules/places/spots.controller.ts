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
  ApiCreatedResponse,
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
  CreateSpotDto,
  MySpotPinsDto,
  ProfileSpotPageDto,
  PublishSpotDto,
  SimilarSpotsBodyDto,
  SimilarSpotsDto,
  SpotListQueryDto,
  SpotTripsQueryDto,
  StopSpotDto,
  UpdateSpotDto,
  VoteSpotDto,
} from './spots.dto';
import { SpotsService } from './spots.service';

/** Custom spots on the map (02-domain-rules.md, "Custom spots on the map"). */
@ApiTags('places')
@ApiBearerAuth()
@Controller()
export class SpotsController {
  constructor(private readonly spots: SpotsService) {}

  @Post('markers/:id/spot')
  @ApiOperation({
    summary: 'Put a quick-tap or address stop on Spotlight',
    description:
      "Shahin 2026-12-17: only whoever added the stop (MarkerDto.canBecomeSpot), while they can edit the trip, private or public. Makes their new spot at the stop's point, moves only this stop onto it (renamed to the spot) and puts it on Spotlight, with the checks of POST /spots: 409 SIMILAR_SPOTS_FOUND unless confirmed, 403 SPOT_MAP_LIMIT, 429 SPOT_MAP_COOLDOWN (details.markerId). A refusal saves nothing. 403 FORBIDDEN: not my stop; 409 SPOT_NOT_EDITABLE: the stop is at an OSM place or a spot already. The address or tap place goes once no stop is left on it. Answers the spot with mySpot; the stop changes live (marker.updated).",
  })
  @ApiCreatedResponse({ type: PlaceDetailDto })
  fromStop(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: StopSpotDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.spots.fromStop(user.id, id, body, lang);
  }

  @Post('places/similar')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'The similar-spot check',
    description:
      'Before a new spot on Spotlight, Put on Spotlight and a rename: OSM places and spots on Spotlight within APP_SPOT_NEARBY_CHECK_METERS with a similar name. No matches: no sheet. The point is used for this check only. Saving checks again unless confirmed (POST /spots, POST /places/{id}/publish, PATCH /places/{id}). A trip spot runs no check (Two worlds, 2026-12-13).',
  })
  @ApiOkResponse({ type: SimilarSpotsDto })
  similar(
    @CurrentUser() user: AuthUser,
    @Body() body: SimilarSpotsBodyDto,
    @I18nLang() lang: string,
  ): Promise<SimilarSpotsDto> {
    return this.spots.similar(user.id, body, lang);
  }

  @Post('spots')
  @ApiOperation({
    summary: 'Make a spot on Spotlight',
    description:
      'Two worlds (2026-12-13): the only way to make a public spot. Outside any trip, on Spotlight at once: new for APP_SPOT_TRIAL_DAYS, until people approve it ("Is this spot real?"). 409 SIMILAR_SPOTS_FOUND (details.matches) unless confirmed; 403 SPOT_MAP_LIMIT in the first APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS days of a new account once its one spot was shared; 429 SPOT_MAP_COOLDOWN at the hidden cap. A refusal saves nothing. Never a brand. Answers the spot with mySpot.',
  })
  @ApiCreatedResponse({ type: PlaceDetailDto })
  create(
    @CurrentUser() user: AuthUser,
    @Body() body: CreateSpotDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.spots.create(user.id, body, lang);
  }

  @Post('places/:id/vote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Answer "Is this spot real?"',
    description:
      'Once per person and spot, not its maker, while it is on Spotlight and not approved (else 409 SPOT_VOTE_CLOSED); 403 VOTE_ACCOUNT_TOO_NEW for an account younger than APP_MIN_ACCOUNT_DAYS. Weighed as given: the higher of APP_VOTE_WEIGHT_TRUSTED (trusted) and APP_VOTE_WEIGHT_PRO (Pro) the person has, everyone else 1. The Yes score (APP_SPOT_VOTE_YES_SCORE) approves the spot for good; before that the No score (APP_SPOT_VOTE_NO_SCORE) takes it out of Spotlight. Nobody is told. Answers the spot.',
  })
  @ApiOkResponse({ type: PlaceDetailDto })
  vote(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: VoteSpotDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.spots.vote(user.id, id, body.real, lang);
  }

  @Post('places/:id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Put my trip spot on Spotlight',
    description:
      'A trip spot of mine (private) goes on Spotlight: new for APP_SPOT_TRIAL_DAYS, hot at once with enough flames (Two worlds, 2026-12-13). Its name, place, kind and description go public; its trip albums stay in the trips, so its public album starts empty; the stops keep pointing at it. 409 SIMILAR_SPOTS_FOUND (details.matches) unless confirmed; 403 SPOT_MAP_LIMIT in the first APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS days of a new account once its one spot was shared (not for a spot that was on the map before, mySpot.sharedBefore); 429 SPOT_MAP_COOLDOWN at the hidden cap; 409 SPOT_CANT_RETURN for a spot out of Spotlight; 404 for a spot not mine. Answers the spot with mySpot.',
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
      'Name, kind and description anytime while I own it, nothing while hidden (409 SPOT_NOT_EDITABLE, details.field). The place never moves. A rename runs the similar-spot check (409 SIMILAR_SPOTS_FOUND) unless confirmed. On Spotlight a new name or kind asks "Is this spot real?" again: approval, scores and votes go, and the spot keeps its state meanwhile (Two worlds, 2026-12-13). All or nothing. 404 for a spot not mine (a community spot has no maker).',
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
      'One list (Two worlds, 2026-12-13): hot, approved, new, out of Spotlight, then hidden, newest first in each, each with mySpot: its state word, Delete or Leave, and Appeal. Trip spots never show: they live in their trips. Spots I left are not mine any more.',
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
      'Their spots on Spotlight: hot, approved, then new, newest first in each. Unknown users and users with a block either way: 404.',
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
