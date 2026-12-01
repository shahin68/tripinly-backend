import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Redis } from 'ioredis';
import type { Env } from '../../common/config/env';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type { PlaceCategory } from '../../generated/prisma/client';
import { MARKER_INCLUDE, toMarkerDto } from '../markers/markers.dto';
import { REDIS } from '../../common/redis/redis.module';
import {
  Prisma,
  type PlaceMapState,
  type ReportReason,
} from '../../generated/prisma/client';
import { PhotoJobsService } from '../photos/photos.queue';
import { normalizePlaceName } from './normalize-name';
import { IN_VIEW_CACHE_VERSION_KEY } from './places-cache';
import { recomputePopularity } from './popularity';
import {
  DAY_MS,
  effectiveBar,
  HOUR_MS,
  shareWaitDays,
  stateAfterFlames,
  stateAfterTrial,
  stateWhenPublished,
} from './spot-rules';
import { LISTED, notBlockedMaker } from './spot-sql';
import { releaseUserPlaces } from './user-places';

type Tx = Prisma.TransactionClient;

/** One move of a custom spot on the public map, announced after the transaction (place.state_changed). */
export interface SpotChange {
  placeId: string;
  makerId: string | null;
  from: PlaceMapState;
  /** `deleted`: an off-map spot no trip has any more. */
  to: PlaceMapState | 'deleted';
  /** Flames that count, after the change. */
  flames: number;
  /** Put back on the map by its maker's retry (no "on the map" notice). */
  retrial?: boolean;
  /** Hidden after reports: why. */
  reason?: ReportReason;
  /** The maker's first spot on the map: a new account waits out its first week (me.changed). */
  firstShare?: boolean;
}

/** What putting a spot on the map came to. */
export type PublishResult =
  | { kind: 'published'; change: SpotChange }
  /** Spots with a similar name nearby (their ids); nothing changed. */
  | { kind: 'similar'; placeIds: string[] }
  /** A new account's first week, and it has shared its one spot. */
  | { kind: 'wait' }
  /** The hidden cap is reached. */
  | { kind: 'cooldown' }
  /** Not a spot this person may put on the map (not theirs, OSM, hidden or already on it). */
  | { kind: 'not_allowed' };

interface SpotRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
  createdById: string | null;
  mapState: PlaceMapState;
  popularity: number;
  hotBar: number | null;
}

/** How similar two names must be for the check (pg_trgm word similarity, either way). */
const SIMILAR_NAME_MIN = 0.5;

/**
 * Owns every change of a custom spot's map state (02-domain-rules.md, "Custom
 * spots on the map"); the rules themselves are in spot-rules.ts. Changes run
 * inside the caller's transaction and are announced after it commits
 * (`announce`): realtime, the maker's notices, the map cache, and deleting
 * spots that left the map with no trip.
 */
@Injectable()
export class SpotStateService {
  private readonly logger = new Logger(SpotStateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly events: EventEmitter2,
    private readonly photoJobs: PhotoJobsService,
    private readonly storage: StorageService,
  ) {}

  /** Today's bar (APP_PLACE_RANK_MIN_HOT_COUNT). */
  bar(): number {
    return this.config.get('APP_PLACE_RANK_MIN_HOT_COUNT', { infer: true });
  }

  /** The days left of a new account's one-spot week, or null when they can share (GET /me spotShareWaitDays). */
  shareWaitDays(
    firstSpotOnMapAt: Date | null,
    registeredAt: Date,
    now = new Date(),
  ): number | null {
    return shareWaitDays(
      firstSpotOnMapAt,
      registeredAt,
      this.config.get('APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS', { infer: true }),
      now,
    );
  }

  /**
   * After flames on these places changed (and popularity was recomputed in
   * the same transaction): new and off-map spots at their bar become hot, hot
   * spots below it leave the map at once.
   */
  async afterFlames(tx: Tx, placeIds: Iterable<string>): Promise<SpotChange[]> {
    const ids = [...new Set(placeIds)];
    if (ids.length === 0) return [];
    const rows = await tx.$queryRaw<SpotRow[]>`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar" FROM places
      WHERE id = ANY(${ids}::uuid[]) AND source = 'user'
        AND "mapState" IN ('spark', 'hot', 'off_map')
      FOR UPDATE`;
    const changes: SpotChange[] = [];
    for (const row of rows) {
      const to = stateAfterFlames(
        row.mapState,
        row.popularity,
        effectiveBar(row.hotBar, this.bar()),
      );
      if (to === row.mapState) continue;
      await tx.place.update({
        where: { id: row.id },
        data: { mapState: to, leftMapFrom: leftFrom(row.mapState, to) },
      });
      changes.push(this.change(row, to));
    }
    return changes;
  }

  /**
   * Puts the maker's spot on the map: a first share, Public switched on again,
   * or a retry (`retrial`). Public on for a spot off the map is its retry, so
   * switching can't get round the retry limit. A spot's days on the map run
   * from its first share and never restart (Shahin, 2026-11-29): Public on
   * again keeps what is left (off on day 4, on again on day 7: 7 days left),
   * and once they are over it is the Retry, unless the flames make it hot. Runs the similar-spot check
   * on a first share unless `confirmed` (Mine is new; a spot on the map before passed it then), then the limits:
   * a new account's one spot in its first week, and the hidden cap, which a hot spot put back skips.
   * Returns what happened; only `published` changed anything.
   */
  async publish(
    tx: Tx,
    userId: string,
    placeId: string,
    options: { confirmed: boolean; retrial?: boolean },
  ): Promise<PublishResult> {
    const [row] = await tx.$queryRaw<
      (SpotRow & { retrialsUsed: number; sparkUntil: Date | null })[]
    >`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar", "retrialsUsed", "sparkUntil" FROM places
      WHERE id = ${placeId}::uuid AND source = 'user' AND "isActive"
      FOR UPDATE`;
    if (!row || row.createdById !== userId) return { kind: 'not_allowed' };
    if (options.retrial && row.mapState !== 'off_map') {
      return { kind: 'not_allowed' };
    }
    const now = new Date();
    const bar = this.bar();
    // Popularity counts flames only once the spot is on the map: count them as they will be.
    const [{ flames }] = await tx.$queryRaw<{ flames: number }[]>`
      SELECT count(*)::int AS flames FROM likes
      WHERE "targetType" = 'place' AND "targetId" = ${row.id}::uuid
        AND "userId" IS DISTINCT FROM ${userId}::uuid`;
    const hotBar = row.hotBar ?? bar;
    const to = stateWhenPublished(flames, effectiveBar(hotBar, bar));
    const daysOver =
      row.mapState === 'private' &&
      row.sparkUntil !== null &&
      row.sparkUntil <= now;
    const retrial = row.mapState === 'off_map' || (daysOver && to !== 'hot');
    if (retrial) {
      const max = this.config.get('APP_SPOT_MAX_RETRIALS', { infer: true });
      if (row.retrialsUsed >= max) return { kind: 'not_allowed' };
    } else if (row.mapState !== 'private') {
      return { kind: 'not_allowed' };
    }

    // On the map before: it passed the check then, so putting it back is a plain toggle (Shahin, 2026-12-01).
    const sharedBefore = row.sparkUntil !== null;
    if (!options.confirmed && !sharedBefore) {
      const similar = await this.similarIds(tx, userId, {
        name: row.name,
        lat: row.lat,
        lng: row.lng,
        excludePlaceId: row.id,
      });
      if (similar.length > 0) return { kind: 'similar', placeIds: similar };
    }

    // A spot that was on the map before (its days started) can go back during the week: only a new one waits.
    // Only a new spot counts against the limits; a hot one put back doesn't (Shahin, 2026-12-01).
    const share =
      sharedBefore && to === 'hot'
        ? 'more'
        : await this.takeShare(tx, userId, row.id, sharedBefore);
    if (share === 'wait' || share === 'cooldown') return { kind: share };

    await tx.place.update({
      where: { id: row.id },
      data: {
        mapState: to,
        hotBar,
        // Fresh days only on the first share and on a Retry; else what is left.
        sparkUntil:
          retrial || row.sparkUntil === null
            ? new Date(
                now.getTime() +
                  this.config.get('APP_SPOT_TRIAL_DAYS', { infer: true }) *
                    DAY_MS,
              )
            : undefined,
        retrialsUsed: retrial ? { increment: 1 } : undefined,
        leftMapFrom: null,
        wentPublicAt: row.mapState === 'private' ? now : undefined,
      },
    });
    // Its maker's photos on their stops there become the spot's own (Shahin, 2026-11-30): they go public with it and
    // stay with it when a stop goes; new ones on those stops go to the spot at once (PhotosService.requestUpload).
    await tx.$executeRaw`
      UPDATE photos ph SET "placeId" = m."placeId", "markerId" = NULL, "tripId" = NULL, position = 0
      FROM markers m
      WHERE ph."markerId" = m.id AND m."placeId" = ${row.id}::uuid
        AND m."createdById" = ${userId}::uuid AND ph."uploaderId" = ${userId}::uuid`;
    await recomputePopularity(tx, [row.id]);
    return {
      kind: 'published',
      change: {
        ...this.change(row, to),
        flames,
        retrial,
        firstShare: share === 'first',
      },
    };
  }

  /** The maker turns Public off (any time, new or hot): private again; its flames stay stored for a later share, and its days keep running (sparkUntil stays). Off the map, nothing to switch off. */
  async unpublish(
    tx: Tx,
    userId: string,
    placeId: string,
  ): Promise<SpotChange | null> {
    const [row] = await tx.$queryRaw<SpotRow[]>`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar" FROM places
      WHERE id = ${placeId}::uuid AND source = 'user'
      FOR UPDATE`;
    if (!row || row.createdById !== userId) return null;
    if (row.mapState !== 'spark' && row.mapState !== 'hot') return null;
    await tx.place.update({
      where: { id: row.id },
      data: { mapState: 'private' },
    });
    await recomputePopularity(tx, [row.id]);
    const [after] = await tx.$queryRaw<{ popularity: number }[]>`
      SELECT popularity FROM places WHERE id = ${row.id}::uuid`;
    return { ...this.change(row, 'private'), flames: after.popularity };
  }

  /** Hides a spot after reports, keeping the state an appeal restores. */
  async hide(
    tx: Tx,
    placeId: string,
    reason: ReportReason,
  ): Promise<SpotChange | null> {
    const [row] = await tx.$queryRaw<SpotRow[]>`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar" FROM places
      WHERE id = ${placeId}::uuid AND source = 'user'
      FOR UPDATE`;
    if (!row || row.mapState === 'hidden') return null;
    await tx.place.update({
      where: { id: row.id },
      data: {
        mapState: 'hidden',
        hiddenAt: new Date(),
        hiddenReason: reason,
        hiddenFromState: row.mapState,
      },
    });
    await recomputePopularity(tx, [row.id]);
    return { ...this.change(row, 'hidden'), flames: 0, reason };
  }

  /**
   * An appeal restores a hidden spot exactly: the state it had, its flames
   * counting again; a new spot gets a fresh number of days.
   */
  async restore(tx: Tx, placeId: string): Promise<SpotChange | null> {
    const [row] = await tx.$queryRaw<
      (SpotRow & { hiddenFromState: PlaceMapState | null })[]
    >`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar", "hiddenFromState" FROM places
      WHERE id = ${placeId}::uuid AND source = 'user'
      FOR UPDATE`;
    if (!row || row.mapState !== 'hidden') return null;
    const back = row.hiddenFromState ?? 'private';
    await tx.place.update({
      where: { id: row.id },
      data: {
        mapState: back,
        hiddenAt: null,
        hiddenReason: null,
        hiddenFromState: null,
        sparkUntil:
          back === 'spark'
            ? new Date(
                Date.now() +
                  this.config.get('APP_SPOT_TRIAL_DAYS', { infer: true }) *
                    DAY_MS,
              )
            : undefined,
      },
    });
    await recomputePopularity(tx, [row.id]);
    const [after] = await tx.$queryRaw<{ popularity: number }[]>`
      SELECT popularity FROM places WHERE id = ${row.id}::uuid`;
    const restored: SpotChange = {
      ...this.change(row, back),
      flames: after.popularity,
    };
    // Flames may have come or gone while it was hidden.
    const more = await this.afterFlames(tx, [row.id]);
    return more.length > 0
      ? { ...more[more.length - 1], from: 'hidden' }
      : restored;
  }

  /**
   * The similar-spot check within APP_SPOT_NEARBY_CHECK_METERS: the caller's
   * own spots in any state and with any name (theirs first), then OSM places
   * and spots on the map whose name is similar (either one in the other, or
   * pg_trgm word similarity either way), nearest first. Never someone else's
   * private, off-map or hidden spot, nor one by someone with a block with the
   * caller. The point is used for this query only.
   */
  async similarIds(
    db: Pick<Tx, '$queryRaw'>,
    userId: string,
    input: { name: string; lat: number; lng: number; excludePlaceId?: string },
  ): Promise<string[]> {
    const q = normalizePlaceName(input.name);
    if (!q) return [];
    const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326)::geography`;
    const radius = this.config.get('APP_SPOT_NEARBY_CHECK_METERS', {
      infer: true,
    });
    const max = this.config.get('APP_SPOT_NEARBY_CHECK_MAX', { infer: true });
    const like = (text: string) => text.replace(/[\\%_]/g, '\\$&');
    const exclude = input.excludePlaceId
      ? Prisma.sql`AND p.id <> ${input.excludePlaceId}::uuid`
      : Prisma.empty;
    // The maker's own spots match by place alone, in any state: the same spot under a new name
    // would otherwise get fresh days. Theirs come first so the limit never cuts them.
    const mine = Prisma.sql`(p.source = 'user' AND p."createdById" = ${userId}::uuid)`;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM places p
      WHERE p."isActive" ${exclude}
        AND ST_DWithin(p.location, ${point}, ${radius})
        AND (${mine} OR (${LISTED} AND ${notBlockedMaker(userId)} AND (
          p."normalizedName" LIKE ${'%' + like(q) + '%'}
          OR ${q} LIKE '%' || p."normalizedName" || '%'
          OR greatest(word_similarity(${q}, p."normalizedName"), word_similarity(p."normalizedName", ${q})) >= ${SIMILAR_NAME_MIN}
        )))
      ORDER BY ${mine} DESC, p.location <-> ${point}, p.id
      LIMIT ${max}`;
    return rows.map((row) => row.id);
  }

  /**
   * The every-15-minutes check (worker): new spots whose days are over become
   * hot or leave the map, every spot follows today's bar, off-map spots with no
   * trip are deleted, and old rows of the hidden cap go.
   */
  async check(now = new Date()): Promise<{ changed: number; deleted: number }> {
    const bar = this.bar();
    const changes = await this.prisma.$transaction(async (tx) => {
      const ended = await tx.$queryRaw<SpotRow[]>`
        SELECT id, name, lat, lng, "createdById", "mapState", popularity, "hotBar" FROM places
        WHERE source = 'user' AND "mapState" = 'spark' AND "sparkUntil" <= ${now}
        FOR UPDATE SKIP LOCKED`;
      const out: SpotChange[] = [];
      for (const row of ended) {
        const to = stateAfterTrial(
          row.popularity,
          effectiveBar(row.hotBar, bar),
        );
        await tx.place.update({
          where: { id: row.id },
          // sparkUntil stays: the spot's days are over for good, whatever Public does later.
          data: { mapState: to, leftMapFrom: leftFrom(row.mapState, to) },
        });
        out.push(this.change(row, to));
      }
      // Today's bar for every spot that counts (a lower bar can make some hot, a higher one is capped by their own).
      const counted = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM places
        WHERE source = 'user' AND "mapState" IN ('spark', 'hot', 'off_map')
          AND (("mapState" = 'hot' AND popularity < least(coalesce("hotBar", ${bar}), ${bar}))
            OR ("mapState" <> 'hot' AND popularity >= least(coalesce("hotBar", ${bar}), ${bar})))`;
      out.push(
        ...(await this.afterFlames(
          tx,
          counted.map((row) => row.id),
        )),
      );
      await tx.spotMapUse.deleteMany({
        where: {
          createdAt: {
            lt: new Date(
              now.getTime() -
                this.config.get('APP_SPOT_MAP_COOLDOWN_HOURS', {
                  infer: true,
                }) *
                  HOUR_MS,
            ),
          },
        },
      });
      return out;
    });
    const orphans = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM places p
      WHERE p.source = 'user' AND p."mapState" = 'off_map'
        AND NOT EXISTS (SELECT 1 FROM markers m WHERE m."placeId" = p.id)`;
    await this.announce(null, changes);
    const before = orphans.length;
    await releaseUserPlaces(
      this.prisma,
      this.photoJobs,
      orphans.map((row) => row.id),
    );
    return { changed: changes.length, deleted: before };
  }

  /**
   * After the transaction committed: tells realtime and notifications, drops
   * the shared map cache, and deletes spots that left the map with no trip.
   */
  async announce(actorId: string | null, changes: SpotChange[]): Promise<void> {
    if (changes.length === 0) return;
    await this.dropMapCache();
    for (const change of changes) {
      if (change.firstShare && change.makerId) {
        // GET /me spotShareWaitDays changed: the new spot card's Public switch greys out.
        this.events.emit(
          DomainEvents.ME_CHANGED,
          domainEvent(DomainEvents.ME_CHANGED, change.makerId, {}),
        );
      }
      this.events.emit(
        DomainEvents.PLACE_STATE_CHANGED,
        domainEvent(
          DomainEvents.PLACE_STATE_CHANGED,
          actorId ?? change.makerId ?? 'system',
          change,
        ),
      );
    }
    const left = changes
      .filter((change) => change.to === 'off_map')
      .map((change) => change.placeId);
    if (left.length > 0) {
      await releaseUserPlaces(this.prisma, this.photoJobs, left);
    }
  }

  /** The shared in-view cache is rebuilt on the next request (it also expires within a minute). */
  async dropMapCache(): Promise<void> {
    try {
      await this.redis.incr(IN_VIEW_CACHE_VERSION_KEY);
    } catch (error) {
      this.logger.warn(`Map cache not dropped: ${(error as Error).name}`);
    }
  }

  /**
   * Counts one share against the person's limits (`first` for their first
   * spot ever), or says which stops it: `wait` in a new account's first
   * days once its one spot was shared (not for a spot that was on the map
   * before), `cooldown` at the hidden cap. Serialized per person (their row is locked), so two phones can't
   * both slip past a limit.
   */
  private async takeShare(
    tx: Tx,
    userId: string,
    placeId: string,
    sharedBefore: boolean,
  ): Promise<'wait' | 'cooldown' | 'first' | 'more'> {
    const [user] = await tx.$queryRaw<
      { firstSpotOnMapAt: Date | null; createdAt: Date }[]
    >`
      SELECT "firstSpotOnMapAt", "createdAt" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const now = new Date();
    if (
      !sharedBefore &&
      user &&
      this.shareWaitDays(user.firstSpotOnMapAt, user.createdAt, now) !== null
    ) {
      return 'wait';
    }
    const cap = this.config.get('APP_SPOT_MAP_CAP', { infer: true });
    if (cap > 0) {
      const hours = this.config.get('APP_SPOT_MAP_COOLDOWN_HOURS', {
        infer: true,
      });
      const used = await tx.spotMapUse.count({
        where: {
          userId,
          createdAt: { gt: new Date(now.getTime() - hours * HOUR_MS) },
        },
      });
      if (used >= cap) return 'cooldown';
    }
    await tx.spotMapUse.create({ data: { userId, placeId } });
    if (!user?.firstSpotOnMapAt) {
      await tx.user.update({
        where: { id: userId },
        data: { firstSpotOnMapAt: now },
      });
      return 'first';
    }
    return 'more';
  }

  /**
   * Deletes a custom spot for everyone: its pin, flames, gallery photos and
   * description. Every stop still on it stays in its trip: they all move to
   * one private copy (name, kind, point, brand) with no maker and
   * `spotDeletedAt` set, so nobody can edit it or put it on the map again
   * (Shahin, 2026-11-30); their stop photos stay with the stop.
   * Used by account deletion and by DELETE /places/{id}.
   */
  async deleteSpot(userId: string, placeId: string): Promise<void> {
    const done = await this.prisma.$transaction(async (tx) => {
      // Serializes with new stops and photo uploads, like releaseUserPlaces.
      const [spot] = await tx.$queryRaw<
        {
          name: string;
          normalizedName: string;
          searchText: string;
          category: PlaceCategory;
          lat: number;
          lng: number;
          brandId: string | null;
          mapState: SpotChange['from'];
        }[]
      >`
        SELECT name, "normalizedName", "searchText", category, lat, lng, "brandId", "mapState"
        FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (!spot) return null;
      const stops = await tx.marker.findMany({
        where: { placeId },
        select: { id: true },
      });
      const markerIds = stops.map((stop) => stop.id);
      const copies: string[] = [];
      if (markerIds.length > 0) {
        // Everyone else's stops keep the spot as it looked, on one copy with no
        // maker: nobody can edit it or put it on the map, its details say the
        // maker deleted it, and it goes with its last stop (Shahin, 2026-11-30).
        const copy = await tx.place.create({
          data: {
            name: spot.name,
            normalizedName: spot.normalizedName,
            searchText: spot.searchText,
            category: spot.category,
            lat: spot.lat,
            lng: spot.lng,
            brandId: spot.brandId,
            source: 'user',
            createdById: null,
            spotDeletedAt: new Date(),
          },
          select: { id: true },
        });
        copies.push(copy.id);
        await tx.marker.updateMany({
          where: { id: { in: markerIds } },
          data: { placeId: copy.id },
        });
        // Stop photos leave the spot's public gallery and stay with their stop.
        await tx.photo.updateMany({
          where: { markerId: { in: markerIds }, placeId },
          data: { placeId: null },
        });
      }
      const photos = await tx.photo.findMany({
        where: { placeId },
        select: { id: true },
      });
      // Its gallery photos cascade; the likes trigger removes flames on it and its photos.
      await tx.place.delete({ where: { id: placeId } });
      await recomputePopularity(tx, copies);
      return {
        photoIds: photos.map((photo) => photo.id),
        markerIds,
        change: {
          placeId,
          makerId: userId,
          from: spot.mapState,
          to: 'deleted',
          flames: 0,
        } satisfies SpotChange,
      };
    });
    if (!done) return;
    await this.photoJobs.deleteFiles(done.photoIds);
    // The pin leaves every map; trip members see their stop as a plain stop.
    await this.announce(userId, [done.change]);
    const markers = await this.prisma.marker.findMany({
      where: { id: { in: done.markerIds } },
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

  private change(row: SpotRow, to: SpotChange['to']): SpotChange {
    return {
      placeId: row.id,
      makerId: row.createdById,
      from: row.mapState,
      to,
      flames: row.popularity,
    };
  }
}

/** Which way a spot left the map (offReason), or unchanged. */
function leftFrom(
  from: PlaceMapState,
  to: PlaceMapState,
): PlaceMapState | undefined {
  return to === 'off_map' ? from : undefined;
}
