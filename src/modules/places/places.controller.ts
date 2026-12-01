import { Controller, Get, Param, Query } from '@nestjs/common';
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
import { SEARCH_RATE_LIMIT } from '../../common/throttling/throttling.module';
import {
  AroundQueryDto,
  AroundResponseDto,
  InViewQueryDto,
  InViewResponseDto,
  NearbyPageDto,
  NearbyQueryDto,
  PlaceDetailDto,
  PopularQueryDto,
  PopularResponseDto,
  SearchQueryDto,
  SearchResponseDto,
  SpotPageDto,
  SpotSearchQueryDto,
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
      'Tripinly places first; from zoom 14 also OSM places spread over the view; below zoom 14 Tripinly places only, clustered when there are more than `limit`. A bbox too large for the zoom returns BBOX_TOO_LARGE.',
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

  @Get('spots')
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'Our spots: by name, around a point, or popular everywhere',
    description:
      "The Search tab. With q: only our places (no Photon addresses or cities), from anywhere: the best name match first, then the nearest (with lat/lng), then hot spots, new spots and OSM places. Without q and with lat/lng (Near me on): the places around the point in the map's order (hot spots, new spots, flamed OSM places; flames over distance), topped up with OSM sights when fewer than 10, with distances. Without q and without lat/lng: popular spots everywhere (hot spots, new spots, flamed OSM places; most flames, then newest), no distances. city is the OSM address, else the nearest OSM place's within 2 km. lat/lng are not stored.",
  })
  @ApiOkResponse({ type: SpotPageDto })
  spots(
    @CurrentUser() user: AuthUser,
    @Query() query: SpotSearchQueryDto,
    @I18nLang() lang: string,
  ): Promise<SpotPageDto> {
    return this.places.spots(user.id, query, lang);
  }

  @Get('nearby')
  @ApiOperation({
    deprecated: true,
    summary:
      'Popular places around a point (deprecated: GET /places/spots with lat/lng and no q)',
    description:
      'Hot spots first, then new custom spots (with or without flames), then OSM places with flames below the bar; within each, flames weighed against distance. Topped up with OSM sights by distance when fewer than 10 are in range. The location is used for this query only.',
  })
  @ApiOkResponse({ type: NearbyPageDto })
  nearby(
    @CurrentUser() user: AuthUser,
    @Query() query: NearbyQueryDto,
    @I18nLang() lang: string,
  ): Promise<NearbyPageDto> {
    return this.places.nearby(user.id, query, lang);
  }

  @Get('around')
  @ApiOperation({
    summary: 'Places around a point, by kind (Tripinly Pro)',
    description:
      'Every place within radiusMeters of the point: hot spots first, Tripinly spots before OSM places, then nearest; categoryCounts says how many of each kind the circle holds (for filter chips). 403 PREMIUM_REQUIRED without Tripinly Pro. The point is used for this query only.',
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
      'Tripinly places only, by popularity. excludeTripId leaves out places already in that trip.',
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
    @I18nLang() lang: string,
  ): Promise<PlaceDetailDto> {
    return this.places.get(user.id, id, lang);
  }
}
