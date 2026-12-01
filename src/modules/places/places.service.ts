import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { DEFAULT_PAGE_SIZE } from '../../common/pagination/pagination';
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
  maxSpanForZoom,
  OSM_FILL_MIN_ZOOM,
  parseBbox,
  parseTile,
  snapBbox,
} from './bbox';
import { haversineMeters } from '../routing/geo';
import { normalizePlaceName } from './normalize-name';
import { placeImageCredit } from './commons-metadata';
import {
  BEST_PHOTO_FIRST,
  PlaceCoversService,
  photoBeatsCommons,
} from './place-covers.service';
import { BrandPolicy, type BrandRef } from './brands';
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
  LISTED,
  makersTripTitles,
  mapTier,
  NEW_SPOT,
  notBlockedMaker,
  OTHERS_FLAMES,
} from './spot-sql';
import { placeImageKeys } from './place-image-keys';
import {
  DAY_MS,
  editableFields,
  effectiveBar,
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
  type NearbyPageDto,
  type NearbyPlaceDto,
  type NearbyQueryDto,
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
  type SpotPageDto,
  type SpotSearchQueryDto,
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
const DEFAULT_RADIUS_KM = 5;
const NEARBY_TOP_UP_BELOW = 10;
/** Nearby's gap between map tiers: more than any place's flames over distance, so a tier always comes first. */
const NEARBY_TIER_STEP = 1e9;
/** How far a spot without an OSM address looks for the nearest OSM place's city. */
const CITY_RADIUS_METERS = 2000;
const SEARCH_LIMIT = 10;
/** Spot search: the name match outranks distance, which outranks the tier (hot, new, flamed OSM, OSM). */
const SPOTS_NAME_TIER = 1e9;
const SPOTS_MAX_DISTANCE = 1e8;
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
/** Sights that top up Nearby; cafés and bars are too many to be useful there. */
const SIGHT_CATEGORIES: PlaceCategory[] = [
  'attraction',
  'museum',
  'historic',
  'landmark',
  'viewpoint',
  'zoo',
];

export interface PlaceRow {
  id: string;
  name: string;
  names: Prisma.JsonValue;
  category: PlaceCategory;
  lat: number;
  lng: number;
  popularity: number;
  prominence: number;
  /** Selected by PLACE_COLUMNS; absent where a query doesn't need it. */
  brand?: BrandRef | null;
  source?: PlaceSource;
  mapState?: PlaceMapState;
}

/** A place's brand as JSON (`BrandRef`), null without one. */
const BRAND_JSON = Prisma.sql`(SELECT json_build_object('id', b.id, 'name', b.name, 'wikidataId', b."wikidataId", 'logoHash', b."logoHash") FROM brands b WHERE b.id = p."brandId")`;

/** Columns every place list selects (PlaceRow). */
export const PLACE_COLUMNS = Prisma.sql`p.id, p.name, p.names, p.category, p.lat, p.lng, p.popularity, p.prominence, ${BRAND_JSON} AS brand, p.source, p."mapState"`;

/**
 * Map, search and discovery reads over our places (geo-discovery skill).
 * Only OSM places and custom spots new or hot on the map are ever listed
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
    query: Pick<InViewQueryDto, 'zoom' | 'categories' | 'limit'> & {
      q?: string;
    },
    lang: string,
  ): Promise<InViewResponseDto> {
    const zoom = Math.floor(query.zoom);
    const bbox = snapBbox(requested, zoom);
    const limit = query.limit ?? DEFAULT_IN_VIEW_LIMIT;
    if (query.q) return this.placesNamed(bbox, query.q, limit, lang);
    const categories = query.categories?.length
      ? [...query.categories].sort()
      : undefined;

    const key = await this.inViewCacheKey(bbox, zoom, categories, limit, lang);
    // The cache is shared by everyone; covers and hotByMe are per viewer.
    const cached = key ? await this.cacheGet<InViewResponseDto>(key) : null;
    const result =
      cached ??
      (zoom >= OSM_FILL_MIN_ZOOM
        ? await this.inViewDetailed(bbox, zoom, categories, limit, lang)
        : await this.inViewOverview(bbox, zoom, categories, limit, lang));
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
      WHERE p."isActive" AND p.popularity > 0 AND ${LISTED} AND ${notBlockedMaker(userId)}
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

  /** Deprecated (2026-12-01): the app asks GET /places/spots without q instead. Removed once no build calls it. */
  async nearby(
    userId: string,
    query: NearbyQueryDto,
    lang: string,
  ): Promise<NearbyPageDto> {
    const { items, nextCursor, attribution } = await this.aroundPoint(
      userId,
      { lat: query.lat, lng: query.lng },
      query,
      lang,
    );
    return {
      items: items.map(({ city: _city, ...item }) => ({
        ...item,
        distanceMeters: item.distanceMeters ?? 0,
      })),
      nextCursor,
      attribution,
    };
  }

  /**
   * Places around a point, in the map's order (Shahin, 2026-11-30): hot spots,
   * then new spots (flames or not), then flamed OSM places; within each, flames
   * over distance, so a new spot without flames ranks by how near it is. A
   * first page with fewer than 10 is topped up with OSM sights by distance
   * (while OSM pins are on). The point is used for this query only.
   */
  private async aroundPoint(
    userId: string,
    near: { lat: number; lng: number },
    query: { radiusKm?: number; cursor?: string; limit?: number },
    lang: string,
  ): Promise<SpotPageDto> {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const radius = (query.radiusKm ?? DEFAULT_RADIUS_KM) * 1000;
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${near.lng}, ${near.lat}), 4326)::geography`;
    const after = query.cursor ? decodeScoreCursor(query.cursor) : null;
    const tier = mapTier(this.rankMinLikes());

    const rows = await this.prisma.$queryRaw<SpotRow[]>`
      SELECT page.*, ${cityOf('page')} AS city FROM (
        SELECT * FROM (
          SELECT ${PLACE_COLUMNS}, p.tags, ST_Distance(p.location, ${point}) AS distance,
                 (3 - ${tier}) * ${NEARBY_TIER_STEP}::float8
                   + (p.popularity + 1) / power(1 + ST_Distance(p.location, ${point}) / 1000.0, 1.2) AS score
          FROM places p
          WHERE p."isActive" AND (p.popularity > 0 OR ${NEW_SPOT}) AND ${LISTED} AND ${notBlockedMaker(userId)}
            ${osmPinsFilter(this.osmPins())} AND ST_DWithin(p.location, ${point}, ${radius})
        ) ranked
        WHERE ${
          after
            ? Prisma.sql`(ranked.score < ${after.score} OR (ranked.score = ${after.score} AND ranked.id < ${after.id}::uuid))`
            : Prisma.sql`true`
        }
        ORDER BY ranked.score DESC, ranked.id DESC
        LIMIT ${limit + 1}
      ) page
      ORDER BY page.score DESC, page.id DESC`;

    const kept = rows.slice(0, limit);
    const items = kept.map((row) => this.toSpot(row, lang));
    const hasMore = rows.length > limit;
    const last = kept[kept.length - 1];

    if (
      this.osmPins() &&
      !after &&
      !hasMore &&
      items.length < NEARBY_TOP_UP_BELOW
    ) {
      const sights = await this.prisma.$queryRaw<SpotRow[]>`
        SELECT page.*, ${cityOf('page')} AS city FROM (
          SELECT ${PLACE_COLUMNS}, p.tags, ST_Distance(p.location, ${point}) AS distance
          FROM places p
          WHERE p."isActive" AND p.source = 'osm' AND p.popularity = 0
            AND p.category = ANY(${SIGHT_CATEGORIES}::"PlaceCategory"[])
            AND ST_DWithin(p.location, ${point}, ${radius})
          ORDER BY p.location <-> ${point}
          LIMIT ${limit - items.length}
        ) page
        ORDER BY page.distance`;
      items.push(...sights.map((row) => this.toSpot(row, lang)));
    }

    return {
      items: await this.personalize(userId, items),
      nextCursor: hasMore ? encodeScoreCursor(last.score, last.id) : null,
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * Popular spots from everywhere, for the Search tab while Near me is off
   * (Shahin, 2026-12-01): the map's tiers without distance, so hot spots, then
   * new spots, then flamed OSM places; within each the most flames, then the
   * newest. No OSM top-up: without a point there is no "around".
   */
  private async popularEverywhere(
    userId: string,
    query: { cursor?: string; limit?: number },
    lang: string,
  ): Promise<SpotPageDto> {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeScoreCursor(query.cursor) : null;
    const tier = mapTier(this.rankMinLikes());
    // Flames are whole numbers; the creation time adds less than one, so it only orders equal flames.
    const rows = await this.prisma.$queryRaw<SpotRow[]>`
      SELECT page.*, ${cityOf('page')} AS city FROM (
        SELECT * FROM (
          SELECT ${PLACE_COLUMNS}, p.tags, NULL::float8 AS distance,
                 (3 - ${tier}) * ${NEARBY_TIER_STEP}::float8 + p.popularity
                   + extract(epoch FROM p."createdAt") / 1e10 AS score
          FROM places p
          WHERE p."isActive" AND (p.popularity > 0 OR ${NEW_SPOT}) AND ${LISTED} AND ${notBlockedMaker(userId)}
            ${osmPinsFilter(this.osmPins())}
        ) ranked
        WHERE ${
          after
            ? Prisma.sql`(ranked.score < ${after.score} OR (ranked.score = ${after.score} AND ranked.id < ${after.id}::uuid))`
            : Prisma.sql`true`
        }
        ORDER BY ranked.score DESC, ranked.id DESC
        LIMIT ${limit + 1}
      ) page
      ORDER BY page.score DESC, page.id DESC`;
    const kept = rows.slice(0, limit);
    const last = kept[kept.length - 1];
    return {
      items: await this.personalize(
        userId,
        kept.map((row) => this.toSpot(row, lang)),
      ),
      nextCursor:
        rows.length > limit && last
          ? encodeScoreCursor(last.score, last.id)
          : null,
      attribution: OSM_ATTRIBUTION,
    };
  }

  private toSpot(row: SpotRow, lang: string): SpotDto {
    return {
      ...toPlaceItem(row, lang, this.brands),
      distanceMeters: row.distance === null ? null : Math.round(row.distance),
      city: row.city,
    };
  }

  /**
   * Around a pin (Tripinly Pro, the same entitlement as routes): the places
   * in the circle, at most APP_AROUND_MAX_PINS, with how many of each kind
   * the circle holds. When the circle holds more, they are spread over it
   * (Shahin, 2026-11-18): the ring is cut into a grid of cells (a quarter of
   * the radius wide) and each cell's best place goes first (hot spots, then
   * Tripinly spots, then the best known, then nearest), so a bigger ring
   * shows places out to its edge instead of only the nearest ones. The ones
   * picked are listed hot spots first, Tripinly spots before OSM places, then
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
    const inCircle = Prisma.sql`p."isActive" AND ${LISTED} AND ${notBlockedMaker(userId)}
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
        SELECT id, name, names, category, lat, lng, popularity, prominence, brand, source, "mapState", distance FROM (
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
    const near =
      query.lat !== undefined && query.lng !== undefined
        ? { lat: query.lat, lng: query.lng }
        : undefined;
    if (query.scope === 'destination') {
      const areas = await this.photon.search({
        q: query.q,
        lang,
        near,
        layers: DESTINATION_LAYERS,
      });
      return {
        items: destinations(areas),
        city: null,
        attribution: OSM_ATTRIBUTION,
      };
    }
    // Places come from the city the map is in while it has any; otherwise from
    // anywhere, so the camera can go to another city (Shahin, 2026-11-20). Its
    // bounds are looked up while the places are, and the app frames by them.
    // While OSM pins are off only our users' places are found: no Photon addresses either.
    const [ours, photon, city] = await Promise.all([
      this.searchOurs(userId, query.q, lang, near),
      this.osmPins()
        ? this.photon.search({ q: query.q, lang, near })
        : Promise.resolve([]),
      near ? this.photon.cityAt({ ...near, lang }) : Promise.resolve(null),
    ]);
    const cityHasAny =
      !!city &&
      (ours.some(({ item }) => inBox(item.location, city)) ||
        photon.some(
          (item) => !isArea(item) && keepPhotonResult(item, query.q, city),
        ));
    const within = cityHasAny ? city : null;
    const scored = photon
      .filter((item) => keepPhotonResult(item, query.q, within))
      .map((item) => ({ item, score: photonScore(item, query.q, near) }));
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

  /**
   * Spot search on the Search tab: only our places, from anywhere, no Photon
   * (Shahin, 2026-11-23). The best name match first (exact, then name start,
   * then a word start), then the nearest with a point, then hot spots, new
   * spots, flamed OSM places and the rest, then the best known (Shahin,
   * 2026-11-29). Only listed places match, never someone's with a block with
   * the caller. The point is used for this query only.
   */
  async spots(
    userId: string,
    query: SpotSearchQueryDto,
    lang: string,
  ): Promise<SpotPageDto> {
    const near =
      query.lat !== undefined && query.lng !== undefined
        ? { lat: query.lat, lng: query.lng }
        : undefined;
    // Without search text the Search tab's grid (Shahin, 2026-12-01): around the point with Near me on, else popular everywhere.
    if (!query.q) {
      return near
        ? this.aroundPoint(userId, near, query, lang)
        : this.popularEverywhere(userId, query, lang);
    }
    const match = this.nameMatch(query.q, near);
    if (!match)
      return { items: [], nextCursor: null, attribution: OSM_ATTRIBUTION };
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeScoreCursor(query.cursor) : null;
    const distance = near
      ? Prisma.sql`ST_Distance(p.location, ST_SetSRID(ST_MakePoint(${near.lng}, ${near.lat}), 4326)::geography)`
      : Prisma.sql`NULL::float8`;
    const tier = mapTier(this.rankMinLikes());
    const rank = near
      ? Prisma.sql`${match.nameTier} * ${SPOTS_NAME_TIER}::float8
          - least(${distance}, ${SPOTS_MAX_DISTANCE}::float8)
          + (3 - ${tier}) * 0.1 + p.prominence / 100000.0`
      : Prisma.sql`${match.nameTier} * ${SPOTS_NAME_TIER}::float8
          + (3 - ${tier}) * 1000000.0 + p.prominence * 1000.0 + ln(1 + p.popularity)`;
    const rows = await this.prisma.$queryRaw<SpotRow[]>`
      SELECT page.*, ${cityOf('page')} AS city FROM (
        SELECT * FROM (
          SELECT ${PLACE_COLUMNS}, p.tags, ${distance} AS distance, ${rank} AS score
          FROM places p
          WHERE ${match.where} AND ${notBlockedMaker(userId)}
        ) ranked
        WHERE ${
          after
            ? Prisma.sql`(ranked.score < ${after.score} OR (ranked.score = ${after.score} AND ranked.id > ${after.id}::uuid))`
            : Prisma.sql`true`
        }
        ORDER BY ranked.score DESC, ranked.id
        LIMIT ${limit + 1}
      ) page
      ORDER BY page.score DESC, page.id`;
    const kept = rows.slice(0, limit);
    const last = kept[kept.length - 1];
    return {
      items: await this.personalize(
        userId,
        kept.map((row) => this.toSpot(row, lang)),
      ),
      nextCursor:
        rows.length > limit && last
          ? encodeScoreCursor(last.score, last.id)
          : null,
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * What a stop tapped on the map is: one of our public places within 25 m,
   * else the Photon address there, else a place named by its coordinates.
   * The point is used for this lookup only and not logged.
   */
  async placeAt(lat: number, lng: number, lang: string): Promise<PlaceInput> {
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
    const [ours] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM places p
      WHERE p."isActive" AND ${LISTED}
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
    };
  }

  /** A place by id, if the caller may see it (PlaceMatchingService.isVisible). */
  async get(
    userId: string,
    placeId: string,
    lang: string,
  ): Promise<PlaceDetailDto> {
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
        prominence: true,
        source: true,
        isActive: true,
        osmType: true,
        osmId: true,
        tags: true,
        createdById: true,
        mapState: true,
        description: true,
        retrialsUsed: true,
        leftMapFrom: true,
        hiddenReason: true,
        sparkUntil: true,
        hotBar: true,
        spotDeletedAt: true,
        createdAt: true,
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
    const isMine = place.source === 'user' && place.createdById === userId;
    // "In N trips" only for a custom spot on the map, new or hot (Shahin, 2026-11-30: a private spot, even in a public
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
      myTrip,
    ] = await Promise.all([
      this.personalize(userId, [toPlaceItem(place, lang, this.brands)]),
      this.placeTripPhotos(userId, place.id),
      this.placeCommonsImages(place.id),
      this.addedBy(userId, place),
      listsTrips
        ? this.prisma.trip.count({ where: placeTripsWhere(userId, place.id) })
        : 0,
      // The covers of the first three on the "In N trips" row, in the trips sheet's order.
      listsTrips
        ? this.prisma.trip.findMany({
            where: placeTripsWhere(userId, place.id),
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
      this.prisma.trip.findFirst({
        where: myPlaceTripsWhere(userId, place.id),
        select: { id: true },
      }),
    ]);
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
      photoThumbUrls: tripPhotos.flatMap((photo) => photo.thumbUrl ?? []),
      // The first image is the cover (coversOf): Commons first until a photo has a like.
      images:
        tripPhotos.length > 0 && photoBeatsCommons(topLikes, commons.length > 0)
          ? [...tripPhotos, ...commons]
          : [...commons, ...tripPhotos],
      address: placeAddress(tags),
      tripCount,
      tripCovers,
      inMyTrips: myTrip !== null,
      addedBy,
      description: place.source === 'user' ? place.description : null,
      isMine,
      mySpot: mySpot?.dto ?? null,
      spotDeleted: place.spotDeletedAt !== null,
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
    const listed = place.mapState === 'spark' || place.mapState === 'hot';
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

  /** The maker's own view of their spot (MySpotDto). */
  private async mySpot(
    userId: string,
    place: {
      id: string;
      mapState: PlaceMapState;
      popularity: number;
      hotBar: number | null;
      retrialsUsed: number;
      leftMapFrom: PlaceMapState | null;
      hiddenReason: ReportReason | null;
      sparkUntil: Date | null;
      createdAt: Date;
    },
  ): Promise<{ dto: MySpotDto; flames: number }> {
    const [appeal, titles, [{ flames }]] = await Promise.all([
      this.prisma.appeal.findFirst({
        where: { targetType: 'place', targetId: place.id },
        orderBy: { createdAt: 'desc' },
        select: { status: true },
      }),
      makersTripTitles(this.prisma, userId, [place.id]),
      this.prisma.$queryRaw<{ flames: number }[]>`
        SELECT ${OTHERS_FLAMES} AS flames FROM places p WHERE p.id = ${place.id}::uuid`,
    ]);
    const dto = mySpotOf(
      { ...place, flames },
      {
        bar: this.spotState.bar(),
        maxRetrials: this.config.get('APP_SPOT_MAX_RETRIALS', { infer: true }),
        appealStatus: appeal?.status ?? null,
        tripTitle: titles.get(place.id) ?? null,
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
   * Fills each place's cover (see `coversOf`) and hotByMe for this viewer.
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
        hotByMe: liked.has(item.id),
        showsHot: flame?.shows ?? false,
        canMarkHot: flame?.can ?? false,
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
  ): Promise<Map<string, { shows: boolean; can: boolean }>> {
    const places = await this.prisma.place.findMany({
      where: { id: { in: ids } },
      select: { id: true, source: true, mapState: true, createdById: true },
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
          (p.source === 'osm' ||
            p.mapState !== 'private' ||
            withPublicStop.has(p.id));
        return [p.id, { shows, can: shows && p.createdById !== userId }];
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
        uploaderId: string;
        likes: number;
      }[]
    >`
      SELECT q.id, p.width, p.height, p."uploaderId", q.likes FROM (${this.covers.representativePhotos(userId, [placeId])}) q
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
        credit: placeImageCredit(row),
        uploader: null,
      };
    });
  }

  /**
   * Zoom ≥ 14: Tripinly places by popularity, then OSM places spread over the view.
   * The spreading cells are fixed on the map, not on the view, so panning keeps the
   * same picks for the same streets.
   */
  private async inViewDetailed(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    lang: string,
  ): Promise<InViewResponseDto> {
    const minLikes = this.rankMinLikes();
    const tripinly = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND ${LISTED} AND (${hotSpot(minLikes)} OR ${NEW_SPOT})
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)}
      ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id
      LIMIT ${limit}`;
    const osm = await this.osmFill(
      bbox,
      zoom,
      categories,
      limit - tripinly.length,
      minLikes,
      false,
    );
    return {
      places: [...tripinly, ...osm].map((row) =>
        toPlaceItem(row, lang, this.brands),
      ),
      clusters: [],
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * Zoom < 14: Tripinly places, clustered per map tile when there are more than `limit`;
   * from zoom 10, well-known OSM places fill up to `limit`.
   */
  private async inViewOverview(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    lang: string,
  ): Promise<InViewResponseDto> {
    const minLikes = this.rankMinLikes();
    const rows = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND ${LISTED} AND (${hotSpot(minLikes)} OR ${NEW_SPOT})
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)}
      ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id
      LIMIT ${limit + 1}`;
    if (rows.length <= limit) {
      // Until there are enough hot spots, OSM's notable places fill the map.
      const osm =
        zoom >= OSM_NOTABLE_MIN_ZOOM
          ? await this.osmFill(
              bbox,
              zoom,
              categories,
              limit - rows.length,
              minLikes,
              true,
            )
          : [];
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
                'lat', p.lat, 'lng', p.lng, 'popularity', p.popularity,
                'prominence', p.prominence, 'brand', ${BRAND_JSON},
                'source', p.source, 'mapState', p."mapState")
              ORDER BY ${mapTier(minLikes)}, p.popularity DESC, p.id))[1] AS top
      FROM places p
      WHERE p."isActive" AND ${LISTED} AND (${hotSpot(minLikes)} OR ${NEW_SPOT})
        ${osmPinsFilter(this.osmPins())} AND ${inBbox(bbox)} ${inCategories(categories)}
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
   * cached: searches are many and short-lived.
   */
  private async placesNamed(
    bbox: Bbox,
    q: string,
    limit: number,
    lang: string,
  ): Promise<InViewResponseDto> {
    const normalized = normalizePlaceName(q);
    const words = searchWords(q);
    if (normalized.length < 2 || !words) {
      return { places: [], clusters: [], attribution: OSM_ATTRIBUTION };
    }
    const like = (text: string) => text.replace(/[\\%_]/g, '\\$&');
    const rows = await this.prisma.$queryRaw<PlaceRow[]>`
      SELECT ${PLACE_COLUMNS} FROM places p
      WHERE p."isActive" AND ${LISTED}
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
   * OSM places with fewer than `minLikes` flames (custom spots come before them), flamed ones first.
   * Well-known places (prominence ≥ OSM_NOTABLE_MIN_PROMINENCE) come first, the
   * best known first, so a place shown at one zoom stays at every closer zoom:
   * a map square's top places are also the top places of the smaller squares
   * inside it. The rest are spread over cells fixed on the map (so panning keeps
   * the same picks): each cell's best place first, sights before parks before
   * food, the best known first. `notableOnly` keeps the well-known places only
   * (10-maps-places-routing.md).
   */
  private async osmFill(
    bbox: Bbox,
    zoom: number,
    categories: PlaceCategory[] | undefined,
    limit: number,
    minLikes: number,
    notableOnly: boolean,
  ): Promise<PlaceRow[]> {
    if (limit <= 0) return [];
    const notable = notableOnly
      ? Prisma.sql`AND p.prominence >= ${OSM_NOTABLE_MIN_PROMINENCE}`
      : Prisma.empty;
    return this.prisma.$queryRaw<PlaceRow[]>`
      SELECT id, name, names, category, lat, lng, popularity, prominence, brand, source, "mapState" FROM (
        SELECT ${PLACE_COLUMNS},
               row_number() OVER (
                 PARTITION BY ${mapCell(tileSize(zoom) / OSM_FILL_CELLS_PER_TILE)}
                 ORDER BY ${categoryPriority()}, p.prominence DESC, p.id
               ) AS rank_in_cell,
               ${categoryPriority()} AS priority
        FROM places p
        WHERE p."isActive" AND p.source = 'osm'
          ${osmPinsFilter(this.osmPins())} AND p.popularity < ${minLikes}
          AND ${inBbox(bbox)} ${inCategories(categories)} ${notable}
      ) spread
      ORDER BY
        (popularity > 0) DESC,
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
   * matching (two characters).
   */
  private nameMatch(
    query: string,
    near: { lat: number; lng: number } | undefined,
  ): { where: Prisma.Sql; score: Prisma.Sql; nameTier: Prisma.Sql } | null {
    const q = normalizePlaceName(query);
    const words = searchWords(query);
    if (q.length < 2 || !words) return null;
    const like = (text: string) => text.replace(/[\\%_]/g, '\\$&');
    const w = SEARCH_WEIGHTS;
    const proximity = near
      ? Prisma.sql`+ ${w.near}::float8 / (1 + ST_Distance(p.location, ST_SetSRID(ST_MakePoint(${near.lng}, ${near.lat}), 4326)::geography) / ${w.nearMeters}::float8)`
      : Prisma.empty;
    const name = Prisma.sql`regexp_replace(p."normalizedName", ${SQL_WORD_SEPARATORS}, ' ', 'g')`;
    return {
      where: Prisma.sql`p."isActive" AND ${LISTED}
          ${osmPinsFilter(this.osmPins())}
          AND (${q} <% p."searchText" OR p."searchText" LIKE ${'%' + like(q) + '%'})
          AND ${searchTextWords()} LIKE ${'% ' + like(words) + '%'}`,
      score: Prisma.sql`CASE
            WHEN ${name} LIKE ${like(words) + '%'} THEN ${w.nameStart}::float8
            ELSE ${w.wordStart}::float8
          END
          + CASE WHEN ${name} = ${words} THEN ${w.exact}::float8 ELSE 0 END
          + ${w.prominence}::float8 * p.prominence / 100.0
          + ${w.hot}::float8 * ln(1 + p.popularity)
          ${proximity}`,
      nameTier: Prisma.sql`(CASE WHEN ${name} = ${words} THEN 3
            WHEN ${name} LIKE ${like(words) + '%'} THEN 2 ELSE 1 END)`,
    };
  }

  /** Our places for a search, each with its score (see `search-ranking.ts`). */
  private async searchOurs(
    userId: string,
    query: string,
    lang: string,
    near: { lat: number; lng: number } | undefined,
  ): Promise<Scored[]> {
    // One letter is left to Photon's prefix search.
    const match = this.nameMatch(query, near);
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
          isTripinly: item.isTripinly,
          hotCount: item.hotCount,
          prominence: item.prominence,
          type: null,
          address: placeAddress(asStringRecord(row.tags)),
          osmType: row.osmType,
          osmId: row.osmId?.toString() ?? null,
          brand: item.brand,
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
  ): Promise<string | null> {
    try {
      const version = (await this.redis.get(IN_VIEW_CACHE_VERSION_KEY)) ?? '0';
      const box = [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat]
        .map((value) => value.toFixed(6))
        .join(',');
      const osm = this.osmPins() ? 'osm' : 'no-osm';
      return `places:in-view:v${version}:${zoom}:${box}:${categories?.join(',') ?? '*'}:${limit}:${lang}:${osm}`;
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
  return Prisma.sql`(' ' || regexp_replace(p."searchText", ${SQL_WORD_SEPARATORS}, ' ', 'g'))`;
}

function inBbox(bbox: Bbox): Prisma.Sql {
  return Prisma.sql`p.location && ST_MakeEnvelope(${bbox.minLng}, ${bbox.minLat}, ${bbox.maxLng}, ${bbox.maxLat}, 4326)::geography`;
}

function inCategories(categories: PlaceCategory[] | undefined): Prisma.Sql {
  return categories
    ? Prisma.sql`AND p.category = ANY(${categories}::"PlaceCategory"[])`
    : Prisma.empty;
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
/** A row of the spots grid: a place with its tags, distance (null without a point), rank and city. */
type SpotRow = PlaceRow & {
  tags: Prisma.JsonValue;
  distance: number | null;
  score: number;
  city: string | null;
};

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
    isTripinly:
      row.source === 'user'
        ? row.mapState === 'spark' || row.mapState === 'hot'
        : row.popularity > 0,
    isNew: row.mapState === 'spark',
    hotCount: row.popularity,
    prominence: row.prominence,
    coverPhotoId: null,
    coverImageId: null,
    coverSource: null,
    coverThumbUrl: null,
    hotByMe: false,
    showsHot: false,
    canMarkHot: false,
    brand: brands.present(row.brand),
  };
}

function encodeScoreCursor(score: number, id: string): string {
  return Buffer.from(JSON.stringify([score, id])).toString('base64url');
}

function decodeScoreCursor(cursor: string): { score: number; id: string } {
  try {
    const [score, id] = JSON.parse(
      Buffer.from(cursor, 'base64url').toString(),
    ) as unknown[];
    if (
      typeof score === 'number' &&
      Number.isFinite(score) &&
      typeof id === 'string' &&
      /^[0-9a-f-]{36}$/i.test(id)
    ) {
      return { score, id };
    }
  } catch {
    // fall through
  }
  throw AppException.validation({ cursor: ['invalidCursor'] });
}

/**
 * Photon's areas, most important first as Photon ranks them, with countries,
 * regions and cities ahead of districts and counties, and each name only once
 * per place.
 */
export function destinations(areas: SearchResultDto[]): SearchResultDto[] {
  const ordered = [
    ...areas.filter((area) => BROAD_DESTINATION_TYPES.has(area.type ?? '')),
    ...areas.filter((area) => !BROAD_DESTINATION_TYPES.has(area.type ?? '')),
  ];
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
    retrialsUsed: number;
    leftMapFrom: PlaceMapState | null;
    hiddenReason: ReportReason | null;
    sparkUntil: Date | null;
    createdAt: Date;
  },
  options: {
    bar: number;
    maxRetrials: number;
    appealStatus: AppealStatus | null;
    tripTitle: string | null;
    now?: Date;
  },
): MySpotDto {
  const off = place.mapState === 'off_map';
  const retryLeft = place.retrialsUsed < options.maxRetrials;
  const canRetrial = off && retryLeft;
  const now = options.now ?? new Date();
  // Days on the map run from the first share and never restart (sparkUntil kept while private).
  const days = place.sparkUntil
    ? Math.ceil((place.sparkUntil.getTime() - now.getTime()) / DAY_MS)
    : null;
  const isPrivate = place.mapState === 'private';
  return {
    state: stateWord(place.mapState, place.popularity, options.bar),
    isPublic: place.mapState === 'spark' || place.mapState === 'hot',
    // A private spot at its bar goes back on the map hot, without the Retry (SpotStateService.publish).
    canPublish:
      (isPrivate &&
        (days === null ||
          days > 0 ||
          retryLeft ||
          place.flames >= effectiveBar(place.hotBar, options.bar))) ||
      canRetrial,
    canRetrial,
    sharedBefore: place.sparkUntil !== null,
    offReason: off
      ? place.leftMapFrom === 'hot'
        ? 'lost_flames'
        : 'trial_ended'
      : null,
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
): Prisma.TripWhereInput {
  return {
    visibility: 'public',
    hiddenAt: null,
    ownerId: { not: userId },
    members: { none: { userId } },
    owner: { status: 'active', ...BlocksService.notBlockedWith(userId) },
    markers: { some: { placeId, hiddenAt: null } },
  };
}

/** A trip of [userId]'s (owner or member, any visibility) with a visible stop at [placeId]: "other" trips. */
function myPlaceTripsWhere(
  userId: string,
  placeId: string,
): Prisma.TripWhereInput {
  return {
    OR: [{ ownerId: userId }, { members: { some: { userId } } }],
    markers: { some: { placeId, hiddenAt: null } },
  };
}
