import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import { StorageService } from '../../common/storage/storage.service';
import { Prisma } from '../../generated/prisma/client';
import { type Bbox, inLngLatBox, parseBbox } from '../places/bbox';
import { PhotonClient } from '../places/photon.client';
import { PlaceCoversService } from '../places/place-covers.service';
import { OSM_ATTRIBUTION } from '../places/places.dto';
import {
  type ExplorePlace,
  type ExploreSpotRow,
  inArea,
  inBorder,
  type PlaceAreaFilter,
  PlacesService,
} from '../places/places.service';
import { SEARCH_WEIGHTS } from '../places/search-ranking';
import { toTripSummaries, tripSummaryInclude } from '../trips/trip.mapper';
import {
  type ExploreCursor,
  type KindPosition,
  type Ranked,
  decodeExploreCursor,
  encodeExploreCursor,
  filtersHash,
  mixPage,
  nextPosition,
} from './explore-feed';
import {
  EXPLORE_PAGE_SIZE,
  type ExploreArea,
  type ExploreItemDto,
  type ExplorePageDto,
  type ExplorePeriod,
  type ExploreQueryDto,
} from './explore.dto';

/** A picked region's or city's name at its location changes rarely: kept a day. */
const AREA_CACHE_SECONDS = 24 * 60 * 60;

/** How far back week, month and year reach: trips that ended since then. */
const PERIOD_DAYS: Partial<Record<ExplorePeriod, number>> = {
  week: 7,
  month: 30,
  year: 365,
};

/** The search score outranks any like count; Upcoming's days outrank likes within a tier. */
const TRIP_TIER_STEP = 1e9;
const UPCOMING_TIER_STEP = 1e12;
const UPCOMING_DAY_STEP = 1e7;

type TripRow = Ranked;

/**
 * Explore, one list (Shahin 2026-12-03): public trips and spots, mixed under
 * All. Each kind is ranked on its own and the page mixes them (see
 * explore-feed.ts). Trips: public, not hidden, an active owner, at least one
 * stop, dated, no block either way; the caller's own included (`role` tells the
 * app not to offer Save). A running trip, from the day before its start to the
 * day after its end, never shows. Likes and flames count as of the first page,
 * so the list doesn't shift while it is scrolled. A point or a picked place is
 * used for this query only: never stored or logged.
 */
@Injectable()
export class ExploreService {
  private readonly logger = new Logger(ExploreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
    private readonly covers: PlaceCoversService,
    private readonly places: PlacesService,
    private readonly photon: PhotonClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async feed(
    userId: string,
    query: ExploreQueryDto,
    lang: string,
  ): Promise<ExplorePageDto> {
    const kind = query.kind ?? 'all';
    const period = kind === 'trips' ? (query.period ?? 'all') : 'all';
    const limit = query.limit ?? EXPLORE_PAGE_SIZE;
    const place = await this.placeOf(query);
    const filters = filtersHash({
      kind,
      period,
      q: query.q ?? null,
      // The point may move a little between pages: only that it is Near me counts.
      place: place?.near
        ? 'near'
        : [
            query.country,
            query.area,
            query.areaLat,
            query.areaLng,
            query.bbox,
            query.border,
          ]
            .map((part) => part ?? '')
            .join('|') || null,
    });
    const cursor: ExploreCursor = query.cursor
      ? decodeExploreCursor(query.cursor, filters)
      : { asOf: new Date().toISOString(), filters };
    const asOf = new Date(cursor.asOf);
    const tripAt: KindPosition | undefined =
      kind === 'spots' ? undefined : (cursor.trip ?? 'start');
    const spotAt: KindPosition | undefined =
      kind === 'trips' ? undefined : (cursor.spot ?? 'start');

    const [trips, spots] = await Promise.all([
      this.settle('trips', tripAt, () =>
        this.rankTrips(userId, {
          asOf,
          period,
          place,
          q: query.q,
          after: positionOf(tripAt),
          limit,
        }),
      ),
      this.settle('spots', spotAt, () =>
        this.places.exploreSpots(userId, {
          asOf,
          place,
          q: query.q,
          after: positionOf(spotAt),
          limit,
        }),
      ),
    ]);
    // Only when every kind still to come failed is the answer an error.
    const live = [
      [tripAt, trips],
      [spotAt, spots],
    ].filter(([at]) => at !== undefined && at !== 'done');
    if (live.length > 0 && live.every(([, rows]) => rows === null)) {
      throw new AppException(
        ErrorCode.SERVICE_UNAVAILABLE,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const minPerKind = query.q
      ? 0
      : Math.min(
          this.config.get('APP_EXPLORE_MIN_PER_KIND', { infer: true }),
          Math.floor(limit / 2),
        );
    const mixed = mixPage({
      trips,
      spots: spots as Ranked[] | null,
      limit,
      minPerKind,
    });

    const next: ExploreCursor = {
      asOf: cursor.asOf,
      filters,
      trip: tripAt && nextPosition(tripAt, trips, mixed.usedTrips),
      spot: spotAt && nextPosition(spotAt, spots, mixed.usedSpots),
    };
    const more = [next.trip, next.spot].some(
      (at) => at !== undefined && at !== 'done',
    );
    return {
      items: await this.items(userId, mixed.page, lang),
      nextCursor: more ? encodeExploreCursor(next) : null,
      attribution: OSM_ATTRIBUTION,
    };
  }

  /**
   * Near me (lat/lng) or a picked place, never both. A picked place is its country, with its region or city named
   * by the server from the picked result's location (so the spelling is the one saved on every place), and a
   * small place's box inside the country; a box alone is an older app's picked place.
   */
  private async placeOf(query: ExploreQueryDto): Promise<ExplorePlace | null> {
    const near = query.lat !== undefined && query.lng !== undefined;
    if (near && (query.bbox || query.country || query.border)) {
      throw AppException.validation({
        [query.bbox ? 'bbox' : query.country ? 'country' : 'border']: [
          'notWithLocation',
        ],
      });
    }
    if (query.area && !query.country) {
      throw AppException.validation({ country: ['requiredWithArea'] });
    }
    if (near) {
      return {
        near: {
          lat: query.lat!,
          lng: query.lng!,
          meters:
            this.config.get('APP_EXPLORE_NEARBY_RADIUS_KM', { infer: true }) *
            1000,
        },
      };
    }
    const borderId = query.border && (await this.borderOf(query.border));
    if (borderId) return { borderId };
    const bbox = query.bbox ? parseBbox(query.bbox) : undefined;
    if (!query.country) return bbox ? { bbox } : null;
    // No border of its own (Photon knows many towns only as a point, older recents keep none): the imported
    // border around the pick, so plain OSM places, which have no saved country or city, count too (Shahin,
    // 2026-12-06). Countries we don't import have none: their saved names decide below.
    const area: PlaceAreaFilter = { countryCode: query.country };
    if (query.area) {
      const named = await this.areaName(
        query.area,
        query.areaLat!,
        query.areaLng!,
      );
      // Unnamed (Photon down or no answer): the picked place's box inside its country, else the whole country.
      if (!named) return bbox ? { area, bbox } : { area };
      const around = await this.cachedBorder(
        `${query.area}:${named}:${query.areaLat!.toFixed(4)},${query.areaLng!.toFixed(4)}`,
        () =>
          this.namedBorderAt(
            query.area!,
            named,
            query.areaLat!,
            query.areaLng!,
          ),
      );
      if (around) return { borderId: around };
      area[query.area] = named;
      return { area };
    }
    const around = bbox
      ? await this.cachedBorder(
          `box:${[bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat].map((v) => v.toFixed(4)).join(',')}`,
          () => this.borderAround(bbox),
        )
      : await this.cachedBorder(`country:${query.country}`, () =>
          this.countryBorder(query.country!),
        );
    if (around) return { borderId: around };
    return bbox ? { area, bbox } : { area };
  }

  /**
   * A border looked up for a pick without its own, cached for a day like the area name: every page of a list,
   * and everyone picking the same place, asks again. Only a found border is cached (a re-import keeps its id);
   * none found is asked again, so a country gets its border as soon as an import saved it.
   */
  private async cachedBorder(
    key: string,
    find: () => Promise<string | null>,
  ): Promise<string | null> {
    const cacheKey = `explore:border:${key}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) return cached;
    } catch {
      // A cache miss: look it up.
    }
    const id = await find();
    if (!id) return null;
    try {
      await this.redis.set(cacheKey, id, 'EX', AREA_CACHE_SECONDS);
    } catch {
      // Not cached: the next page looks again.
    }
    return id;
  }

  /** Our border of the country with this ISO code, or null when we don't import it. */
  private async countryBorder(countryCode: string): Promise<string | null> {
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM area_borders
      WHERE "countryCode" = ${countryCode} AND "adminLevel" = 2
      LIMIT 1`;
    return row?.id ?? null;
  }

  /**
   * The imported border at the picked point named like the region or city Photon names there: a region takes
   * the largest such border, a city the smallest (Budapest is a county and a city with the same outline).
   */
  private async namedBorderAt(
    area: ExploreArea,
    name: string,
    lat: number,
    lng: number,
  ): Promise<string | null> {
    const order = Prisma.raw(area === 'region' ? 'ASC' : 'DESC');
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM area_borders b
      WHERE lower(b.name) = lower(${name}) AND b."adminLevel" > 2
        AND EXISTS (SELECT 1 FROM area_border_parts bp WHERE bp."borderId" = b.id
          AND ST_Covers(bp.geom, ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)))
      ORDER BY b."adminLevel" ${order}
      LIMIT 1`;
    return row?.id ?? null;
  }

  /** The smallest imported border around a small pick (a village, a district): the one at its box's middle. */
  private async borderAround(bbox: Bbox): Promise<string | null> {
    const lng = (bbox.minLng + bbox.maxLng) / 2;
    const lat = (bbox.minLat + bbox.maxLat) / 2;
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM area_borders b
      WHERE b."adminLevel" > 2
        AND EXISTS (SELECT 1 FROM area_border_parts bp WHERE bp."borderId" = b.id
          AND ST_Covers(bp.geom, ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)))
      ORDER BY b."adminLevel" DESC
      LIMIT 1`;
    return row?.id ?? null;
  }

  /** The imported border `<osmType>/<osmId>` names, or null when we don't have it (countries we don't import). */
  private async borderOf(border: string): Promise<string | null> {
    const [osmType, osmId] = border.split('/');
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM area_borders
      WHERE "osmType" = ${osmType}::"OsmType" AND "osmId" = ${BigInt(osmId)}`;
    return row?.id ?? null;
  }

  /**
   * The region or city at a picked result's location, as saved on places (PlaceAreasService), cached for a day:
   * every page of a list asks again. Null when Photon fails or names none.
   */
  private async areaName(
    area: ExploreArea,
    lat: number,
    lng: number,
  ): Promise<string | null> {
    const key = `explore:area:${area}:${lat.toFixed(4)},${lng.toFixed(4)}`;
    try {
      const cached = await this.redis.get(key);
      if (cached !== null) return cached || null;
    } catch {
      // A cache miss: ask Photon.
    }
    let named: string | null;
    try {
      named = (await this.photon.areaAt({ lat, lng }))[area];
    } catch (error) {
      this.logger.warn(`Explore area lookup failed: ${(error as Error).name}`);
      return null;
    }
    try {
      await this.redis.set(key, named ?? '', 'EX', AREA_CACHE_SECONDS);
    } catch {
      // Not cached: the next page asks again.
    }
    return named;
  }

  /** Runs one kind's query; a failure is logged and gives null (the kind keeps its place). */
  private async settle<T>(
    name: string,
    at: KindPosition | undefined,
    run: () => Promise<T[]>,
  ): Promise<T[] | null> {
    if (at === undefined) return null;
    if (at === 'done') return [];
    try {
      return await run();
    } catch (error) {
      this.logger.error(
        `Explore ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Trips ranked for one page plus one. `sort` (higher first, then the higher
   * id): name match, then for Upcoming the soonest start, then frozen likes,
   * then the share of stops inside the place (up to half a like), then the
   * newest.
   */
  private rankTrips(
    userId: string,
    filter: {
      asOf: Date;
      period: ExplorePeriod;
      place: ExplorePlace | null;
      q?: string;
      after: { sort: number; id: string } | null;
      limit: number;
    },
  ): Promise<TripRow[]> {
    const { asOf, period, place, after, limit } = filter;
    const today = Prisma.sql`${asOf.toISOString().slice(0, 10)}::date`;
    const end = Prisma.sql`COALESCE(t."endDate", t."startDate")`;
    const finished = Prisma.sql`${end} + 1 < ${today}`;
    const upcoming = Prisma.sql`t."startDate" - 1 > ${today}`;
    const days = PERIOD_DAYS[period];
    const when =
      period === 'upcoming'
        ? upcoming
        : days !== undefined
          ? Prisma.sql`${finished} AND ${end} >= ${today} - ${days}::int`
          : Prisma.sql`(${finished} OR ${upcoming})`;

    const inPlace = (m: string) => {
      const marker = Prisma.raw(m);
      if (place?.near) {
        return Prisma.sql`ST_DWithin(${marker}.location,
          ST_SetSRID(ST_MakePoint(${place.near.lng}, ${place.near.lat}), 4326)::geography,
          ${place.near.meters})`;
      }
      if (place?.borderId) {
        return inBorder(Prisma.sql`${marker}.location`, place.borderId);
      }
      const area = place?.area
        ? Prisma.sql`EXISTS (SELECT 1 FROM places ap WHERE ap.id = ${marker}."placeId" AND ${inArea('ap', place.area)})`
        : Prisma.sql`true`;
      const box = place?.bbox
        ? inLngLatBox(Prisma.sql`${marker}.location`, place.bbox)
        : Prisma.sql`true`;
      return Prisma.sql`(${area} AND ${box})`;
    };
    const share = place
      ? Prisma.sql`(SELECT count(*) FILTER (WHERE ${inPlace('sm')})::float8 / count(*)
          FROM markers sm WHERE sm."tripId" = t.id AND sm."hiddenAt" IS NULL)`
      : Prisma.sql`0::float8`;

    const likes = Prisma.sql`greatest(t."likeCount" - COALESCE(rl.n, 0), 0)::float8`;
    // The same score as the spots', so both kinds mix by it (search-ranking.ts). Upcoming lists trips only, soonest
    // first within a name match, so likes stay out of it there.
    const w = SEARCH_WEIGHTS;
    const q = filter.q?.toLowerCase();
    const like = q?.replace(/[\\%_]/g, '\\$&');
    const tier = q
      ? Prisma.sql`(CASE WHEN lower(t.title) = ${q} THEN ${w.nameStart + w.exact}::float8
          WHEN lower(t.title) LIKE ${like + '%'} THEN ${w.nameStart}::float8 ELSE ${w.wordStart}::float8 END
          ${period === 'upcoming' ? Prisma.empty : Prisma.sql`+ ${w.hot}::float8 * ln(1 + ${likes})`})`
      : Prisma.sql`0`;
    // ILIKE so trips_title_trgm_idx can serve it.
    const named = q
      ? Prisma.sql`t.title ILIKE ${'%' + like + '%'}`
      : Prisma.sql`true`;
    const sort =
      period === 'upcoming'
        ? Prisma.sql`r.tier * ${UPCOMING_TIER_STEP}::float8
            - (r."startDate" - ${today}) * ${UPCOMING_DAY_STEP}::float8
            + r.value + r.share / 2 + extract(epoch FROM r."createdAt") / 1e12`
        : Prisma.sql`r.tier * ${TRIP_TIER_STEP}::float8
            + r.value + r.share / 2 + extract(epoch FROM r."createdAt") / 1e12`;

    return this.prisma.$queryRaw<TripRow[]>`
      WITH recent AS (
        SELECT l."targetId" AS id, count(*)::int AS n FROM likes l
        WHERE l."targetType" = 'trip' AND l."createdAt" > ${asOf}
        GROUP BY l."targetId")
      SELECT id, sort, tier, value FROM (
        SELECT r.id, r.tier, r.value, ${sort} AS sort FROM (
          SELECT t.id, t."startDate", t."createdAt",
                 ${tier} AS tier,
                 ${likes} AS value,
                 ${share} AS share
          FROM trips t LEFT JOIN recent rl ON rl.id = t.id
          WHERE t.visibility = 'public' AND t."hiddenAt" IS NULL
            AND t."startDate" IS NOT NULL
            AND t."createdAt" <= ${asOf}
            AND ${when}
            AND ${named}
            -- Suspended (or deleting) owners' trips leave discovery.
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = t."ownerId" AND u.status = 'active')
            AND EXISTS (SELECT 1 FROM markers m WHERE m."tripId" = t.id AND m."hiddenAt" IS NULL
                          AND ${inPlace('m')})
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
              WHERE (b."blockerId" = ${userId}::uuid AND b."blockedId" = t."ownerId")
                 OR (b."blockedId" = ${userId}::uuid AND b."blockerId" = t."ownerId"))
        ) r
      ) ranked
      WHERE ${
        after
          ? Prisma.sql`(ranked.sort < ${after.sort}::float8 OR (ranked.sort = ${after.sort}::float8 AND ranked.id < ${after.id}::uuid))`
          : Prisma.sql`true`
      }
      ORDER BY ranked.sort DESC, ranked.id DESC
      LIMIT ${limit + 1}`;
  }

  /** The page's rows as items, in page order. */
  private async items(
    userId: string,
    page: { kind: 'trip' | 'spot'; item: Ranked }[],
    lang: string,
  ): Promise<ExploreItemDto[]> {
    const tripIds = page.filter((e) => e.kind === 'trip').map((e) => e.item.id);
    const spotRows = page
      .filter((e) => e.kind === 'spot')
      .map((e) => e.item as ExploreSpotRow);
    const [tripRows, spotDtos] = await Promise.all([
      tripIds.length
        ? this.prisma.trip.findMany({
            where: { id: { in: tripIds } },
            include: tripSummaryInclude(userId),
          })
        : [],
      spotRows.length
        ? this.places.exploreSpotItems(userId, spotRows, lang)
        : [],
    ]);
    const tripDtos = await toTripSummaries(
      this.prisma,
      this.storage,
      this.covers,
      userId,
      tripRows,
    );
    const trips = new Map(tripDtos.map((dto) => [dto.id, dto]));
    const spots = new Map(spotDtos.map((dto) => [dto.id, dto]));
    return page.flatMap(({ kind, item }): ExploreItemDto[] => {
      if (kind === 'trip') {
        const trip = trips.get(item.id);
        return trip ? [{ type: 'trip', trip, spot: null }] : [];
      }
      const spot = spots.get(item.id);
      return spot ? [{ type: 'spot', trip: null, spot }] : [];
    });
  }
}

function positionOf(
  at: KindPosition | undefined,
): { sort: number; id: string } | null {
  return at && typeof at === 'object' ? at : null;
}
