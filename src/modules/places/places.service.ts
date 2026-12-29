import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { I18nService } from 'nestjs-i18n';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import { StorageService } from '../../common/storage/storage.service';
import {
  type AppealStatus,
  Prisma,
  type PlaceCategory,
  type PlaceMapState,
  type PlaceSource,
  type ReportReason,
  type SpotOutReason,
} from '../../generated/prisma/client';
import { EntitlementService } from '../billing/entitlement.service';
import { PremiumFeature } from '../billing/entitlements';
import { photoKeys } from '../photos/photo-keys';
import { BlocksService } from '../moderation/blocks.service';
import { likedAmong } from '../social/liked';
import { TripAccessService } from '../trips/trip-access.service';
import { toTripSummaries, tripSummaryInclude } from '../trips/trip.mapper';
import {
  USER_SUMMARY_SELECT,
  toUserSummary,
  type UserSummaryDto,
} from '../users/user-summary';
import {
  assertBboxSpan,
  type Bbox,
  inLngLatBox,
  maxSpanForZoom,
  OSM_FILL_MIN_ZOOM,
  parseBbox,
  parseTile,
  snapBbox,
} from './bbox';
import { parseCalendarDate } from '../../common/dates/calendar-date';
import { haversineMeters } from '../routing/geo';
import { openingHours, type OpeningHours } from './opening-hours';
import { normalizePlaceName } from './normalize-name';
import { placeImageCredit } from './commons-metadata';
import {
  BEST_PHOTO_FIRST,
  PlaceCoversService,
  photoBeatsCommons,
} from './place-covers.service';
import { BrandPolicy, type BrandRef } from './brands';
import { DestinationsService } from './destinations.service';
import { PhotonClient } from './photon.client';
import {
  inBox,
  isArea,
  keepPhotonResult,
  mergeSearchResults,
  photonScore,
  type Scored,
  SEARCH_WEIGHTS,
  searchWords,
  SQL_WORD_SEPARATORS,
} from './search-ranking';
import { PUBLIC_STOP_WHERE } from './popularity';
import {
  blockedMakerPlaceIds,
  hotSpot,
  isCustomSpot,
  isTapPlace,
  LISTED,
  listedOn,
  type MapScope,
  makersTripTitles,
  mapTier,
  NEW_SPOT,
  notBlockedMaker,
  OTHERS_CONTRIBUTED,
  OTHERS_FLAMES,
} from './spot-sql';
import { placeImageKeys } from './place-image-keys';
import {
  canAddPublicPhoto,
  DAY_MS,
  editableFields,
  hasPlaceComments,
  isListed,
  LISTED_STATES,
  stateWord,
} from './spot-rules';
import { SpotStateService } from './spot-state.service';
import {
  PlaceMatchingService,
  type PlaceInput,
} from './place-matching.service';
import {
  IN_VIEW_CACHE_TTL_SECONDS,
  IN_VIEW_CACHE_VERSION_KEY,
} from './places-cache';
import {
  AROUND_DEFAULT_RADIUS_METERS,
  type AroundQueryDto,
  type AroundResponseDto,
  type CategoryCountDto,
  type InViewQueryDto,
  type InViewResponseDto,
  type MySpotDto,
  type RealQuestionDto,
  type NearbyPlaceDto,
  OSM_ATTRIBUTION,
  type PlaceClusterDto,
  type PlaceImageDto,
  type PlaceDetailDto,
  type PlaceItemDto,
  type PopularQueryDto,
  type PopularResponseDto,
  type SearchQueryDto,
  type SearchResponseDto,
  type SearchResultDto,
  type SpotDto,
  type TilesQueryDto,
  type TilesResponseDto,
} from './places.dto';

const DEFAULT_IN_VIEW_LIMIT = 100;
/** OSM fill is spread over a GRID × GRID split of the bbox. */
/** A place's Commons images: most liked first, then in Commons order. */
export const COMMONS_ORDER = [
  { likeCount: 'desc' },
  { rank: 'asc' },
  { id: 'asc' },
] satisfies Prisma.PlaceImageOrderByWithRelationInput[];

/** OSM places are spread over cells of a quarter tile; clusters group by whole tiles. */
const OSM_FILL_CELLS_PER_TILE = 4;
/** From this zoom on, the overview adds notable OSM places while hot spots are few. */
const OSM_NOTABLE_MIN_ZOOM = 10;
/** Below zoom 14 only places this well known fill the map (about 4,000 page views a year, or more). */
const OSM_NOTABLE_MIN_PROMINENCE = 60;
/** Around spreads its places over cells this many per radius (a quarter of it). */
const AROUND_CELLS_PER_RADIUS = 4;
const METERS_PER_DEGREE = 111_320;
/** Popular spots have no zoom; this keeps the query to a region. */
const POPULAR_MAX_SPAN_DEGREES = 5;
/** How far a spot without an OSM address looks for the nearest OSM place's city. */
const CITY_RADIUS_METERS = 2000;
const SEARCH_LIMIT = 10;
/** Our best matches before those outside the map's city are left out. */
const OURS_CANDIDATES = 40;
/** What a trip can head to: Photon's area layers, never addresses, streets or farms. */
const DESTINATION_LAYERS = [
  'country',
  'state',
  'county',
  'city',
  'district',
] as const;
/** Districts and counties after countries, regions and cities. */
const BROAD_DESTINATION_TYPES = new Set(['country', 'state', 'city']);
/** The same name this close is one destination (Vienna the city and the state). */
const SAME_DESTINATION_METERS = 30_000;
/** A tapped point takes the name of one of our public places this close. */
const PLACE_AT_RADIUS_METERS = 25;
const PLACE_PHOTO_LIMIT = 10;

export interface PlaceRow {
  id: string;
  name: string;
  names: Prisma.JsonValue;
  category: PlaceCategory;
  lat: number;
  lng: number;
  popularity: number;
  /** Every flame shown (hotCount), young accounts' too; popularity is what the checks count. */
  flameCount: number;
  prominence: number;
  /** Selected by PLACE_COLUMNS; absent where a query doesn't need it. */
  brand?: BrandRef | null;
  source?: PlaceSource;
  mapState?: PlaceMapState;
}

/** A place's brand as JSON (`BrandRef`), null without one. */
const BRAND_JSON = Prisma.sql`(SELECT json_build_object('id', b.id, 'name', b.name, 'wikidataId', b."wikidataId", 'logoHash', b."logoHash") FROM brands b WHERE b.id = p."brandId")`;

/** Columns every place list selects (PlaceRow). */
export const PLACE_COLUMNS = Prisma.sql`p.id, p.name, p.names, p.category, p.lat, p.lng, p.popularity, p."flameCount", p.prominence, ${BRAND_JSON} AS brand, p.source, p."mapState"`;

/**
 * Map, search and discovery reads over our places (geo-discovery skill).
 * Only OSM places and custom spots public on the map (new, hot or public) are ever listed
 * (spot-sql.ts LISTED): a spot only in trips must not surface, and nobody sees
 * the spots of someone with a block with them. Coordinates from the caller are
 * used for the query only.
 */
@Injectable()
export class PlacesService {
  private readonly logger = new Logger(PlacesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly photon: PhotonClient,
    private readonly matching: PlaceMatchingService,
    private readonly storage: StorageService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly config: ConfigService<Env, true>,
    private readonly covers: PlaceCoversService,
    private readonly entitlements: EntitlementService,
    private readonly brands: BrandPolicy,
    private readonly spotState: SpotStateService,
    private readonly destinations: DestinationsService,
    private readonly i18n: I18nService,
  ) {}

  async inView(
    userId: string,
    query: InViewQueryDto,
    lang: string,
  ): Promise<InViewResponseDto> {
    const requested = parseBbox(query.bbox);
    assertBboxSpan(requested, maxSpanForZoom(query.zoom));
    const result = await this.placesIn(requested, query, lang);
    return {
      places: await this.personalizeVisible(userId, result.places),
      clusters: result.clusters,
      attribution: result.attribution,
    };
  }

  /**
   * In-view for several map squares at once, so the app can load the map by square, keep squares
   * and fetch the ones around the view ahead. Each square gets exactly what in-view returns for it.
   */
  async tiles(
    userId: string,
    query: TilesQueryDto,
    lang: string,
  ): Promise<TilesResponseDto> {
    const keys = [...new Set(query.tiles.split(','))];
    const squares = keys.map((key) => ({ key, bbox: parseTile(key) }));
    for (const square of squares) {
      assertBboxSpan(square.bbox, maxSpanForZoom(query.zoom));
    }
    const results = await Promise.all(
      squares.map((square) => this.placesIn(square.bbox, query, lang)),
    );
    // One look-up of covers, likes and blocks for every square.
    const all = results.flatMap((result) => result.places);
    const [places, blocked] = await Promise.all([
      this.personalize(userId, all),
      blockedMakerPlaceIds(
        this.prisma,
        userId,
        all.map((place) => place.id),
      ),
    ]);
    let next = 0;
    return {
      tiles: squares.map((square, index) => {
        const count = results[index].places.length;
        const tile = {
          tile: square.key,
          places: places
            .slice(next, next + count)
            .filter((place) => !blocked.has(place.id)),
          clusters: results[index].clusters,
        };
        next += count;
        return tile;
      }),
      attribution: OSM_ATTRIBUTION,
    };
  }

  /** In-view for one area, the same for every viewer and cached for everyone. */
  private async placesIn(
    requested: Bbox,
    query: Pick<InViewQueryDto, 'zoom' | 'categories' | 'limit' | 'map'> & {
      q?: string;
    },
    lang: string,
  ): Promise<InViewResponseDto> {
    const zoom = Math.floor(query.zoom);
    const bbox = snapBbox(requested, zoom);
    const limit = query.limit ?? DEFAULT_IN_VIEW_LIMIT;
    const map = query.map ?? 'trip';
    if (query.q) return this.placesNamed(bbox, query.q, limit, lang, map);
    const categories = query.categories?.length
      ? [...query.categories].sort()
      : undefined;

    const key = await this.inViewCacheKey(
      bbox,
      zoom,
      categories,
      limit,
      lang,
      map,
    );
    // The cache is shared by everyone; covers and hotByMe are per viewer.
    const cached = key ? await this.cacheGet<InViewResponseDto>(key) : null;
    const result =
      cached ??
      (zoom >= OSM_FILL_MIN_ZOOM
        ? await this.inViewDetailed(bbox, zoom, categories, limit, lang, map)
        : await this.inViewOverview(bbox, zoom, categories, limit, lang, map));
    if (key && !cached) {
      await this.cacheSet(key, result, IN_VIEW_CACHE_TTL_SECONDS);
    }
    return result;
  }

  async popular(
    userId: string,
    query: PopularQueryDto,
    lang: string,
  ): Promise<PopularResponseDto> {
    const bbox = parseBbox(query.bbox);
    assertBboxSpan(bbox, POPULAR_MAX_SPAN_DEGREES);
    if (query.excludeTripId) {
      await this.access.assert(userId, query.excludeTripId, 'view');
    }
    const exclude = query.excludeTripId
      ? Prisma.sql`AND NOT EXISTS (
          SELECT 1 FROM markers m WHERE m."placeId" = p.id AND m."tripId" = ${query.excludeTripId}::uuid)`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND p.popularity > 0 AND ${listedOn('trip')} AND ${notBlockedMaker(userId)}
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${exclude}
      ORDER BY p.popularity DESC, p.id
      LIMIT ${query.limit ?? 20}`;
    return {
      items: await this.personalize(
        userId,
        rows.map((row) => toPlaceItem(row, lang, this.brands)),
      ),
      attribution: OSM_ATTRIBUTION,
    };
  }

  private toSpot(row: SpotRow, lang: string): SpotDto {
    return {
      ...toPlaceItem(row, lang, this.brands),
      coverCardUrl: null,
      distanceMeters: row.distance === null ? null : Math.round(row.distance),
      city: row.city,
    };
  }

  /**
   * Explore's spots (Shahin 2026-12-03), ranked for one page plus one. Without a phrase: hot spots, new spots
   * and flamed OSM places first, most flames first, newest on ties; then every other listed place, the best
   * known first (prominence), so a picked area is never empty (Shahin 2026-12-06: "showing nothing is worse
   * than showing something"). New spots only with a phrase. With a phrase any listed place whose name matches, new
   * spots too: names (in any language) that start with it, then names with a word that does, each by most flames.
   * Fame orders only places with equal flames (Shahin, 2026-12-27), so "eiff" finds the Eiffel Tower before the bars.
   * Equally known places go by page views. Flames are counted as of `asOf`
   * (R1): places made and flames given later don't move the list while it is scrolled. `place` keeps the
   * spots near the caller (Near me) or inside a picked place. Coordinates are used for this query only.
   */
  async exploreSpots(
    userId: string,
    filter: ExploreSpotFilter,
  ): Promise<ExploreSpotRow[]> {
    const { asOf, place, after, limit } = filter;
    const match = filter.q
      ? this.nameMatch(filter.q, 'spotlight', undefined)
      : null;
    if (filter.q && !match) return [];
    const point =
      place?.near &&
      Prisma.sql`ST_SetSRID(ST_MakePoint(${place.near.lng}, ${place.near.lat}), 4326)::geography`;
    const inPlace = point
      ? Prisma.sql`AND ST_DWithin(p.location, ${point}, ${place.near!.meters})`
      : place?.borderId
        ? Prisma.sql`AND ${inBorder(Prisma.sql`p.location`, place.borderId)}`
        : Prisma.sql`${place?.area ? Prisma.sql`AND ${inArea('p', place.area)}` : Prisma.empty}
          ${place?.bbox ? Prisma.sql`AND ${inLngLatBox(Prisma.sql`p.location`, place.bbox)}` : Prisma.empty}`;
    const columns = (
      tier: Prisma.Sql,
    ) => Prisma.sql`${PLACE_COLUMNS}, p.tags, p."createdAt",
      ${point ? Prisma.sql`ST_Distance(p.location, ${point})` : Prisma.sql`NULL::float8`} AS distance,
      ${tier} AS tier,
      ${EXPLORE_FLAMES} AS value`;
    // Explore's list shows OSM places, approved and hot spots (Two worlds, 2026-12-13). A search also finds new spots
    // (Shahin 2026-12-13: they need visibility the most, to get flames and votes).
    const notNew = match ? Prisma.empty : Prisma.sql`AND NOT ${NEW_SPOT}`;
    const common = Prisma.sql`${inPlace} AND p."createdAt" <= ${asOf} ${notNew} AND ${notBlockedMaker(userId)}`;
    const afterSort = (sort: Prisma.Sql) =>
      after
        ? Prisma.sql`(${sort} < ${after.sort}::float8 OR (${sort} = ${after.sort}::float8 AND p.id < ${after.id}::uuid))`
        : Prisma.sql`true`;

    let candidates: Prisma.Sql;
    let restHead = Prisma.empty;
    if (match) {
      const sort = Prisma.sql`p.tier * ${SEARCH_TIER_STEP}::float8 + p.value
        + (p.prominence + p.views / ${VIEWS_STEP}::float8) / ${SEARCH_FAME_STEP}::float8`;
      candidates = Prisma.sql`
        SELECT * FROM (SELECT *, ${sort} AS sort FROM (
          SELECT ${columns(match.tier)}, ${FAME_VIEWS} AS views FROM places p LEFT JOIN recent r ON r.id = p.id
          WHERE ${match.where} ${common}) p) p
        WHERE ${afterSort(Prisma.sql`p.sort`)}
        ORDER BY p.sort DESC, p.id DESC LIMIT ${limit + 1}`;
    } else {
      // Ranked: flamed places, above 1 (flames are whole numbers, the date adds less than one).
      // The rest: prominence with the page views as its fraction, over 1024 (below 0.11, and exact in a float8, so
      // the cursor reads both back), in the order of places_explore_rest_idx.
      const listed = Prisma.sql`p."isActive" AND ${LISTED} ${osmPinsFilter(this.osmPins())}`;
      const rankedSort = Prisma.sql`1 + p.value + extract(epoch FROM p."createdAt") / 1e11`;
      const rest = after && after.sort < 1 ? restPosition(after.sort) : null;
      const restAfter = rest
        ? Prisma.sql`(p.prominence, ${FAME_VIEWS}, p.id) < (${rest.prominence}::smallint, ${rest.views}::int, ${after!.id}::uuid)`
        : Prisma.sql`true`;
      const restColumns = Prisma.sql`${columns(Prisma.sql`0`)},
        ((p.prominence + ${FAME_VIEWS} / ${VIEWS_STEP}::float8) / ${REST_STEP}::float8) AS sort`;
      const restWhere = Prisma.sql`${listed} ${common}`;
      const ranked = Prisma.sql`
        (SELECT * FROM (SELECT *, ${rankedSort} AS sort FROM (
          SELECT ${columns(Prisma.sql`0`)} FROM places p LEFT JOIN recent r ON r.id = p.id
          WHERE ${listed} AND p.popularity > 0 ${common}) p) p
         WHERE ${afterSort(Prisma.sql`p.sort`)}
         ORDER BY p.sort DESC, p.id DESC LIMIT ${limit + 1})`;
      if (!place) {
        // Everywhere: the next rows of the index, so a long scroll reads only its next page.
        candidates = Prisma.sql`${ranked}
          UNION ALL
          (SELECT ${restColumns} FROM places p LEFT JOIN recent r ON r.id = p.id
           WHERE p.popularity = 0 AND ${restWhere} AND ${restAfter}
           ORDER BY p.prominence DESC, ${FAME_VIEWS} DESC, p.id DESC LIMIT ${limit + 1})`;
      } else {
        // In a place, two ways, whichever is cheap for it: the next EXPLORE_REST_SCAN rows of the index, which
        // fill a page in a big or busy area (a country, a city, Near me in town); when they don't, the place is
        // small or quiet and all of its rows past the cursor are few, read through the location index and sorted.
        // Only one runs: the second is skipped when the first filled the page.
        candidates = Prisma.sql`${ranked}
          UNION ALL
          (SELECT * FROM rest_head WHERE (SELECT count(*) FROM rest_head) > ${limit})
          UNION ALL
          (SELECT ${restColumns} FROM places p LEFT JOIN recent r ON r.id = p.id
           WHERE (SELECT count(*) FROM rest_head) <= ${limit}
             AND p.popularity = 0 AND ${restWhere} AND ${restAfter} ${placeReach(place)}
           ORDER BY p.prominence + 0 DESC, ${FAME_VIEWS} DESC, p.id DESC LIMIT ${limit + 1})`;
        restHead = Prisma.sql`, rest_head AS MATERIALIZED (
          SELECT ${restColumns} FROM (
            SELECT * FROM places p
            WHERE p."isActive" AND p.popularity = 0 AND ${restAfter}
            ORDER BY p.prominence DESC, ${FAME_VIEWS} DESC, p.id DESC LIMIT ${EXPLORE_REST_SCAN}) p
          LEFT JOIN recent r ON r.id = p.id
          WHERE ${restWhere}
          ORDER BY p.prominence DESC, ${FAME_VIEWS} DESC, p.id DESC LIMIT ${limit + 1})`;
      }
    }
    return this.prisma.$queryRaw<ExploreSpotRow[]>`
      WITH recent AS (
        SELECT l."targetId" AS id, count(*)::int AS n FROM likes l
        WHERE l."targetType" = 'place' AND l."createdAt" > ${asOf}
        GROUP BY l."targetId")
        ${restHead}
      SELECT page.*, ${cityOf('page')} AS city FROM (
        SELECT * FROM (${candidates}) candidates
        ORDER BY candidates.sort DESC, candidates.id DESC
        LIMIT ${limit + 1}
      ) page
      ORDER BY page.sort DESC, page.id DESC`;
  }

  /** Explore's spot rows as SpotDto, with covers and this viewer's flames. */
  async exploreSpotItems(
    userId: string,
    rows: ExploreSpotRow[],
    lang: string,
  ): Promise<SpotDto[]> {
    return this.personalize(
      userId,
      rows.map((row) => this.toSpot(row, lang)),
    );
  }

  /**
   * Around a pin (Pindover Pro, the same entitlement as routes): the places
   * in the circle, at most APP_AROUND_MAX_PINS, with how many of each kind
   * the circle holds. When the circle holds more, they are spread over it
   * (Shahin, 2026-11-18): the ring is cut into a grid of cells (a quarter of
   * the radius wide) and each cell's best place goes first (hot spots, then
   * Pindover spots, then the best known, then nearest), so a bigger ring
   * shows places out to its edge instead of only the nearest ones. The ones
   * picked are listed hot spots first, Pindover spots before OSM places, then
   * nearest. Private spots never count (popularity only counts public trips).
   * The pin the ring is around (excludePlaceId) is left out. The point is
   * used for this query only.
   */
  async around(
    userId: string,
    query: AroundQueryDto,
    lang: string,
  ): Promise<AroundResponseDto> {
    if (!(await this.entitlements.has(userId, PremiumFeature.ROUTES))) {
      throw new AppException(ErrorCode.PREMIUM_REQUIRED, HttpStatus.FORBIDDEN);
    }
    const radius = query.radiusMeters ?? AROUND_DEFAULT_RADIUS_METERS;
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${query.lng}, ${query.lat}), 4326)::geography`;
    const notThePin = query.excludePlaceId
      ? Prisma.sql`AND p.id <> ${query.excludePlaceId}::uuid`
      : Prisma.empty;
    // Around opens only on trip maps: what they show (Two worlds, 2026-12-13).
    const inCircle = Prisma.sql`p."isActive" AND ${listedOn('trip')} AND ${notBlockedMaker(userId)}
      ${osmPinsFilter(this.osmPins())} AND ST_DWithin(p.location, ${point}, ${radius}) ${notThePin}`;
    const minLikes = this.rankMinLikes();
    const maxPins = this.config.get('APP_AROUND_MAX_PINS', { infer: true });
    const limit = Math.min(query.limit ?? maxPins, maxPins);
    // Cells a quarter of the radius wide, in degrees (longitude ones wider away from the equator).
    const cellLat = radius / AROUND_CELLS_PER_RADIUS / METERS_PER_DEGREE;
    const cellLng =
      cellLat / Math.max(Math.cos((query.lat * Math.PI) / 180), 0.01);
    const [rows, counts] = await Promise.all([
      this.prisma.$queryRaw<(PlaceRow & { distance: number })[]>`
        SELECT id, name, names, category, lat, lng, popularity, "flameCount", prominence, brand, source, "mapState", distance FROM (
          SELECT * FROM (
            SELECT ${PLACE_COLUMNS}, ST_Distance(p.location, ${point}) AS distance,
                   CASE WHEN ${hotSpot(minLikes)} THEN p.popularity + 1 ELSE 0 END AS hot,
                   (p.source <> 'osm') AS ours,
                   row_number() OVER (
                     PARTITION BY floor(p.lng / ${cellLng}), floor(p.lat / ${cellLat})
                     ORDER BY CASE WHEN ${hotSpot(minLikes)} THEN p.popularity + 1 ELSE 0 END DESC,
                              (p.source <> 'osm') DESC, p.prominence DESC,
                              ST_Distance(p.location, ${point}), p.id
                   ) AS rank_in_cell
            FROM places p
            WHERE ${inCircle} ${inCategories(query.categories)}
          ) spread
          ORDER BY hot DESC, ours DESC, rank_in_cell, prominence DESC, distance, id
          LIMIT ${limit}
        ) picked
        ORDER BY hot DESC, ours DESC, distance, id`,
      this.prisma.$queryRaw<CategoryCountDto[]>`
        SELECT p.category, count(*)::int AS count
        FROM places p
        WHERE ${inCircle}
        GROUP BY p.category
        ORDER BY count DESC, p.category`,
    ]);
    const items: NearbyPlaceDto[] = rows.map((row) => ({
      ...toPlaceItem(row, lang, this.brands),
      distanceMeters: Math.round(row.distance),
    }));
    return {
      items: await this.personalize(userId, items),
      categoryCounts: counts,
      attribution: OSM_ATTRIBUTION,
    };
  }

  async search(
    userId: string,
    query: SearchQueryDto,
    lang: string,
  ): Promise<SearchResponseDto> {
    return this.searchInParts(userId, query, lang).full;
  }

  /**
   * One search in two parts (Shahin, 2026-12-15: "Backend immediately responds with any db ready user data", Photon
   * "whenever it comes in"): `quick` is what our database has (our places and spots, or our own destinations, and
   * the map's city from our borders), `full` the whole answer once Photon is in. Both start at once and share the
   * database work; `full` is what the plain JSON search returns.
   */
  searchInParts(
    userId: string,
    query: SearchQueryDto,
    lang: string,
  ): { quick: Promise<SearchResponseDto>; full: Promise<SearchResponseDto> } {
    const near =
      query.lat !== undefined && query.lng !== undefined
        ? { lat: query.lat, lng: query.lng }
        : undefined;
    if (query.scope === 'destination') {
      // Our own cities, regions and countries first; Photon only when none of their names starts with what was
      // typed (a small town abroad, a typo), and then after ours (Shahin, 2026-12-15).
      const ours = this.destinations
        .search(query.q, lang)
        .catch(() => ({ items: [], startsWith: false }));
      const answer = (items: SearchResponseDto['items']) => ({
        items: uniqueDestinations(items),
        city: null,
        attribution: OSM_ATTRIBUTION,
      });
      return handled({
        quick: ours.then(({ items }) => answer(items)),
        full: ours.then(async ({ items, startsWith }) =>
          answer(
            startsWith
              ? items
              : [
                  ...items,
                  ...destinations(
                    await this.photon.search({
                      q: query.q,
                      lang,
                      near,
                      layers: DESTINATION_LAYERS,
                    }),
                  ),
                ],
          ),
        ),
      });
    }
    // Places come from the city the map is in while it has any; otherwise from
    // anywhere, so the camera can go to another city (Shahin, 2026-11-20). Its
    // bounds are looked up while the places are, and the app frames by them.
    // While OSM pins are off only our users' places are found: no Photon addresses either.
    // A trip map finds what its pins show (Shahin, 2026-12-13): OSM places and hot spots.
    const ours = this.searchOurs(
      userId,
      query.q,
      lang,
      near,
      query.map ?? 'trip',
    );
    const photon = this.osmPins()
      ? this.photon.search({ q: query.q, lang, near })
      : Promise.resolve([]);
    const ourCity = near
      ? this.destinations.cityAt(near).catch(() => null)
      : Promise.resolve(null);
    // Outside our borders the city comes from Photon (two calls in a row), only for the full answer.
    const city = ourCity.then(
      (found) => found ?? (near ? this.photon.cityAt({ ...near, lang }) : null),
    );
    return handled({
      quick: Promise.all([ours, ourCity]).then(([found, box]) =>
        mapSearchAnswer(query.q, near, found, [], box),
      ),
      full: Promise.all([ours, photon, city]).then(([found, areas, box]) =>
        mapSearchAnswer(query.q, near, found, areas, box),
      ),
    });
  }

  /**
   * The box of the city the map is in: from our own borders where we have them (Austria, Hungary), else Photon's
   * (two calls in a row). The point is used for this lookup only and not logged.
   */
  private async cityAt(
    near: { lat: number; lng: number },
    lang: string,
  ): Promise<Bbox | null> {
    const ours = await this.destinations.cityAt(near).catch(() => null);
    return ours ?? this.photon.cityAt({ ...near, lang });
  }

  /**
   * What a stop tapped on the map is: one of our public places within 25 m,
   * else the Photon address there, else a place named by its coordinates. Never a custom spot: a new place has no
   * maker and goes with its last stop.
   * The point is used for this lookup only and not logged.
   */
  async placeAt(lat: number, lng: number, lang: string): Promise<PlaceInput> {
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
    const [ours] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM places p
      WHERE p."isActive" AND ${listedOn('trip')}
        AND ST_DWithin(p.location, ${point}, ${PLACE_AT_RADIUS_METERS})
      ORDER BY p.location <-> ${point}
      LIMIT 1`;
    if (ours) return { placeId: ours.id };

    const address = await this.photon.reverse({ lat, lng, lang });
    return {
      name: address?.name ?? `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
      lat,
      lng,
      osm:
        address?.osmType && address.osmId
          ? { type: address.osmType, id: BigInt(address.osmId) }
          : undefined,
      // Without an OSM link it would look like a spot I made: it has no maker instead, like an address it is no
      // spot and goes with its last stop (Shahin, 2026-12-07).
      madeByTap: true,
    };
  }

  /** OSM's own text if anything goes wrong: opening hours never keep a place from loading (Shahin, 2026-12-29). */
  private openingHours(
    text: string | undefined,
    date: Date,
    lang: string,
  ): OpeningHours | null {
    if (!text) return null;
    try {
      return openingHours(text, date, lang, (key, args) =>
        this.i18n.t(`opening-hours.${key}`, { lang, args }),
      );
    } catch (error) {
      this.logger.warn(`Opening hours not formatted: ${String(error)}`);
      return { text };
    }
  }

  /** A place by id, if the caller may see it (PlaceMatchingService.isVisible). */
  /** [tripId]: the trip on screen, left out of the place's trips ("In N other trips"). [date]: the day its opening hours are for. */
  async get(
    userId: string,
    placeId: string,
    lang: string,
    tripId?: string,
    date?: string,
  ): Promise<PlaceDetailDto> {
    const day = date ? parseCalendarDate(date) : new Date();
    if (!day) throw AppException.validation({ date: ['isDate'] });
    const place = await this.prisma.place.findUnique({
      where: { id: placeId },
      select: {
        id: true,
        name: true,
        names: true,
        category: true,
        lat: true,
        lng: true,
        popularity: true,
        flameCount: true,
        prominence: true,
        source: true,
        isActive: true,
        osmType: true,
        osmId: true,
        tags: true,
        createdById: true,
        mapState: true,
        description: true,
        hiddenReason: true,
        sparkUntil: true,
        hotBar: true,
        spotDeletedAt: true,
        approvedAt: true,
        photosOpenAt: true,
        communityAt: true,
        outReason: true,
        createdAt: true,
        brandId: true,
        brand: {
          select: { id: true, name: true, wikidataId: true, logoHash: true },
        },
      },
    });
    if (
      !place ||
      !(await this.matching.isVisible(this.prisma, userId, place))
    ) {
      throw AppException.notFound();
    }
    const isMine = isCustomSpot(place) && place.createdById === userId;
    // "In N trips" only for a custom spot on the map, new, hot or public (Shahin, 2026-11-30: a private spot, even in a public
    // trip, has no such row); OSM and Photon places keep it.
    const listsTrips =
      place.source !== 'user' ||
      place.osmId !== null ||
      LISTED_STATES.some((state) => state === place.mapState);
    const tags = asStringRecord(place.tags);
    const [
      [item],
      { photos: tripPhotos, topLikes },
      commons,
      addedBy,
      tripCount,
      topTrips,
      mySpot,
      realQuestion,
      commentCount,
      viewer,
    ] = await Promise.all([
      this.personalize(userId, [toPlaceItem(place, lang, this.brands)]),
      this.placeTripPhotos(userId, place.id),
      this.placeCommonsImages(place.id),
      this.addedBy(userId, place),
      listsTrips
        ? this.prisma.trip.count({
            where: placeTripsWhere(userId, place.id, tripId),
          })
        : 0,
      // The covers of the first three on the "In N trips" row, in the trips sheet's order.
      listsTrips
        ? this.prisma.trip.findMany({
            where: placeTripsWhere(userId, place.id, tripId),
            orderBy: [
              { likeCount: 'desc' },
              { createdAt: 'desc' },
              { id: 'desc' },
            ],
            take: TRIP_COVERS,
            include: tripSummaryInclude(userId),
          })
        : [],
      isMine ? this.mySpot(userId, place) : null,
      this.realQuestion(userId, place),
      this.spotCommentCount(userId, place),
      place.brandId !== null
        ? this.prisma.user.findUnique({
            where: { id: userId },
            select: { trustedAt: true },
          })
        : null,
    ]);
    // A quick tap with no address has no OSM link either, but it is no spot (Shahin, 2026-12-17).
    const isSpot = isCustomSpot(place) && !isTapPlace(place);
    const listed = place.source === 'osm' || isListed(place.mapState);
    const tripCovers = (
      await toTripSummaries(
        this.prisma,
        this.storage,
        this.covers,
        userId,
        topTrips,
      )
    ).flatMap((trip) => trip.coverThumbUrl ?? []);
    return {
      ...item,
      // My own spot shows all its flames, private too (Shahin, 2026-12-01: a spot taken off the map keeps them).
      ...(mySpot && { hotCount: mySpot.flames }),
      source: place.source,
      isActive: place.isActive,
      osmType: place.osmType,
      osmId: place.osmId?.toString() ?? null,
      tags: {
        website: tags.website ?? null,
        openingHours: tags.opening_hours ?? null,
        cuisine: tags.cuisine ?? null,
        wikidata: tags.wikidata ?? null,
      },
      openingHours: this.openingHours(tags.opening_hours, day, lang),
      photoThumbUrls: tripPhotos.flatMap((photo) => photo.thumbUrl ?? []),
      // The first image is the cover (coversOf): Commons first until a photo has a like.
      images:
        tripPhotos.length > 0 && photoBeatsCommons(topLikes, commons.length > 0)
          ? [...tripPhotos, ...commons]
          : [...commons, ...tripPhotos],
      address: placeAddress(tags),
      tripCount,
      tripCovers,
      // "Spot by" names only a custom spot's maker: an address someone added (Photon) has a creator but is no spot.
      addedBy: isSpot ? addedBy : null,
      description: place.source === 'user' ? place.description : null,
      isSpot,
      isMine,
      mySpot: mySpot?.dto ?? null,
      spotDeleted: place.spotDeletedAt !== null,
      realQuestion,
      approved: isSpot && place.approvedAt !== null,
      // Its card says "Hot spot" (Two worlds, 2026-12-13): a custom spot on Spotlight that is hot now.
      hot: isSpot && listed && place.mapState === 'hot',
      community: isSpot && place.communityAt !== null,
      // Only places with a public album take photos (Two worlds, 2026-12-13). A brand place only from people with the star.
      canAddPhotos:
        listed &&
        place.spotDeletedAt === null &&
        canAddPublicPhoto(
          {
            isSpot,
            isBrand: place.brandId !== null,
            makerId: place.createdById,
            photosOpen:
              place.photosOpenAt !== null || place.communityAt !== null,
          },
          { id: userId, trusted: viewer?.trustedAt != null },
        ),
      commentCount,
      attribution:
        place.source === 'osm' || place.osmId ? OSM_ATTRIBUTION : null,
    };
  }

  /**
   * Who made a custom spot ("Spot by"): credited while it is on the map, or
   * while they have it on a visible stop of their own public, visible trip, so
   * a private trip never shows; never to someone with a block either way, and
   * never for a suspended or deleted account.
   */
  private async addedBy(
    userId: string,
    place: { id: string; createdById: string | null; mapState: PlaceMapState },
  ): Promise<UserSummaryDto | null> {
    const creatorId = place.createdById;
    if (!creatorId) return null;
    const listed = isListed(place.mapState);
    const [maker, stop, blocked] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: creatorId, status: 'active' },
        select: USER_SUMMARY_SELECT,
      }),
      listed
        ? null
        : this.prisma.marker.findFirst({
            where: {
              ...PUBLIC_STOP_WHERE,
              placeId: place.id,
              createdById: creatorId,
            },
            select: { id: true },
          }),
      BlocksService.blockedAmong(this.prisma, userId, [creatorId]),
    ]);
    if (!maker || (!listed && !stop) || blocked.size > 0) return null;
    return toUserSummary(maker, this.storage);
  }

  /**
   * "Is this spot real?" for this viewer (Two worlds, 2026-12-13): a custom spot on Spotlight not yet approved, not
   * their own, their account at least APP_MIN_ACCOUNT_DAYS old; null otherwise.
   */
  private async realQuestion(
    userId: string,
    place: {
      id: string;
      source: PlaceSource;
      osmType: string | null;
      mapState: PlaceMapState;
      createdById: string | null;
      approvedAt: Date | null;
    },
  ): Promise<RealQuestionDto | null> {
    if (
      !isCustomSpot(place) ||
      !isListed(place.mapState) ||
      place.approvedAt !== null ||
      place.createdById === userId
    ) {
      return null;
    }
    const [user, vote] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { createdAt: true },
      }),
      this.prisma.placeVote.findUnique({
        where: { placeId_userId: { placeId: place.id, userId } },
        select: { real: true },
      }),
    ]);
    if (vote) return { canVote: false, myVote: vote.real };
    if (!user || !this.oldEnoughToVote(user.createdAt)) return null;
    return { canVote: true, myVote: null };
  }

  /** The account is at least APP_MIN_ACCOUNT_DAYS old. */
  oldEnoughToVote(createdAt: Date, now = new Date()): boolean {
    const days = this.config.get('APP_MIN_ACCOUNT_DAYS', {
      infer: true,
    });
    return now.getTime() - createdAt.getTime() >= days * DAY_MS;
  }

  /** Comments on a custom spot on Spotlight that the viewer sees; 0 for every other place. */
  private async spotCommentCount(
    userId: string,
    place: {
      id: string;
      source: PlaceSource;
      osmType: string | null;
      mapState: PlaceMapState;
    },
  ): Promise<number> {
    if (!hasPlaceComments(place)) return 0;
    return this.prisma.comment.count({
      where: {
        placeId: place.id,
        deletion: null,
        AND: [
          { OR: [{ hiddenAt: null }, { authorId: userId }] },
          {
            OR: [
              { authorId: null },
              { author: BlocksService.notBlockedWith(userId) },
            ],
          },
        ],
      },
    });
  }

  /** The maker's own view of their spot (MySpotDto). */
  private async mySpot(
    userId: string,
    place: {
      id: string;
      mapState: PlaceMapState;
      popularity: number;
      hotBar: number | null;
      hiddenReason: ReportReason | null;
      sparkUntil: Date | null;
      outReason: SpotOutReason | null;
      createdAt: Date;
    },
  ): Promise<{ dto: MySpotDto; flames: number }> {
    const [appeal, titles, [{ flames, contributed, spotlightLocked }]] =
      await Promise.all([
        this.prisma.appeal.findFirst({
          where: { targetType: 'place', targetId: place.id },
          orderBy: { createdAt: 'desc' },
          select: { status: true },
        }),
        makersTripTitles(this.prisma, userId, [place.id]),
        this.prisma.$queryRaw<
          { flames: number; contributed: boolean; spotlightLocked: boolean }[]
        >`
        SELECT ${OTHERS_FLAMES} AS flames, ${OTHERS_CONTRIBUTED} AS contributed, p."spotlightLocked"
        FROM places p WHERE p.id = ${place.id}::uuid`,
      ]);
    const dto = mySpotOf(
      { ...place, flames, contributed, spotlightLocked },
      {
        bar: this.spotState.bar(),
        appealStatus: appeal?.status ?? null,
        tripTitle: titles.get(place.id)?.title ?? null,
        myTripCount: titles.get(place.id)?.trips ?? 0,
      },
    );
    return { dto, flames };
  }

  /**
   * `personalize` for lists shared by everyone (the in-view cache): also
   * leaves out spots made by someone with a block with the viewer.
   */
  async personalizeVisible<T extends PlaceItem>(
    userId: string,
    items: T[],
  ): Promise<T[]> {
    const [personal, blocked] = await Promise.all([
      this.personalize(userId, items),
      blockedMakerPlaceIds(
        this.prisma,
        userId,
        items.map((item) => item.id),
      ),
    ]);
    return personal.filter((item) => !blocked.has(item.id));
  }

  /**
   * Fills each place's cover (see `coversOf`), hotByMe and isMine for this
   * viewer.
   */
  async personalize<T extends PlaceItem>(
    userId: string,
    items: T[],
  ): Promise<T[]> {
    const ids = items.map((item) => item.id);
    if (ids.length === 0) return items;
    const [covers, liked, flames] = await Promise.all([
      this.covers.coversOf(userId, ids),
      likedAmong(this.prisma, userId, { type: 'place', ids }),
      this.flamesOf(userId, ids),
    ]);
    return items.map((item) => {
      const cover = covers.get(item.id);
      const flame = flames.get(item.id);
      return {
        ...item,
        coverPhotoId: cover?.source === 'trip' ? cover.id : null,
        coverImageId: cover?.id ?? null,
        coverSource: cover?.source ?? null,
        coverThumbUrl: cover?.thumbUrl ?? null,
        // Only Explore's spots carry it: the map's places would double in size.
        ...('coverCardUrl' in item && { coverCardUrl: cover?.cardUrl ?? null }),
        hotByMe: liked.has(item.id),
        showsHot: flame?.shows ?? false,
        canMarkHot: flame?.can ?? false,
        isMine: flame?.mine ?? false,
      };
    });
  }

  /**
   * Who may flame each place, the same rule as PlaceMatchingService.isLikeable
   * and a stop's canMarkHot: anyone, except a hidden spot and a private one no
   * public trip has; never its own maker.
   */
  private async flamesOf(
    userId: string,
    ids: string[],
  ): Promise<Map<string, { shows: boolean; can: boolean; mine: boolean }>> {
    const places = await this.prisma.place.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        source: true,
        osmType: true,
        mapState: true,
        createdById: true,
      },
    });
    const privateIds = places
      .filter((p) => p.source !== 'osm' && p.mapState === 'private')
      .map((p) => p.id);
    const publicStops =
      privateIds.length === 0
        ? []
        : await this.prisma.marker.findMany({
            where: { placeId: { in: privateIds }, ...PUBLIC_STOP_WHERE },
            select: { placeId: true },
            distinct: ['placeId'],
          });
    const withPublicStop = new Set(publicStops.map((m) => m.placeId));
    return new Map(
      places.map((p) => {
        const shows =
          p.mapState !== 'hidden' &&
          p.mapState !== 'out' &&
          (p.source === 'osm' ||
            p.mapState !== 'private' ||
            withPublicStop.has(p.id));
        const mine = isCustomSpot(p) && p.createdById === userId;
        return [p.id, { shows, can: shows && p.createdById !== userId, mine }];
      }),
    );
  }

  /** Up to 10 photos that may represent the place, most likes first, and the first one's likes. */
  private async placeTripPhotos(
    userId: string,
    placeId: string,
  ): Promise<{ photos: PlaceImageDto[]; topLikes: number }> {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        width: number | null;
        height: number | null;
        thumbCrop: number | null;
        uploaderId: string;
        likes: number;
      }[]
    >`
      SELECT q.id, p.width, p.height, p."thumbCrop", p."uploaderId", q.likes FROM (${this.covers.representativePhotos(userId, [placeId])}) q
      JOIN photos p ON p.id = q.id
      ORDER BY ${BEST_PHOTO_FIRST}
      LIMIT ${PLACE_PHOTO_LIMIT}`;
    // Uploaders are credited, except someone with a block either way.
    const uploaderIds = [...new Set(rows.map((row) => row.uploaderId))];
    const [uploaders, blocked] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: uploaderIds } },
        select: USER_SUMMARY_SELECT,
      }),
      BlocksService.blockedAmong(this.prisma, userId, uploaderIds),
    ]);
    const uploaderById = new Map(uploaders.map((user) => [user.id, user]));
    const credited = (id: string) => {
      const user = blocked.has(id) ? undefined : uploaderById.get(id);
      return user ? toUserSummary(user, this.storage) : null;
    };
    const photos: PlaceImageDto[] = rows.map((row) => ({
      id: row.id,
      source: 'trip',
      thumbUrl: this.storage.signedGetUrl(photoKeys(row.id).thumb),
      displayUrl: this.storage.signedGetUrl(photoKeys(row.id).display),
      width: row.width,
      height: row.height,
      thumbCrop: row.thumbCrop,
      credit: null,
      uploader: credited(row.uploaderId),
    }));
    return { photos, topLikes: rows[0]?.likes ?? 0 };
  }

  /** The place's ready Commons images, most liked first, each with its credit. */
  private async placeCommonsImages(placeId: string): Promise<PlaceImageDto[]> {
    const rows = await this.prisma.placeImage.findMany({
      where: { placeId, status: 'ready' },
      orderBy: COMMONS_ORDER,
    });
    return rows.map((row) => {
      const keys = placeImageKeys(row.id);
      return {
        id: row.id,
        source: 'commons',
        thumbUrl: this.storage.signedGetUrl(keys.thumb),
        displayUrl: this.storage.signedGetUrl(keys.display),
        width: row.width,
        height: row.height,
        thumbCrop: row.thumbCrop,
        credit: placeImageCredit(row),
        uploader: null,
      };
    });
  }

  /**
   * Zoom ≥ 14: hot spots and every new spot in view, then public spots and OSM places spread over the view.
   * The spreading cells are fixed on the map, not on the view, so panning keeps the
   * same picks for the same streets. On a trip map ([map]) only OSM places and hot spots.
   */
  private async inViewDetailed(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    lang: string,
    map: MapScope,
  ): Promise<InViewResponseDto> {
    const minLikes = this.rankMinLikes();
    const pindover = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND ${listedOn(map)} AND (${hotSpot(minLikes)} OR ${NEW_SPOT})
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)}
      ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id
      LIMIT ${limit}`;
    const osm = await this.osmFill(
      bbox,
      zoom,
      categories,
      limit - pindover.length,
      minLikes,
      false,
      map,
    );
    return {
      places: [...pindover, ...osm].map((row) =>
        toPlaceItem(row, lang, this.brands),
      ),
      clusters: [],
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * Zoom < 14: hot spots and new spots (at most APP_MAP_NEW_SPOT_SHARE per cent of `limit`, the most flamed first),
   * clustered per map tile when there are more than `limit`; from zoom 10, public spots and well-known OSM
   * places fill up to `limit`, the most flamed first (Shahin, 2026-12-04: zooming in opens the cap). On a trip map
   * ([map]) only OSM places and hot spots.
   */
  private async inViewOverview(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    lang: string,
    map: MapScope,
  ): Promise<InViewResponseDto> {
    const minLikes = this.rankMinLikes();
    const newCap = Math.floor(
      (limit * this.config.get('APP_MAP_NEW_SPOT_SHARE', { infer: true })) /
        100,
    );
    // Hot and new spots in view, each new one with its rank by flames among the new ones.
    const ranked = Prisma.sql`(
      SELECT p.*, row_number() OVER (PARTITION BY ${NEW_SPOT} ORDER BY p.popularity DESC, p.id) AS new_rank
      FROM places p
      WHERE p."isActive" AND ${listedOn(map)} AND (${hotSpot(minLikes)} OR ${NEW_SPOT})
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)})`;
    const shown = Prisma.sql`(NOT ${NEW_SPOT} OR p.new_rank <= ${newCap})`;
    const rows = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM ${ranked} p
      WHERE ${shown}
      ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id
      LIMIT ${limit + 1}`;
    if (rows.length <= limit) {
      // Until there are enough hot spots, OSM's notable places fill the map.
      let osm =
        zoom >= OSM_NOTABLE_MIN_ZOOM
          ? await this.osmFill(
              bbox,
              zoom,
              categories,
              limit - rows.length,
              minLikes,
              true,
              map,
            )
          : [];
      // A picked category tops up with its lower-ranked places, the well-known first, so a zoomed-out map isn't
      // empty (Shahin, 2026-12-16). Without a category this never runs: the map stays exactly as it is.
      const want = Math.min(
        limit,
        this.config.get('APP_MAP_FILTER_MIN_PINS', { infer: true }),
      );
      if (
        categories &&
        zoom >= OSM_NOTABLE_MIN_ZOOM &&
        rows.length + osm.length < want
      ) {
        const shown = new Set(osm.map((row) => row.id));
        const more = await this.osmFill(
          bbox,
          zoom,
          categories,
          want - rows.length,
          minLikes,
          false,
          map,
        );
        osm = [...osm, ...more.filter((row) => !shown.has(row.id))].slice(
          0,
          want - rows.length,
        );
      }
      return {
        places: [...rows, ...osm].map((row) =>
          toPlaceItem(row, lang, this.brands),
        ),
        clusters: [],
        attribution: OSM_ATTRIBUTION,
      };
    }

    const cells = await this.prisma.$queryRaw<
      { count: number; lat: number; lng: number; top: PlaceRow }[]
    >`
      SELECT count(*)::int AS count, avg(p.lat) AS lat, avg(p.lng) AS lng,
             (array_agg(json_build_object(
                'id', p.id, 'name', p.name, 'names', p.names, 'category', p.category,
                'lat', p.lat, 'lng', p.lng, 'popularity', p.popularity, 'flameCount', p."flameCount",
                'prominence', p.prominence, 'brand', ${BRAND_JSON},
                'source', p.source, 'mapState', p."mapState")
              ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id))[1] AS top
      FROM ${ranked} p
      WHERE ${shown}
      GROUP BY ${mapCell(tileSize(zoom))}
      ORDER BY count(*) DESC`;

    const places: PlaceItemDto[] = [];
    const clusters: PlaceClusterDto[] = [];
    for (const cell of cells) {
      if (cell.count === 1) {
        places.push(toPlaceItem(cell.top, lang, this.brands));
      } else {
        clusters.push({
          count: cell.count,
          location: { lat: cell.lat, lng: cell.lng },
        });
      }
    }
    return { places, clusters, attribution: OSM_ATTRIBUTION };
  }

  /**
   * The map searched by name (`q`): every listed place in the square whose name
   * matches as search does, at any zoom, hot first, then the best known. Not
   * cached: searches are many and short-lived. On a trip map ([map]) only OSM places and hot spots.
   */
  private async placesNamed(
    bbox: Bbox,
    q: string,
    limit: number,
    lang: string,
    map: MapScope,
  ): Promise<InViewResponseDto> {
    const normalized = normalizePlaceName(q);
    const words = searchWords(q);
    if (normalized.length < 2 || !words) {
      return { places: [], clusters: [], attribution: OSM_ATTRIBUTION };
    }
    const like = (text: string) => text.replace(/[\\%_]/g, '\\$&');
    const rows = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND ${listedOn(map)}
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)}
        AND (${normalized} <% p."searchText" OR p."searchText" LIKE ${'%' + like(normalized) + '%'})
        AND ${searchTextWords()} LIKE ${'% ' + like(words) + '%'}
      ORDER BY ${mapTier(this.rankMinLikes())}, p.popularity DESC, p.prominence DESC, p.id
      LIMIT ${limit}`;
    return {
      places: rows.map((row) => toPlaceItem(row, lang, this.brands)),
      clusters: [],
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * Public spots past their new days (Shahin, 2026-12-04: still on the map, ranked by flames) and OSM places with
   * fewer than `minLikes` flames (hot and new spots come before them), the most flamed first.
   * Well-known places (prominence ≥ OSM_NOTABLE_MIN_PROMINENCE) come first, the
   * best known first, so a place shown at one zoom stays at every closer zoom:
   * a map square's top places are also the top places of the smaller squares
   * inside it. The rest are spread over cells fixed on the map (so panning keeps
   * the same picks): each cell's best place first, sights before parks before
   * food, the best known first. `notableOnly` keeps the well-known places and
   * public spots only (10-maps-places-routing.md). A trip map ([map]) has no public spots.
   */
  private async osmFill(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    minLikes: number,
    notableOnly: boolean,
    map: MapScope,
  ): Promise<PlaceRow[]> {
    if (limit <= 0) return [];
    const notable = notableOnly
      ? Prisma.sql`AND (p.prominence >= ${OSM_NOTABLE_MIN_PROMINENCE} OR p."mapState" = 'public')`
      : Prisma.empty;
    return this.prisma.$queryRaw<PlaceRow[]>`
      SELECT id, name, names, category, lat, lng, popularity, "flameCount", prominence, brand, source, "mapState" FROM (
        SELECT ${PLACE_COLUMNS},
               row_number() OVER (
                 PARTITION BY ${mapCell(tileSize(zoom) / OSM_FILL_CELLS_PER_TILE)}
                 ORDER BY ${categoryPriority()}, p.prominence DESC, p.id
               ) AS rank_in_cell,
               ${categoryPriority()} AS priority
        FROM places p
        WHERE p."isActive" AND ${listedOn(map)}
          AND ((p.source = 'osm' AND p.popularity < ${minLikes}) OR p."mapState" = 'public')
          ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)} ${notable}
      ) spread
      ORDER BY
        (popularity > 0) DESC,
        popularity DESC,
        CASE WHEN prominence >= ${OSM_NOTABLE_MIN_PROMINENCE} THEN prominence END DESC NULLS LAST,
        CASE WHEN prominence >= ${OSM_NOTABLE_MIN_PROMINENCE} THEN id END,
        rank_in_cell, priority, prominence DESC, id
      LIMIT ${limit}`;
  }

  /** Whether OpenStreetMap places are listed at all (OSM_PINS_ENABLED). */
  private osmPins(): boolean {
    return this.config.get('OSM_PINS_ENABLED', { infer: true });
  }

  /** Hot count a place needs to rank above prominence on the map (APP_PLACE_RANK_MIN_HOT_COUNT). */
  private rankMinLikes(): number {
    return this.config.get('APP_PLACE_RANK_MIN_HOT_COUNT', { infer: true });
  }

  /**
   * The name match and score of our places for a search phrase (see
   * `search-ranking.ts`), or null when the phrase is too short for trigram
   * matching (two characters). `tier` is Explore's name match alone: 2 when a
   * name starts with the phrase, 1 when a word in it does.
   */
  private nameMatch(
    query: string,
    map: MapScope,
    near: { lat: number; lng: number } | undefined,
  ): { where: Prisma.Sql; score: Prisma.Sql; tier: Prisma.Sql } | null {
    const q = normalizePlaceName(query);
    const words = searchWords(query);
    if (q.length < 2 || !words) return null;
    const like = (text: string) => text.replace(/[\\%_]/g, '\\$&');
    const w = SEARCH_WEIGHTS;
    const proximity = near
      ? Prisma.sql`+ ${w.near}::float8 / (1 + ST_Distance(p.location, ST_SetSRID(ST_MakePoint(${near.lng}, ${near.lat}), 4326)::geography) / ${w.nearMeters}::float8)`
      : Prisma.empty;
    // The best of its names in any language; greatest() skips the null of a place without others.
    const best = (exact: number, start: number, word: number) => {
      const text = (name: Prisma.Sql) => Prisma.sql`CASE
        WHEN ${name} = ${words} THEN ${exact}::float8
        WHEN ${name} LIKE ${like(words) + '%'} THEN ${start}::float8
        ELSE ${word}::float8 END`;
      return Prisma.sql`greatest(
            ${text(sqlWords(Prisma.sql`p."normalizedName"`))},
            CASE WHEN p.names <> '{}' THEN (SELECT max(${text(Prisma.sql`n.words`)}) FROM (
              SELECT ${sqlWords(sqlNormalized(Prisma.sql`e.value`))} AS words
              FROM jsonb_each_text(p.names) e OFFSET 0) n) END)`;
    };
    return {
      where: Prisma.sql`p."isActive" AND ${listedOn(map)}
          ${osmPinsFilter(this.osmPins())}
          AND (${q} <% p."searchText" OR p."searchText" LIKE ${'%' + like(q) + '%'})
          AND ${searchTextWords()} LIKE ${'% ' + like(words) + '%'}`,
      tier: best(2, 2, 1),
      score: Prisma.sql`${best(w.nameStart + w.exact, w.nameStart, w.wordStart)}
          + ${w.prominence}::float8 * p.prominence / 100.0
          + ${w.hot}::float8 * ln(1 + p.popularity)
          ${proximity}`,
    };
  }

  /** Our places for a search, each with its score (see `search-ranking.ts`). */
  private async searchOurs(
    userId: string,
    query: string,
    lang: string,
    near: { lat: number; lng: number } | undefined,
    map: MapScope,
  ): Promise<Scored[]> {
    // One letter is left to Photon's prefix search.
    const match = this.nameMatch(query, map, near);
    if (!match) return [];
    const rows = await this.prisma.$queryRaw<
      (PlaceRow & {
        osmType: 'node' | 'way' | 'relation' | null;
        osmId: bigint | null;
        tags: Prisma.JsonValue;
        score: number;
      })[]
    >`
      SELECT * FROM (
        SELECT ${PLACE_COLUMNS}, p."osmType", p."osmId", p.tags, ${match.score} AS score
        FROM places p
        WHERE ${match.where} AND ${notBlockedMaker(userId)}
      ) ranked
      ORDER BY score DESC, id
      LIMIT ${OURS_CANDIDATES}`;
    return rows.map((row) => {
      const item = toPlaceItem(row, lang, this.brands);
      return {
        score: row.score,
        spot: row.source !== 'osm',
        item: {
          source: 'place',
          id: item.id,
          name: item.name,
          category: item.category,
          location: item.location,
          isPindover: item.isPindover,
          hotCount: item.hotCount,
          prominence: item.prominence,
          type: null,
          address: placeAddress(asStringRecord(row.tags)),
          osmType: row.osmType,
          osmId: row.osmId?.toString() ?? null,
          brand: item.brand,
          bounds: null,
          countryCode: null,
        },
      };
    });
  }

  /** Null when Redis is down: the request then runs uncached. */
  private async inViewCacheKey(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    lang: string,
    map: MapScope,
  ): Promise<string | null> {
    try {
      const version = (await this.redis.get(IN_VIEW_CACHE_VERSION_KEY)) ?? '0';
      const box = [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat]
        .map((value) => value.toFixed(6))
        .join(',');
      const osm = this.osmPins() ? 'osm' : 'no-osm';
      return `places:in-view:v${version}:${map}:${zoom}:${box}:${categories?.join(',') ?? '*'}:${limit}:${lang}:${osm}`;
    } catch {
      return null;
    }
  }

  private async cacheGet<T>(key: string): Promise<T | null> {
    try {
      const value = await this.redis.get(key);
      return value ? (JSON.parse(value) as T) : null;
    } catch {
      return null;
    }
  }

  private async cacheSet(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch (error) {
      this.logger.warn(`In-view cache write failed: ${(error as Error).name}`);
    }
  }
}

/** Every name of the place as plain words after a space, for word-start matching. */
function searchTextWords(): Prisma.Sql {
  return Prisma.sql`(' ' || ${sqlWords(Prisma.sql`p."searchText"`)})`;
}

/** `searchWords` in SQL, for a text already normalized. */
function sqlWords(text: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`btrim(regexp_replace(${text}, ${SQL_WORD_SEPARATORS}, ' ', 'g'))`;
}

/** `normalizePlaceName` in SQL: lower case, no accents. */
function sqlNormalized(text: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`lower(regexp_replace(normalize(${text}, NFKD), '[\\u0300-\\u036f]', '', 'g'))`;
}

export function inBbox(bbox: Bbox): Prisma.Sql {
  return Prisma.sql`p.location && ST_MakeEnvelope(${bbox.minLng}, ${bbox.minLat}, ${bbox.maxLng}, ${bbox.maxLat}, 4326)::geography`;
}

/**
 * OpenStreetMap kinds shown only while their filter is on (Shahin, 2026-12-17): car parks, fuel stations, ATMs,
 * toilets and rentals would crowd the map, and the map without a filter stays exactly as it was. People's spots of these kinds
 * show as always.
 */
export const FILTER_ONLY_CATEGORIES: readonly PlaceCategory[] = [
  'parking',
  'fuel',
  'money',
  'toilets',
  'rental',
];

/** The picked categories, or without any every category but OpenStreetMap's [FILTER_ONLY_CATEGORIES]. */
export function inCategories(
  categories: readonly PlaceCategory[] | undefined,
): Prisma.Sql {
  return categories?.length
    ? Prisma.sql`AND p.category = ANY(${categories}::"PlaceCategory"[])`
    : Prisma.sql`AND NOT (p.source = 'osm' AND p.category = ANY(${FILTER_ONLY_CATEGORIES}::"PlaceCategory"[]))`;
}

/** Cell of a grid × grid split of the bbox, as "column, row". */
/** Width of a map tile at `zoom`, in degrees. */
function tileSize(zoom: number): number {
  return 360 / 2 ** zoom;
}

/** A square cell of the given size, anchored at 0°/0° so it doesn't move with the view. */
function mapCell(size: number): Prisma.Sql {
  return Prisma.sql`floor(p.lng / ${size}), floor(p.lat / ${size})`;
}

/**
 * While OSM pins are off (OSM_PINS_ENABLED=false) only our users' places are listed:
 * this leaves OpenStreetMap places out of a query over `places p`.
 */
/** A spot as listed: a place with its tags, distance (null without a point) and city. */
type SpotRow = PlaceRow & {
  tags: Prisma.JsonValue;
  distance: number | null;
  city: string | null;
};

/** An Explore spot with its rank (see `Ranked` in explore-feed.ts). */
export type ExploreSpotRow = SpotRow & {
  sort: number;
  tier: number;
  value: number;
};

/** Where Explore looks: near a point (Near me) or inside a picked place's bounds. */
/**
 * Explore's place: Near me, or a picked place. A picked place matches the country, region and city saved on each
 * place (PlaceAreasService), never a box across borders (Shahin, 2026-12-06); `bbox` narrows a small picked place
 * inside its country, or stands alone for older apps.
 */
export interface ExplorePlace {
  near?: { lat: number; lng: number; meters: number };
  bbox?: Bbox;
  area?: PlaceAreaFilter;
  /** An imported border (area_borders id): exactly what lies inside it, any level (Shahin, 2026-12-06). */
  borderId?: string;
}

/** A geography `column` inside the imported border [borderId], read from its small pieces. */
export function inBorder(column: Prisma.Sql, borderId: string): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM area_border_parts bp
    WHERE bp."borderId" = ${borderId}::uuid AND ST_Covers(bp.geom, ${column}::geometry))`;
}

export interface PlaceAreaFilter {
  countryCode: string;
  region?: string;
  city?: string;
}

/** The place row `alias` is in the picked country, and its region or city when given. */
export function inArea(alias: string, area: PlaceAreaFilter): Prisma.Sql {
  const p = Prisma.raw(alias);
  return Prisma.sql`${p}."countryCode" = ${area.countryCode}${
    area.region !== undefined
      ? Prisma.sql` AND ${p}.region = ${area.region}`
      : Prisma.empty
  }${
    area.city !== undefined
      ? Prisma.sql` AND ${p}.city = ${area.city}`
      : Prisma.empty
  }`;
}

export interface ExploreSpotFilter {
  asOf: Date;
  place: ExplorePlace | null;
  q?: string;
  after: { sort: number; id: string } | null;
  limit: number;
}

/** A place's flames as of the first page (`recent` counts those given since). */
const EXPLORE_FLAMES = Prisma.sql`greatest(p.popularity - COALESCE(r.n, 0), 0)::float8`;

/**
 * The page views that order equally known places: fame stops at 100, a million views a year, and the Eiffel Tower
 * has four (Shahin, 2026-12-27). Only where the fame comes from them: OSM tags alone give at most 50, and a place
 * whose topic isn't a place (fame.ts) keeps its views but not their fame. The same expression as
 * places_explore_rest_idx.
 */
const FAME_VIEWS = Prisma.sql`(CASE WHEN p.prominence > 50 THEN COALESCE(p.qrank, 0) ELSE 0 END)`;
/** Powers of two, so an unflamed place's `sort` holds its prominence and views exactly. */
const VIEWS_STEP = 2 ** 31;
const REST_STEP = 1024;
/** In a search a name match outranks any flame count, and a flame any fame (below 1; page views to about a thousand). */
const SEARCH_TIER_STEP = 1e7;
const SEARCH_FAME_STEP = 128;

/** The prominence and page views in an unflamed place's `sort`. */
function restPosition(sort: number): { prominence: number; views: number } {
  const known = sort * REST_STEP;
  const prominence = Math.floor(known);
  return { prominence, views: Math.round((known - prominence) * VIEWS_STEP) };
}

/**
 * How many of the next unflamed places (best known first) Explore reads to fill a page inside a picked place
 * before it reads the place's own rows instead: about a thousand rows, a few milliseconds, whatever the place.
 */
const EXPLORE_REST_SCAN = 1000;

/**
 * A circle the location index can use around a picked place without one (a border, a box): the place's
 * middle and its farthest corner, with some room. The place's own filter stays exact; this only narrows.
 */
function placeReach(place: ExplorePlace): Prisma.Sql {
  if (place.near || (!place.borderId && !place.bbox)) return Prisma.empty;
  const box = place.borderId
    ? Prisma.sql`(SELECT ST_Extent(bp.geom)::geometry FROM area_border_parts bp WHERE bp."borderId" = ${place.borderId}::uuid)`
    : Prisma.sql`ST_MakeEnvelope(${place.bbox!.minLng}, ${place.bbox!.minLat}, ${place.bbox!.maxLng}, ${place.bbox!.maxLat}, 4326)`;
  const centre = Prisma.sql`ST_Centroid(b.e)::geography`;
  const corner = (x: string, y: string) =>
    Prisma.sql`ST_Distance(${centre}, ST_SetSRID(ST_MakePoint(${Prisma.raw(`ST_${x}(b.e)`)}, ${Prisma.raw(`ST_${y}(b.e)`)}), 4326)::geography)`;
  const reach = Prisma.sql`(SELECT ${centre} AS centre, 1000 + 1.05 * GREATEST(${corner('XMin', 'YMin')}, ${corner('XMin', 'YMax')},
      ${corner('XMax', 'YMin')}, ${corner('XMax', 'YMax')}) AS meters FROM (SELECT ${box} AS e) b)`;
  // Uncorrelated, so they run once and the index takes the circle.
  return Prisma.sql`AND ST_DWithin(p.location, (SELECT r.centre FROM ${reach} r), (SELECT r.meters FROM ${reach} r))`;
}

/**
 * The city shown under a spot without a distance: its OSM address, else the
 * nearest OSM place's within 2 km, since custom spots have no address. Read
 * from a page of rows (alias) holding tags, lat and lng, after its LIMIT.
 */
function cityOf(alias: string): Prisma.Sql {
  const row = Prisma.raw(alias);
  const at = Prisma.sql`ST_SetSRID(ST_MakePoint(${row}.lng, ${row}.lat), 4326)::geography`;
  return Prisma.sql`COALESCE(${row}.tags ->> 'addr:city', (
    SELECT o.tags ->> 'addr:city' FROM places o
    WHERE o.source = 'osm' AND o.tags ->> 'addr:city' IS NOT NULL
      AND ST_DWithin(o.location, ${at}, ${CITY_RADIUS_METERS})
    ORDER BY o.location <-> ${at}
    LIMIT 1))`;
}

export function osmPinsFilter(enabled: boolean): Prisma.Sql {
  return enabled ? Prisma.empty : Prisma.sql`AND p.source <> 'osm'`;
}

/** Sights before parks before food and drink, schools and public offices last. */
export function categoryPriority(): Prisma.Sql {
  return Prisma.sql`CASE
    WHEN p.category IN ('attraction', 'museum', 'historic', 'landmark', 'viewpoint', 'zoo') THEN 0
    WHEN p.category IN ('park', 'nature', 'beach') THEN 1
    WHEN p.category IN ('education', 'public_office') THEN 3
    ELSE 2 END`;
}

/** "Herrengasse 14, Wien" from a place's OpenStreetMap address tags; null without a street or city. */
export function placeAddress(tags: Record<string, string>): string | null {
  const street = [tags['addr:street'], tags['addr:housenumber']]
    .filter(Boolean)
    .join(' ');
  const parts = [tags['addr:street'] ? street : undefined, tags['addr:city']];
  const address = parts.filter(Boolean).join(', ');
  return address || null;
}

function asStringRecord(value: Prisma.JsonValue): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry;
  }
  return result;
}

/** `names["name:<lang>"]` when OSM has it, else the default name. */
export function localizedName(
  row: Pick<PlaceRow, 'name' | 'names'>,
  lang: string,
): string {
  return asStringRecord(row.names)[`name:${lang}`] ?? row.name;
}

/** Plain-object view of the DTO, so callers can spread it into larger shapes. */
export type PlaceItem = Pick<PlaceItemDto, keyof PlaceItemDto>;

export function toPlaceItem(
  row: PlaceRow,
  lang: string,
  brands: BrandPolicy,
): PlaceItem {
  return {
    id: row.id,
    name: localizedName(row, lang),
    category: row.category,
    location: { lat: row.lat, lng: row.lng },
    isPindover:
      row.source === 'user' ? isListed(row.mapState) : row.popularity > 0,
    isNew: row.mapState === 'spark',
    hotCount: row.flameCount,
    prominence: row.prominence,
    coverPhotoId: null,
    coverImageId: null,
    coverSource: null,
    coverThumbUrl: null,
    hotByMe: false,
    showsHot: false,
    canMarkHot: false,
    isMine: false,
    brand: brands.present(row.brand),
  };
}

/**
 * Photon's areas, most important first as Photon ranks them, with countries,
 * regions and cities ahead of districts and counties, and each name only once
 * per place.
 */
export function destinations(areas: SearchResultDto[]): SearchResultDto[] {
  return uniqueDestinations([
    ...areas.filter((area) => BROAD_DESTINATION_TYPES.has(area.type ?? '')),
    ...areas.filter((area) => !BROAD_DESTINATION_TYPES.has(area.type ?? '')),
  ]);
}

/**
 * Marks both parts' failures as handled, so a part nobody awaits (the quick one of a plain JSON search) can't crash
 * the process; whoever awaits a part still gets its error.
 */
function handled<T extends Record<string, Promise<unknown>>>(parts: T): T {
  for (const part of Object.values(parts)) part.catch(() => undefined);
  return parts;
}

/** A map search answer from our places, Photon's results and the map's city (none in the quick part). */
function mapSearchAnswer(
  q: string,
  near: { lat: number; lng: number } | undefined,
  ours: Scored[],
  photon: SearchResultDto[],
  city: Bbox | null,
): SearchResponseDto {
  const cityHasAny =
    !!city &&
    (ours.some(({ item }) => inBox(item.location, city)) ||
      photon.some((item) => !isArea(item) && keepPhotonResult(item, q, city)));
  const within = cityHasAny ? city : null;
  const scored = photon
    .filter((item) => keepPhotonResult(item, q, within))
    .map((item) => ({ item, score: photonScore(item, q, near) }));
  // Our users' public spots are listed wherever they are (Shahin, 2026-12-01): the city only narrows OSM places.
  const inCity = within
    ? ours.filter(({ item, spot }) => spot || inBox(item.location, within))
    : ours;
  return {
    items: mergeSearchResults(inCity, scored, SEARCH_LIMIT),
    city: city && {
      west: city.minLng,
      south: city.minLat,
      east: city.maxLng,
      north: city.maxLat,
    },
    attribution: OSM_ATTRIBUTION,
  };
}

/** The first of each name within SAME_DESTINATION_METERS, in the given order. */
export function uniqueDestinations(
  ordered: SearchResultDto[],
): SearchResultDto[] {
  return ordered.filter(
    (area, index) =>
      !ordered
        .slice(0, index)
        .some(
          (earlier) =>
            earlier.name === area.name &&
            haversineMeters(earlier.location, area.location) <
              SAME_DESTINATION_METERS,
        ),
  );
}

/** MySpotDto from a spot's row (also for the Profile's Spots list). */
export function mySpotOf(
  place: {
    mapState: PlaceMapState;
    popularity: number;
    /** Others' flames whatever its state (OTHERS_FLAMES): a private spot at its bar comes back hot. */
    flames: number;
    hotBar: number | null;
    hiddenReason: ReportReason | null;
    sparkUntil: Date | null;
    createdAt: Date;
    outReason: SpotOutReason | null;
    /** Someone else added to it (OTHERS_CONTRIBUTED). */
    contributed: boolean;
    /** Left from Delete from Spotlight of an out or hidden spot; only a trip spot can have it (Profile lists none). */
    spotlightLocked?: boolean;
  },
  options: {
    bar: number;
    appealStatus: AppealStatus | null;
    tripTitle: string | null;
    myTripCount: number;
    now?: Date;
  },
): MySpotDto {
  const now = options.now ?? new Date();
  // Days on the map run from the first share and never restart (sparkUntil kept while private).
  const days = place.sparkUntil
    ? Math.ceil((place.sparkUntil.getTime() - now.getTime()) / DAY_MS)
    : null;
  const isPrivate = place.mapState === 'private';
  return {
    state: stateWord(place.mapState, place.popularity, options.bar),
    // New, hot or public after its days: on the map, ranked (Shahin, 2026-12-04).
    isPublic: LISTED_STATES.some((state) => state === place.mapState),
    // Put on Spotlight: a trip spot of mine; an out spot never comes back (Two worlds, 2026-12-13), nor the
    // trip spot left from deleting one from Spotlight (Shahin, 2026-12-17).
    canPublish: isPrivate && !place.spotlightLocked,
    // A trip spot has only the stop's own delete: Delete spot once it is on Spotlight (Shahin, 2026-12-17).
    canDelete: !isPrivate && !place.contributed,
    canLeave:
      place.contributed &&
      (isListed(place.mapState) || place.mapState === 'out'),
    outReason: place.mapState === 'out' ? place.outReason : null,
    sharedBefore: place.sparkUntil !== null,
    editableFields: editableFields(place.mapState),
    hiddenReason: place.mapState === 'hidden' ? place.hiddenReason : null,
    appealStatus: options.appealStatus,
    daysLeft:
      days === null
        ? null
        : place.mapState === 'spark'
          ? Math.max(1, days)
          : isPrivate
            ? Math.max(0, days)
            : null,
    madeAt: place.createdAt.toISOString(),
    tripTitle: options.tripTitle,
    myTripCount: options.myTripCount,
  };
}

/** How many trip covers place details carry for the "In N trips" row. */
const TRIP_COVERS = 3;

/**
 * Public, visible trips with a visible stop at [placeId] that [userId] is not
 * part of, owner or member (Shahin, 2026-11-30: "In N other trips", my own
 * trips never count, public or private), not of people with a block with
 * [userId] either way: what "In N trips" counts and lists.
 */
export function placeTripsWhere(
  userId: string,
  placeId: string,
  notTripId?: string,
): Prisma.TripWhereInput {
  return {
    ...(notTripId && { id: { not: notTripId } }),
    markers: { some: { placeId, hiddenAt: null } },
    AND: [
      {
        OR: [
          // My trips, owned or joined, private too.
          { ownerId: userId },
          { members: { some: { userId } } },
          // Everyone else's public trips, not of people with a block either way.
          {
            visibility: 'public',
            hiddenAt: null,
            owner: {
              status: 'active',
              ...BlocksService.notBlockedWith(userId),
            },
          },
        ],
      },
    ],
  };
}
