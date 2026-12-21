import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import {
  DEFAULT_PAGE_SIZE,
  decodeCursor,
  toPage,
} from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import {
  Prisma,
  type ReportReason,
  type SpotOutReason,
} from '../../generated/prisma/client';
import { MARKER_INCLUDE, toMarkerDto } from '../markers/markers.dto';
import { BlocksService } from '../moderation/blocks.service';
import { thumbUrl } from '../photos/photo-keys';
import { USER_SUMMARY_SELECT, toUserSummary } from '../users/user-summary';
import { normalizeUsername } from '../users/username';
import type { TripSummaryPageDto } from '../trips/trips.dto';
import { toTripSummaries, tripSummaryInclude } from '../trips/trip.mapper';
import { normalizePlaceName } from './normalize-name';
import { BEST_PHOTO_FIRST, PlaceCoversService } from './place-covers.service';
import { PlaceMatchingService } from './place-matching.service';
import { OSM_ATTRIBUTION, type PlaceDetailDto } from './places.dto';
import { type BboxQueryDto } from './places.dto';
import { parseBbox } from './bbox';
import {
  inBbox,
  mySpotOf,
  PLACE_COLUMNS,
  placeTripsWhere,
  type PlaceRow,
  PlacesService,
  toPlaceItem,
} from './places.service';
import {
  editableFields,
  type EditableField,
  isListed,
  voteWeight,
} from './spot-rules';
import {
  canTurnIntoSpot,
  CUSTOM_SPOT,
  LISTED,
  makersTripTitles,
  ownersTrips,
  notBlockedMaker,
  OTHERS_CONTRIBUTED,
  OTHERS_FLAMES,
} from './spot-sql';
import {
  type PublishResult,
  type ShareLimits,
  SpotStateService,
} from './spot-state.service';
import { EntitlementService } from '../billing/entitlement.service';
import { LimitsService } from '../billing/limits.service';
import type {
  CreateSpotDto,
  MySpotPinsDto,
  ProfileSpotDto,
  ProfileSpotPageDto,
  SimilarSpotDto,
  SimilarSpotsBodyDto,
  SimilarSpotsDto,
  StopSpotDto,
  UpdateSpotDto,
} from './spots.dto';
import { releaseUserPlaces } from './user-places';
import { TripAccessService } from '../trips/trip-access.service';
import { BrandPolicy } from './brands';

const SIMILAR_PHOTOS = 3;

/**
 * A custom spot's own endpoints (02-domain-rules.md, "Custom spots on the
 * map"): the similar-spot check, Public on and off, Edit spot, the
 * trips that have it and the Profile's Spots. Moves on the map go through
 * SpotStateService.
 */
@Injectable()
export class SpotsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly spots: SpotStateService,
    private readonly places: PlacesService,
    private readonly matching: PlaceMatchingService,
    private readonly covers: PlaceCoversService,
    private readonly storage: StorageService,
    private readonly brands: BrandPolicy,
    private readonly events: EventEmitter2,
    private readonly entitlements: EntitlementService,
    private readonly limits: LimitsService,
    private readonly access: TripAccessService,
  ) {}

  /**
   * A spot made on Spotlight (POST /spots, Two worlds 2026-12-13): public at once, outside any trip. The similar-spot
   * check unless confirmed, then the share limits; a refusal saves nothing. Never a brand: brand places come only from
   * OpenStreetMap.
   */
  async create(
    userId: string,
    input: CreateSpotDto,
    lang: string,
  ): Promise<PlaceDetailDto> {
    const maxDescription = this.config.get('APP_SPOT_DESCRIPTION_MAX_CHARS', {
      infer: true,
    });
    if (input.description && input.description.length > maxDescription) {
      throw AppException.validation({ description: ['tooLong'] });
    }
    const point = { lat: input.location.lat, lng: input.location.lng };
    if (!input.confirmed) {
      const similar = await this.spots.similarIds(this.prisma, userId, {
        name: input.name,
        ...point,
      });
      if (similar.length > 0) {
        throw await this.similarFound(userId, similar, lang);
      }
    }
    const limits = await this.shareLimits(userId);
    const result = await this.prisma.$transaction(async (tx) => {
      const normalizedName = normalizePlaceName(input.name);
      const place = await tx.place.create({
        data: {
          name: input.name,
          normalizedName,
          searchText: normalizedName,
          category: input.category,
          ...point,
          source: 'user',
          createdById: userId,
          description: input.description || null,
        },
        select: { id: true },
      });
      const published = await this.spots.publish(tx, userId, place.id, {
        confirmed: true,
        limits,
      });
      // Over a limit nothing is saved: the transaction rolls back.
      if (published.kind !== 'published') {
        throw await this.refusal(userId, place.id, published, lang);
      }
      return { placeId: place.id, change: published.change };
    });
    await this.spots.announce(userId, [result.change]);
    return this.places.get(userId, result.placeId, lang);
  }

  /**
   * Put on Spotlight on a stop at a quick tap or an address (POST /markers/{id}/spot, Shahin 2026-12-17): only whoever
   * added it, while they can still edit the trip. A new spot of theirs at the stop's point, the stop moved onto it (only
   * this stop: the address stays for everyone else's stops), then the same checks as POST /spots. A refusal saves
   * nothing. The old place goes if no stop is left on it (releaseUserPlaces). Works in private and public trips.
   */
  async fromStop(
    userId: string,
    markerId: string,
    input: StopSpotDto,
    lang: string,
  ): Promise<PlaceDetailDto> {
    await this.access.assertForMarker(userId, markerId, 'edit_content');
    const maxDescription = this.config.get('APP_SPOT_DESCRIPTION_MAX_CHARS', {
      infer: true,
    });
    if (input.description && input.description.length > maxDescription) {
      throw AppException.validation({ description: ['tooLong'] });
    }
    const stop = await this.turnableStop(this.prisma, userId, markerId);
    if (!input.confirmed) {
      const similar = await this.spots.similarIds(this.prisma, userId, {
        name: input.name,
        lat: stop.lat,
        lng: stop.lng,
      });
      if (similar.length > 0) {
        throw await this.similarFound(userId, similar, lang);
      }
    }
    const limits = await this.shareLimits(userId);
    const result = await this.prisma.$transaction(async (tx) => {
      // Serializes with an edit or delete of the stop; checks again what it is now.
      await tx.$queryRaw`SELECT id FROM markers WHERE id = ${markerId}::uuid FOR UPDATE`;
      const locked = await this.turnableStop(tx, userId, markerId);
      const normalizedName = normalizePlaceName(input.name);
      const place = await tx.place.create({
        data: {
          name: input.name,
          normalizedName,
          searchText: normalizedName,
          category: input.category,
          lat: locked.lat,
          lng: locked.lng,
          source: 'user',
          createdById: userId,
          description: input.description || null,
        },
        select: { id: true },
      });
      await tx.marker.update({
        where: { id: markerId },
        data: { placeId: place.id, name: input.name },
      });
      const published = await this.spots.publish(tx, userId, place.id, {
        confirmed: true,
        limits,
      });
      // Over a limit nothing is saved: the transaction rolls back and the stop keeps its place.
      if (published.kind !== 'published') {
        throw await this.refusal(userId, place.id, published, lang, {
          markerId,
        });
      }
      return {
        placeId: place.id,
        oldPlaceId: locked.placeId,
        change: published.change,
      };
    });
    await releaseUserPlaces(this.prisma, [result.oldPlaceId]);
    await this.spots.announce(userId, [result.change]);
    await this.announceStops(userId, [markerId]);
    return this.places.get(userId, result.placeId, lang);
  }

  /** My stop whose place Put on Spotlight can turn into a spot (canTurnIntoSpot), else why not. */
  private async turnableStop(
    db: Pick<Prisma.TransactionClient, 'marker'>,
    userId: string,
    markerId: string,
  ): Promise<{ placeId: string; lat: number; lng: number }> {
    const stop = await db.marker.findUnique({
      where: { id: markerId },
      select: {
        createdById: true,
        hiddenAt: true,
        placeId: true,
        lat: true,
        lng: true,
        place: {
          select: {
            source: true,
            osmType: true,
            createdById: true,
            communityAt: true,
            spotDeletedAt: true,
          },
        },
      },
    });
    if (!stop) throw AppException.notFound();
    if (stop.createdById !== userId || stop.hiddenAt !== null) {
      throw AppException.forbidden();
    }
    if (!canTurnIntoSpot(stop.place)) {
      throw new AppException(ErrorCode.SPOT_NOT_EDITABLE, HttpStatus.CONFLICT);
    }
    return { placeId: stop.placeId, lat: stop.lat, lng: stop.lng };
  }

  /**
   * One answer to "Is this spot real?" (POST /places/{id}/vote): someone who sees the spot, their account old enough
   * (403 VOTE_ACCOUNT_TOO_NEW), not its maker, once, while it isn't approved (else 409 SPOT_VOTE_CLOSED). Weighed as
   * given: the higher of Pro APP_VOTE_WEIGHT_PRO and trusted APP_VOTE_WEIGHT_TRUSTED (the star), everyone else 1.
   */
  async vote(
    userId: string,
    placeId: string,
    real: boolean,
    lang: string,
  ): Promise<PlaceDetailDto> {
    await this.matching.assertVisible(this.prisma, userId, placeId);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { createdAt: true, trustedAt: true },
    });
    if (!this.places.oldEnoughToVote(user.createdAt)) {
      throw new AppException(
        ErrorCode.VOTE_ACCOUNT_TOO_NEW,
        HttpStatus.FORBIDDEN,
      );
    }
    const weight = voteWeight(
      {
        trusted: user.trustedAt != null,
        pro: await this.entitlements.isPro(userId),
      },
      {
        trusted: this.config.get('APP_VOTE_WEIGHT_TRUSTED', { infer: true }),
        pro: this.config.get('APP_VOTE_WEIGHT_PRO', { infer: true }),
      },
    );
    const result = await this.prisma.$transaction((tx) =>
      this.spots.vote(tx, userId, placeId, real, weight),
    );
    if (result.kind === 'closed') {
      throw new AppException(ErrorCode.SPOT_VOTE_CLOSED, HttpStatus.CONFLICT);
    }
    if (result.change) await this.spots.announce(userId, [result.change]);
    return this.places.get(userId, placeId, lang);
  }

  /** The similar-spot check before a new spot or a rename (POST /places/similar). */
  async similar(
    userId: string,
    body: SimilarSpotsBodyDto,
    lang: string,
  ): Promise<SimilarSpotsDto> {
    const ids = await this.spots.similarIds(this.prisma, userId, {
      name: body.name,
      lat: body.location.lat,
      lng: body.location.lng,
      excludePlaceId: body.excludePlaceId,
    });
    return {
      matches: await this.describeSimilar(userId, ids, lang),
      attribution: OSM_ATTRIBUTION,
    };
  }

  /** 409 SIMILAR_SPOTS_FOUND with the matches, for the sheet. */
  async similarFound(
    userId: string,
    ids: string[],
    lang: string,
  ): Promise<AppException> {
    return new AppException(
      ErrorCode.SIMILAR_SPOTS_FOUND,
      HttpStatus.CONFLICT,
      {
        matches: await this.describeSimilar(userId, ids, lang),
      },
    );
  }

  /** Each match in full: name, kind, photos, description, flames and trips. */
  async describeSimilar(
    userId: string,
    ids: string[],
    lang: string,
  ): Promise<SimilarSpotDto[]> {
    if (ids.length === 0) return [];
    const [rows, photos, trips] = await Promise.all([
      this.prisma.$queryRaw<
        (PlaceRow & {
          description: string | null;
          isMine: boolean;
          isSpot: boolean;
          makerId: string | null;
        })[]
      >`
        SELECT ${PLACE_COLUMNS}, p.description,
               (${CUSTOM_SPOT} AND p."createdById" IS NOT DISTINCT FROM ${userId}::uuid) AS "isMine",
               ${CUSTOM_SPOT} AS "isSpot",
               CASE WHEN p.source = 'user' AND ${LISTED} THEN p."createdById" END AS "makerId"
        FROM places p
        WHERE p.id = ANY(${ids}::uuid[])`,
      this.prisma.$queryRaw<{ placeId: string; id: string }[]>`
        SELECT "placeId", id FROM (
          SELECT q."placeId", q.id,
                 row_number() OVER (PARTITION BY q."placeId" ORDER BY ${BEST_PHOTO_FIRST}) AS n
          FROM (${this.covers.representativePhotos(userId, ids)}) q
        ) ranked
        WHERE n <= ${SIMILAR_PHOTOS}
        ORDER BY "placeId", n`,
      this.prisma.$queryRaw<{ placeId: string; trips: number }[]>`
        SELECT m."placeId", count(DISTINCT m."tripId")::int AS trips
        FROM markers m JOIN trips t ON t.id = m."tripId"
        WHERE m."placeId" = ANY(${ids}::uuid[]) AND m."hiddenAt" IS NULL
          AND (t."ownerId" = ${userId}::uuid
            OR EXISTS (SELECT 1 FROM trip_members tm WHERE tm."tripId" = t.id AND tm."userId" = ${userId}::uuid)
            OR (t.visibility = 'public' AND t."hiddenAt" IS NULL
              AND EXISTS (SELECT 1 FROM users o WHERE o.id = t."ownerId" AND o.status = 'active')
              AND NOT EXISTS (
                SELECT 1 FROM blocks b
                WHERE (b."blockerId" = ${userId}::uuid AND b."blockedId" = t."ownerId")
                   OR (b."blockedId" = ${userId}::uuid AND b."blockerId" = t."ownerId"))))
        GROUP BY m."placeId"`,
    ]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = ids.flatMap((id) => byId.get(id) ?? []);
    // "Spot by": the maker of a spot on the map, while their account is active
    // (makers with a block either way never reach the check).
    const makerIds = [...new Set(ordered.flatMap((row) => row.makerId ?? []))];
    const makers = new Map(
      (makerIds.length === 0
        ? []
        : await this.prisma.user.findMany({
            where: { id: { in: makerIds }, status: 'active' },
            select: USER_SUMMARY_SELECT,
          })
      ).map((user) => [user.id, toUserSummary(user, this.storage)]),
    );
    const items = await this.places.personalize(
      userId,
      ordered.map((row) => toPlaceItem(row, lang, this.brands)),
    );
    const tripCount = new Map(trips.map((row) => [row.placeId, row.trips]));
    return items.map((item, index) => ({
      ...item,
      description: ordered[index].description,
      isMine: ordered[index].isMine,
      isSpot: ordered[index].isSpot,
      addedBy: makers.get(ordered[index].makerId ?? '') ?? null,
      photoThumbUrls: photos
        .filter((photo) => photo.placeId === item.id)
        .flatMap((photo) => thumbUrl(this.storage, photo.id) ?? []),
      tripCount: tripCount.get(item.id) ?? 0,
    }));
  }

  /** The share limits for this person (Pro or trusted skip the wait, Pro has its own hidden cap). */
  private async shareLimits(userId: string): Promise<ShareLimits> {
    const [skipsWait, cap] = await Promise.all([
      this.limits.skipsSpotWait(userId),
      this.limits.spotMapCap(userId),
    ]);
    return { skipsWait, cap };
  }

  /**
   * Public on (POST /places/{id}/publish): the similar-spot check unless
   * confirmed, then the share limits. Only a private spot; after its days it
   * comes back hot at its bar, else public (on the map, ranked by flames).
   */
  async publish(
    userId: string,
    placeId: string,
    confirmed: boolean,
    lang: string,
  ): Promise<PlaceDetailDto> {
    const limits = await this.shareLimits(userId);
    const result = await this.prisma.$transaction((tx) =>
      this.spots.publish(tx, userId, placeId, { confirmed, limits }),
    );
    await this.settle(userId, placeId, result, lang);
    return this.places.get(userId, placeId, lang);
  }

  /**
   * Edit spot (PATCH /places/{id}): only its maker, only what its state allows
   * (editableFields), a rename checked for similar spots. A new name or kind
   * on Spotlight asks "Is this spot real?" again (Two worlds, 2026-12-13). All
   * or nothing: any refusal leaves the spot as it was.
   */
  async update(
    userId: string,
    placeId: string,
    input: UpdateSpotDto,
    lang: string,
  ): Promise<PlaceDetailDto> {
    const maxDescription = this.config.get('APP_SPOT_DESCRIPTION_MAX_CHARS', {
      infer: true,
    });
    if (input.description && input.description.length > maxDescription) {
      throw AppException.validation({ description: ['tooLong'] });
    }
    const { renamedStops, details } = await this.prisma.$transaction(
      async (tx) => {
        const [place] = await tx.$queryRaw<
          {
            id: string;
            name: string;
            category: string;
            description: string | null;
            lat: number;
            lng: number;
            createdById: string | null;
            source: string;
            mapState: string;
          }[]
        >`
          SELECT id, name, category, description, lat, lng, "createdById", source, "mapState"
          FROM places p WHERE id = ${placeId}::uuid AND ${CUSTOM_SPOT} FOR UPDATE`;
        if (!place || place.source !== 'user' || place.createdById !== userId) {
          throw AppException.notFound();
        }
        const allowed = editableFields(
          place.mapState as Parameters<typeof editableFields>[0],
        );
        const description =
          input.description === undefined
            ? undefined
            : input.description || null;
        const wants: [EditableField, boolean][] = [
          ['name', input.name !== undefined && input.name !== place.name],
          [
            'category',
            input.category !== undefined && input.category !== place.category,
          ],
          [
            'description',
            description !== undefined && description !== place.description,
          ],
        ];
        for (const [field, changed] of wants) {
          if (changed && !allowed.includes(field)) {
            throw new AppException(
              ErrorCode.SPOT_NOT_EDITABLE,
              HttpStatus.CONFLICT,
              { field },
            );
          }
        }
        const renamed = wants[0][1];
        if (renamed && !input.confirmed) {
          const similar = await this.spots.similarIds(tx, userId, {
            name: input.name!,
            lat: place.lat,
            lng: place.lng,
            excludePlaceId: place.id,
          });
          if (similar.length > 0) {
            return { renamedStops: [], details: { similar } };
          }
        }
        const data: Prisma.PlaceUpdateInput = {};
        if (renamed) {
          const normalizedName = normalizePlaceName(input.name!);
          Object.assign(data, {
            name: input.name,
            normalizedName,
            searchText: normalizedName,
          });
        }
        if (wants[1][1]) data.category = input.category;
        if (wants[2][1]) data.description = description;
        if (Object.keys(data).length > 0) {
          await tx.place.update({ where: { id: place.id }, data });
        }
        // My own stops that kept the old name follow the rename; others' stops keep theirs.
        const stops = renamed
          ? await tx.marker.findMany({
              where: {
                placeId: place.id,
                createdById: userId,
                name: place.name,
              },
              select: { id: true },
            })
          : [];
        if (stops.length > 0) {
          await tx.marker.updateMany({
            where: { id: { in: stops.map((stop) => stop.id) } },
            data: { name: input.name },
          });
        }

        // A new name or kind on Spotlight asks "Is this spot real?" again; it stays where it is meanwhile (Two worlds).
        if ((renamed || wants[1][1]) && isListed(place.mapState)) {
          await this.spots.askAgain(tx, place.id);
        }
        return {
          renamedStops: stops.map((stop) => stop.id),
          details: null,
        };
      },
    );
    if (details) throw await this.similarFound(userId, details.similar, lang);
    await this.spots.dropMapCache();
    await this.announceStops(userId, renamedStops);
    // My Spots list on every device of mine shows the edit (Shahin, 2026-11-30).
    this.events.emit(
      DomainEvents.SPOT_EDITED,
      domainEvent(DomainEvents.SPOT_EDITED, userId, { placeId }),
    );
    return this.places.get(userId, placeId, lang);
  }

  /**
   * Trips that have this spot, most liked first (GET /places/{id}/trips), for
   * whoever can see the spot: my own and joined trips (private too) and others'
   * public trips, not trips of people with a block either way, and never the
   * trip on screen (`tripId`, "In N other trips").
   */
  async trips(
    userId: string,
    placeId: string,
    cursor: string | undefined,
    limit = DEFAULT_PAGE_SIZE,
    tripId?: string,
  ): Promise<TripSummaryPageDto> {
    await this.matching.assertVisible(this.prisma, userId, placeId);
    const position = cursor ? decodeCursor(cursor) : undefined;
    const rows = await this.prisma.trip.findMany({
      where: {
        ...placeTripsWhere(userId, placeId, tripId),
        ...(position && {
          OR: [
            { likeCount: { lt: position.rank ?? 0 } },
            {
              likeCount: position.rank ?? 0,
              createdAt: { lt: new Date(position.at) },
            },
            {
              likeCount: position.rank ?? 0,
              createdAt: new Date(position.at),
              id: { lt: position.id },
            },
          ],
        }),
      },
      orderBy: [{ likeCount: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: tripSummaryInclude(userId),
    });
    const dtos = await toTripSummaries(
      this.prisma,
      this.storage,
      this.covers,
      userId,
      rows,
    );
    const byId = new Map(dtos.map((dto) => [dto.id, dto]));
    return toPage(
      rows,
      limit,
      (row) => ({
        at: row.createdAt.toISOString(),
        id: row.id,
        rank: row.likeCount,
      }),
      (row) => byId.get(row.id)!,
    );
  }

  /**
   * My spots in the map view for the My spots switch (Shahin, 2026-12-04): every spot of mine in any state, private
   * ones too, the most flamed first, at most APP_MAP_MAX_PINS; the app draws them past the pin cap. Only ever to me,
   * so never cached (in-view's cache is shared by everyone). The view is used for the query only.
   */
  async pinsInView(
    userId: string,
    query: BboxQueryDto,
    lang: string,
  ): Promise<MySpotPinsDto> {
    const bbox = parseBbox(query.bbox);
    const rows = await this.prisma.$queryRaw<(PlaceRow & { flames: number })[]>`
      SELECT ${PLACE_COLUMNS}, ${OTHERS_FLAMES} AS flames
      FROM places p
      WHERE ${CUSTOM_SPOT} AND p."createdById" = ${userId}::uuid AND ${inBbox(bbox)}
      ORDER BY flames DESC, p."createdAt" DESC, p.id
      LIMIT ${this.config.get('APP_MAP_MAX_PINS', { infer: true })}`;
    return {
      places: await this.places.personalize(
        userId,
        rows.map((row) => ({
          ...toPlaceItem(row, lang, this.brands),
          hotCount: row.flames,
        })),
      ),
    };
  }

  /**
   * A person's spots on the map (GET /users/{username}/spots), most flames
   * first; my own (GET /me/spots) are all of mine, private ones too, with their state word.
   */
  async listOf(
    viewerId: string,
    makerId: string,
    cursor: string | undefined,
    limit: number,
    lang: string,
  ): Promise<ProfileSpotPageDto> {
    const mine = viewerId === makerId;
    const position = cursor ? decodeCursor(cursor) : undefined;
    // One list (Two worlds, 2026-12-13): hot, approved, new, out of Spotlight, then hidden (for its appeal); newest
    // first in each. Trip spots (private) never show: they live in their trips.
    // My own spots count every flame from others; others' (all on Spotlight) the flames shown on them.
    const flames = mine ? OTHERS_FLAMES : Prisma.sql`p."flameCount"`;
    const rank = Prisma.sql`(CASE p."mapState" WHEN 'hot' THEN 5 WHEN 'public' THEN 4 WHEN 'spark' THEN 3 WHEN 'out' THEN 2 WHEN 'hidden' THEN 1 ELSE 0 END)::bigint`;
    const after = position
      ? Prisma.sql`AND (${rank} < ${position.rank ?? 0}::bigint
          OR (${rank} = ${position.rank ?? 0}::bigint AND p."createdAt" < ${new Date(position.at)})
          OR (${rank} = ${position.rank ?? 0}::bigint AND p."createdAt" = ${new Date(position.at)} AND p.id < ${position.id}::uuid))`
      : Prisma.empty;
    const which = mine
      ? Prisma.sql`p."mapState" <> 'private'`
      : Prisma.sql`${LISTED} AND ${notBlockedMaker(viewerId)}`;
    const rows = await this.prisma.$queryRaw<
      (PlaceRow & {
        createdAt: Date;
        hiddenReason: ReportReason | null;
        sparkUntil: Date | null;
        hotBar: number | null;
        outReason: SpotOutReason | null;
        flames: number;
        contributed: boolean;
        listRank: bigint;
      })[]
    >`
      SELECT ${PLACE_COLUMNS}, p."createdAt", p."hiddenReason", p."sparkUntil", p."hotBar", p."outReason",
        ${flames} AS flames, ${mine ? OTHERS_CONTRIBUTED : Prisma.sql`FALSE`} AS contributed, ${rank} AS "listRank"
      FROM places p
      WHERE ${CUSTOM_SPOT} AND p."createdById" = ${makerId}::uuid AND ${which} ${after}
      ORDER BY "listRank" DESC, p."createdAt" DESC, p.id DESC
      LIMIT ${limit + 1}`;
    const kept = rows.slice(0, limit);
    const [items, appeals, trips, myStops] = await Promise.all([
      this.places.personalize(
        viewerId,
        kept.map((row) => ({
          ...toPlaceItem(row, lang, this.brands),
          hotCount: row.flames,
        })),
      ),
      mine
        ? this.prisma.appeal.findMany({
            where: {
              targetType: 'place',
              targetId: { in: kept.map((row) => row.id) },
            },
            orderBy: { createdAt: 'asc' },
            select: { targetId: true, status: true },
          })
        : [],
      // The maker's own trips only, public ones on someone else's profile ("in Bb and more"; Shahin, 2026-12-01).
      ownersTrips(
        this.prisma,
        makerId,
        kept.map((row) => row.id),
        !mine,
      ),
      // My own spots' trips with my stops, as their details give them.
      mine
        ? makersTripTitles(
            this.prisma,
            makerId,
            kept.map((row) => row.id),
          )
        : new Map<string, { title: string; trips: number }>(),
    ]);
    const appealOf = new Map(appeals.map((a) => [a.targetId, a.status]));
    const bar = this.spots.bar();
    const page = toPage(
      rows.map((row, index) => ({ row, item: items[index] })),
      limit,
      ({ row }) => ({
        at: row.createdAt.toISOString(),
        id: row.id,
        rank: Number(row.listRank),
      }),
      ({ row, item }): ProfileSpotDto => ({
        ...item,
        mySpot: mine
          ? mySpotOf(
              {
                mapState: row.mapState!,
                popularity: row.popularity,
                flames: row.flames,
                hotBar: row.hotBar,
                hiddenReason: row.hiddenReason,
                sparkUntil: row.sparkUntil,
                createdAt: row.createdAt,
                outReason: row.outReason,
                contributed: row.contributed,
              },
              {
                bar,
                appealStatus: appealOf.get(row.id) ?? null,
                tripTitle: myStops.get(row.id)?.title ?? null,
                myTripCount: myStops.get(row.id)?.trips ?? 0,
              },
            )
          : null,
        madeAt: row.createdAt.toISOString(),
        tripTitle: trips.get(row.id)?.title ?? null,
        moreTrips: trips.get(row.id)?.more ?? false,
        isHot: row.mapState === 'hot',
      }),
    );
    return { ...page, attribution: OSM_ATTRIBUTION };
  }

  /** GET /users/{username}/spots: someone's spots on the map; unknown, suspended or blocked either way → 404. */
  async listByUsername(
    viewerId: string,
    username: string,
    cursor: string | undefined,
    limit: number,
    lang: string,
  ): Promise<ProfileSpotPageDto> {
    const user = await this.prisma.user.findFirst({
      where: {
        username: normalizeUsername(username),
        status: 'active',
        onboardedAt: { not: null },
        ...BlocksService.notBlockedWith(viewerId),
      },
      select: { id: true },
    });
    if (!user) throw AppException.notFound();
    return this.listOf(viewerId, user.id, cursor, limit, lang);
  }

  /** Publish's answer as the API's: announced, or the matching error. */
  private async settle(
    userId: string,
    placeId: string,
    result: PublishResult,
    lang: string,
  ): Promise<void> {
    if (result.kind === 'published') {
      await this.spots.announce(userId, [result.change]);
      return;
    }
    throw await this.refusal(userId, placeId, result, lang);
  }

  /** Why a spot didn't go on the map. */
  async refusal(
    userId: string,
    placeId: string,
    result: Exclude<PublishResult, { kind: 'published' }>,
    lang: string,
    details: Record<string, unknown> = {},
  ): Promise<AppException> {
    switch (result.kind) {
      case 'similar':
        return this.similarFound(userId, result.placeIds, lang);
      case 'wait':
        return new AppException(
          ErrorCode.SPOT_MAP_LIMIT,
          HttpStatus.FORBIDDEN,
          details,
        );
      case 'cooldown':
        return new AppException(
          ErrorCode.SPOT_MAP_COOLDOWN,
          HttpStatus.TOO_MANY_REQUESTS,
          details,
        );
      case 'not_allowed':
        return AppException.notFound();
      case 'cant_return':
        return new AppException(
          ErrorCode.SPOT_CANT_RETURN,
          HttpStatus.CONFLICT,
          details,
        );
    }
  }

  /** My stops renamed with the spot, live in their trips. */
  private async announceStops(
    userId: string,
    markerIds: string[],
  ): Promise<void> {
    if (markerIds.length === 0) return;
    const markers = await this.prisma.marker.findMany({
      where: { id: { in: markerIds } },
      include: MARKER_INCLUDE,
    });
    for (const marker of markers) {
      this.events.emit(
        DomainEvents.MARKER_UPDATED,
        domainEvent(
          DomainEvents.MARKER_UPDATED,
          userId,
          { marker: toMarkerDto(marker, this.storage) },
          marker.tripId,
        ),
      );
    }
  }
}
