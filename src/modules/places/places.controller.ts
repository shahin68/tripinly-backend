import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { I18nLang } from 'nestjs-i18n';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { AppException } from '../../common/errors/app.exception';
import { SEARCH_RATE_LIMIT } from '../../common/throttling/throttling.module';
import {
  AroundQueryDto,
  AroundResponseDto,
  InViewQueryDto,
  InViewResponseDto,
  PlaceDetailDto,
  PlaceQueryDto,
  PopularQueryDto,
  PopularResponseDto,
  SearchQueryDto,
  SearchResponseDto,
  TilesQueryDto,
  TilesResponseDto,
} from './places.dto';
import { PlacesService } from './places.service';

@ApiTags('places')
@ApiBearerAuth()
@Controller('places')
export class PlacesController {
  constructor(private readonly places: PlacesService) {}

  @Get('in-view')
  @ApiOperation({
    summary: 'Places for the visible map area',
    description:
      'Pindover places first; from zoom 14 also OSM places spread over the view; below zoom 14 Pindover places only, clustered when there are more than `limit`. A bbox too large for the zoom returns BBOX_TOO_LARGE.',
  })
  @ApiOkResponse({ type: InViewResponseDto })
  inView(
    @CurrentUser() user: AuthUser,
    @Query() query: InViewQueryDto,
    @I18nLang() lang: string,
  ): Promise<InViewResponseDto> {
    return this.places.inView(user.id, query, lang);
  }

  @Get('tiles')
  @ApiOperation({
    summary: 'Places for several map squares at once',
    description:
      'What in-view returns, for each map square asked for (at most 16), in one request. Lets the app load the map by square, keep squares and fetch the ones around the view ahead.',
  })
  @ApiOkResponse({ type: TilesResponseDto })
  tiles(
    @CurrentUser() user: AuthUser,
    @Query() query: TilesQueryDto,
    @I18nLang() lang: string,
  ): Promise<TilesResponseDto> {
    return this.places.tiles(user.id, query, lang);
  }

  @Get('search')
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'Search places, addresses and cities',
    description:
      'Our places (by name, in every language OSM has) merged with Photon results. Debounce on the client (at least 300 ms and 2 characters). lat/lng only rank results and are not stored.',
  })
  @ApiOkResponse({ type: SearchResponseDto })
  search(
    @CurrentUser() user: AuthUser,
    @Query() query: SearchQueryDto,
    @I18nLang() lang: string,
  ): Promise<SearchResponseDto> {
    return this.places.search(user.id, query, lang);
  }

  @Get('search/stream')
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'Search, our results first and the full list when Photon is in',
    description:
      'The same search and answer as GET /places/search, streamed as newline-delimited JSON (application/x-ndjson): ' +
      'a first line with what our database has at once (our places and spots, or our own cities, regions and ' +
      "countries, and the map's city from our borders), then a last line with the full answer once Photon is in, " +
      'then the response ends (Shahin, 2026-12-15). One line only when the full answer was ready as fast, or needs ' +
      'no Photon. Each line is a SearchResponseDto; the last line is the answer. lat/lng only rank results and are ' +
      'not stored.',
  })
  @ApiProduces('application/x-ndjson')
  @ApiOkResponse({
    type: SearchResponseDto,
    description: 'One or two lines, each a SearchResponseDto',
  })
  async searchStream(
    @CurrentUser() user: AuthUser,
    @Query() query: SearchQueryDto,
    @I18nLang() lang: string,
    @Res() response: Response,
  ): Promise<void> {
    const parts = this.places.searchInParts(user.id, query, lang);
    let isFullIn = false;
    void parts.full.then(
      () => (isFullIn = true),
      () => undefined,
    );
    const quick = await parts.quick.catch(() => null);
    if (quick && !isFullIn) {
      startStream(response);
      response.write(`${JSON.stringify(quick)}\n`);
    }
    let full: SearchResponseDto;
    try {
      full = await parts.full;
    } catch (error) {
      // Nothing sent yet: the usual error answer. After the first line, it stays the answer.
      if (!response.headersSent) throw error;
      response.end();
      return;
    }
    if (response.destroyed) return; // The app typed on and closed it.
    if (!response.headersSent) startStream(response);
    response.end(`${JSON.stringify(full)}\n`);
  }

  @Get('spots')
  @ApiOperation({
    deprecated: true,
    summary: 'Gone: the old Search tab (now GET /explore)',
    description:
      '410 APP_UPDATE_REQUIRED for app builds from before the one Explore tab (Shahin 2026-12-03).',
  })
  spots(): never {
    throw AppException.appUpdateRequired();
  }

  @Get('nearby')
  @ApiOperation({
    deprecated: true,
    summary: 'Gone: the old Nearby list (now GET /explore with lat/lng)',
    description:
      '410 APP_UPDATE_REQUIRED for app builds from before the one Explore tab (Shahin 2026-12-03).',
  })
  nearby(): never {
    throw AppException.appUpdateRequired();
  }

  @Get('around')
  @ApiOperation({
    summary: 'Places around a point, by kind (Pindover Pro)',
    description:
      'Every place within radiusMeters of the point: hot spots first, Pindover spots before OSM places, then nearest; categoryCounts says how many of each kind the circle holds (for filter chips). 403 PREMIUM_REQUIRED without Pindover Pro. The point is used for this query only.',
  })
  @ApiOkResponse({ type: AroundResponseDto })
  around(
    @CurrentUser() user: AuthUser,
    @Query() query: AroundQueryDto,
    @I18nLang() lang: string,
  ): Promise<AroundResponseDto> {
    return this.places.around(user.id, query, lang);
  }

  @Get('popular')
  @ApiOperation({
    summary: 'Popular spots in the visible area',
    description:
      'Pindover places only, by popularity. excludeTripId leaves out places already in that trip.',
  })
  @ApiOkResponse({ type: PopularResponseDto })
  popular(
    @CurrentUser() user: AuthUser,
    @Query() query: PopularQueryDto,
    @I18nLang() lang: string,
  ): Promise<PopularResponseDto> {
    return this.places.popular(user.id, query, lang);
  }

  @Get(':id')
  @ApiOperation({ summary: 'A place' })
  @ApiOkResponse({ type: PlaceDetailDto })
  get(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() { tripId, date }: PlaceQueryDto,
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.places.get(user.id, id, lang, tripId, date);
  }
}

/** Newline-delimited JSON, sent as it is written: no proxy buffering or caching. */
function startStream(response: Response): void {
  response.status(200);
  response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();
}
