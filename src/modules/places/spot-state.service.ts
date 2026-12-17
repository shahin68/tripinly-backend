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
  type SpotOutReason,
} from '../../generated/prisma/client';
import { normalizePlaceName } from './normalize-name';
import { IN_VIEW_CACHE_VERSION_KEY } from './places-cache';
import { PopularityService } from './popularity.service';
import {
  DAY_MS,
  effectiveBar,
  HOUR_MS,
  shareWaitDays,
  stateAfterFlames,
  stateAfterTrial,
  stateAfterVotes,
  stateWhenPublished,
  type VoteBars,
} from './spot-rules';
import { CUSTOM_SPOT, LISTED, notBlockedMaker } from './spot-sql';
import { TrustService } from '../users/trust.service';

/** The columns of a [LifeRow]. */
const LIFE_COLUMNS = Prisma.sql`id, name, lat, lng, "createdById", "mapState", popularity, "flameCount", "hotBar", "sparkUntil",
  "approvedAt", "photosOpenAt", "spotlightLocked"`;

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
  /** Hidden after reports: why. */
  reason?: ReportReason;
  /** Out of Spotlight: why (faded at the end of its days, or voted not real). */
  outReason?: SpotOutReason;
  /** The maker's first spot on the map: a new account waits out its first week (me.changed). */
  firstShare?: boolean;
}

/** What putting a spot on the map came to. */
/** Who is sharing, as LimitsService works it out: Pro or trusted skip the first-spot wait; Pro has its own hidden cap. */
export interface ShareLimits {
  skipsWait: boolean;
  /** Spots within APP_SPOT_MAP_COOLDOWN_HOURS; 0 = no cap. */
  cap: number;
}

export type PublishResult =
  | { kind: 'published'; change: SpotChange }
  /** Spots with a similar name nearby (their ids); nothing changed. */
  | { kind: 'similar'; placeIds: string[] }
  /** A new account's first week, and it has shared its one spot. */
  | { kind: 'wait' }
  /** The hidden cap is reached. */
  | { kind: 'cooldown' }
  /** Not a spot this person may put on the map (not theirs, OSM, hidden or already on it). */
  | { kind: 'not_allowed' }
  /** It left Spotlight for good (faded or voted out): it can't be put on Spotlight again. */
  | { kind: 'cant_return' };

interface SpotRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
  createdById: string | null;
  mapState: PlaceMapState;
  popularity: number;
  /** The flames shown (young accounts' too): what a change tells. */
  flameCount: number;
  hotBar: number | null;
}

/** A spot row with what decides its life on Spotlight. */
interface LifeRow extends SpotRow {
  sparkUntil: Date | null;
  approvedAt: Date | null;
  photosOpenAt: Date | null;
  spotlightLocked: boolean;
}

/** How similar two names must be for the check (pg_trgm word similarity, either way). */
const SIMILAR_NAME_MIN = 0.5;

/**
 * Owns every change of a custom spot's map state (02-domain-rules.md, "Custom
 * spots on the map"); the rules themselves are in spot-rules.ts. Changes run
 * inside the caller's transaction and are announced after it commits
 * (`announce`): realtime, the maker's notices and the map cache. It never
 * deletes a spot: only Delete from Spotlight does (Shahin, 2026-12-04; renamed 2026-12-17).
 */
@Injectable()
export class SpotStateService {
  private readonly logger = new Logger(SpotStateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly events: EventEmitter2,
    private readonly storage: StorageService,
    private readonly popularity: PopularityService,
    private readonly trust: TrustService,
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
   * the same transaction): spots at their bar become hot, which opens their
   * public album to anyone for good; a hot spot below it is new again while its
   * days last, else it stays when approved and fades out of Spotlight when not
   * (Two worlds, 2026-12-13).
   */
  async afterFlames(tx: Tx, placeIds: Iterable<string>): Promise<SpotChange[]> {
    const ids = [...new Set(placeIds)];
    if (ids.length === 0) return [];
    const rows = await tx.$queryRaw<LifeRow[]>`
      SELECT ${LIFE_COLUMNS} FROM places
      WHERE id = ANY(${ids}::uuid[]) AND source = 'user'
        AND "mapState" IN ('spark', 'hot', 'public')
      FOR UPDATE`;
    const changes: SpotChange[] = [];
    const now = new Date();
    for (const row of rows) {
      const to = stateAfterFlames(
        row.mapState,
        row.popularity,
        effectiveBar(row.hotBar, this.bar()),
        row.sparkUntil !== null && row.sparkUntil > now,
        row.approvedAt !== null,
      );
      if (to === row.mapState) continue;
      changes.push(await this.move(tx, row, to, 'faded', now));
    }
    return changes;
  }

  /**
   * Moves a spot to [to]: hot opens its public album for good (photosOpenAt), out keeps why ([outReason]).
   */
  private async move(
    tx: Tx,
    row: LifeRow,
    to: PlaceMapState,
    outReason: SpotOutReason,
    now: Date,
    data: Prisma.PlaceUpdateInput = {},
  ): Promise<SpotChange> {
    await tx.place.update({
      where: { id: row.id },
      data: {
        ...data,
        mapState: to,
        ...(to === 'hot' && row.photosOpenAt === null && { photosOpenAt: now }),
        ...(to === 'out' && { outReason }),
      },
    });
    return {
      ...this.change(row, to),
      ...(to === 'out' && { outReason }),
    };
  }

  /**
   * Puts the maker's private spot on the map: a first share or Public switched
   * on again. A spot's days on the map run from its first share and never
   * restart (Shahin, 2026-11-29): on again keeps what is left (off on day 4,
   * on again on day 7: 7 days left). Once they are over, flames decide as for
   * every spot (Shahin, 2026-12-04): hot at the bar, else public but off the
   * map until it has them. Runs the similar-spot check on a first share
   * unless `confirmed` (Mine is new; a spot on the map before passed it then),
   * then the limits: a new account's one spot in its first week (unless
   * `limits.skipsWait`, Pro or trusted), and the hidden cap (`limits.cap`, Pro's
   * own number), which only a spot going on the map new counts toward. The
   * caller works the limits out (LimitsService), so the worker needs no billing.
   * Returns what happened; only `published` changed anything.
   */
  async publish(
    tx: Tx,
    userId: string,
    placeId: string,
    options: { confirmed: boolean; limits: ShareLimits },
  ): Promise<PublishResult> {
    const [row] = await tx.$queryRaw<LifeRow[]>`
      SELECT ${LIFE_COLUMNS} FROM places
      WHERE id = ${placeId}::uuid AND source = 'user' AND "osmType" IS NULL AND "isActive"
        AND "spotDeletedAt" IS NULL
      FOR UPDATE`;
    // Out of Spotlight, or the trip spot left from deleting an out or hidden one (Shahin, 2026-12-17).
    if (
      row?.createdById === userId &&
      (row.mapState === 'out' || row.spotlightLocked)
    ) {
      return { kind: 'cant_return' };
    }
    if (!row || row.createdById !== userId || row.mapState !== 'private') {
      return { kind: 'not_allowed' };
    }
    const now = new Date();
    const bar = this.bar();
    // Popularity counts flames only once the spot is on the map: count them as they will be.
    const [{ flames }] = await tx.$queryRaw<{ flames: number }[]>`
      SELECT count(*)::int AS flames FROM likes l
      JOIN users u ON u.id = l."userId"
      WHERE l."targetType" = 'place' AND l."targetId" = ${row.id}::uuid
        AND l."userId" IS DISTINCT FROM ${userId}::uuid
        AND u."createdAt" <= now() - make_interval(days => ${this.config.get('APP_MIN_ACCOUNT_DAYS', { infer: true })}::int)`;
    const hotBar = row.hotBar ?? bar;
    // On the map before (a spot taken off the map before Two worlds): it passed the check then.
    const sharedBefore = row.sparkUntil !== null;
    // Put on Spotlight: new for APP_SPOT_TRIAL_DAYS (fresh days, Two worlds 2026-12-13), or hot at once.
    const to = stateWhenPublished(flames, effectiveBar(hotBar, bar));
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
    // Only a spot going on new counts against the limits; one going back hot or public doesn't (Shahin, 2026-12-01).
    const share =
      sharedBefore && to !== 'spark'
        ? 'more'
        : await this.takeShare(
            tx,
            userId,
            row.id,
            sharedBefore,
            options.limits,
          );
    if (share === 'wait' || share === 'cooldown') return { kind: share };

    const change = await this.move(tx, row, to, 'faded', now, {
      hotBar,
      sparkUntil: new Date(
        now.getTime() +
          this.config.get('APP_SPOT_TRIAL_DAYS', { infer: true }) * DAY_MS,
      ),
      wentPublicAt: now,
    });
    // Trip album photos stay in their trips; the spot's public album starts with what was added to it (Two worlds, 2026-12-13).
    await this.popularity.recompute(tx, [row.id]);
    return {
      kind: 'published',
      change: { ...change, flames, firstShare: share === 'first' },
    };
  }

  /**
   * One answer to "Is this spot real?" (Two worlds, 2026-12-13), weighed as given ([weight]): the scores move, and the
   * Yes score approves the spot for good, or before that the No score takes it out of Spotlight. Only a spot on
   * Spotlight not yet approved, not by its maker, once per person: else `closed`.
   */
  async vote(
    tx: Tx,
    userId: string,
    placeId: string,
    real: boolean,
    weight: number,
  ): Promise<
    { kind: 'voted'; change: SpotChange | null } | { kind: 'closed' }
  > {
    const [row] = await tx.$queryRaw<LifeRow[]>`
      SELECT ${LIFE_COLUMNS} FROM places
      WHERE id = ${placeId}::uuid AND source = 'user' AND "osmType" IS NULL
        AND "mapState" IN ('spark', 'hot', 'public')
      FOR UPDATE`;
    if (!row || row.approvedAt !== null || row.createdById === userId) {
      return { kind: 'closed' };
    }
    const added = await tx.$executeRaw`
      INSERT INTO place_votes (id, "placeId", "userId", real, weight)
      VALUES (gen_random_uuid(), ${placeId}::uuid, ${userId}::uuid, ${real}, ${weight})
      ON CONFLICT ("placeId", "userId") DO NOTHING`;
    if (added === 0) return { kind: 'closed' };
    const [scores] = await tx.$queryRaw<
      { yesScore: number; noScore: number }[]
    >`
      UPDATE places SET
        "yesScore" = "yesScore" + ${real ? weight : 0},
        "noScore" = "noScore" + ${real ? 0 : weight}
      WHERE id = ${placeId}::uuid
      RETURNING "yesScore", "noScore"`;
    const outcome = stateAfterVotes(
      row.mapState,
      scores.yesScore,
      scores.noScore,
      this.voteBars(),
    );
    const now = new Date();
    if (outcome.approve) {
      await tx.place.update({
        where: { id: row.id },
        data: { approvedAt: now },
      });
      // An approved spot is others confirming its maker's work: it can bring the star.
      if (row.createdById) await this.trust.refresh([row.createdById], tx);
    }
    if (outcome.state === row.mapState) return { kind: 'voted', change: null };
    const change = await this.move(tx, row, outcome.state, 'votes', now);
    await this.popularity.recompute(tx, [row.id]);
    return { kind: 'voted', change };
  }

  /**
   * Its maker leaves the spot (or deletes their account) after others added to it (Two worlds, 2026-12-13): no maker,
   * a community spot nobody edits or deletes, whose public album is open to anyone from now on. Its state stays: a new
   * one still needs approval in its days, and a community spot that isn't hot ranks after every other pin.
   */
  async makeCommunity(tx: Tx, placeId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE places SET "createdById" = NULL, "communityAt" = now(),
        "photosOpenAt" = coalesce("photosOpenAt", now()), "updatedAt" = now()
      WHERE id = ${placeId}::uuid`;
  }

  /** The scores that decide "Is this spot real?". */
  voteBars(): VoteBars {
    return {
      yes: this.config.get('APP_SPOT_VOTE_YES_SCORE', { infer: true }),
      no: this.config.get('APP_SPOT_VOTE_NO_SCORE', { infer: true }),
    };
  }

  /**
   * A name or kind change on a spot on Spotlight: "Is this spot real?" asks again (Two worlds, 2026-12-13). Approval,
   * scores and votes go; the spot keeps its state during the new vote.
   */
  async askAgain(tx: Tx, placeId: string): Promise<void> {
    await tx.placeVote.deleteMany({ where: { placeId } });
    await tx.place.update({
      where: { id: placeId },
      data: { approvedAt: null, yesScore: 0, noScore: 0 },
    });
  }

  /** Hides a spot after reports, keeping the state an appeal restores. */
  async hide(
    tx: Tx,
    placeId: string,
    reason: ReportReason,
  ): Promise<SpotChange | null> {
    const [row] = await tx.$queryRaw<SpotRow[]>`
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "flameCount", "hotBar" FROM places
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
    await this.popularity.recompute(tx, [row.id]);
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
      SELECT id, name, lat, lng, "createdById", "mapState", popularity, "flameCount", "hotBar", "hiddenFromState" FROM places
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
    await this.popularity.recompute(tx, [row.id]);
    const [after] = await tx.$queryRaw<{ flameCount: number }[]>`
      SELECT "flameCount" FROM places WHERE id = ${row.id}::uuid`;
    const restored: SpotChange = {
      ...this.change(row, back),
      flames: after.flameCount,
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
    const mine = Prisma.sql`(${CUSTOM_SPOT} AND p."createdById" = ${userId}::uuid)`;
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
   * hot or public (still on the map), every spot follows today's bar, and old rows of the
   * hidden cap go. It never deletes a spot.
   */
  async check(now = new Date()): Promise<{ changed: number }> {
    const bar = this.bar();
    const changes = await this.prisma.$transaction(async (tx) => {
      const ended = await tx.$queryRaw<LifeRow[]>`
        SELECT ${LIFE_COLUMNS} FROM places
        WHERE source = 'user' AND "mapState" = 'spark' AND "sparkUntil" <= ${now}
        FOR UPDATE SKIP LOCKED`;
      const out: SpotChange[] = [];
      for (const row of ended) {
        // Hot stays, approved stays, the rest fades out of Spotlight (Two worlds, 2026-12-13).
        const to = stateAfterTrial(
          row.popularity,
          effectiveBar(row.hotBar, bar),
          row.approvedAt !== null,
        );
        out.push(await this.move(tx, row, to, 'faded', now));
        if (to === 'out') await this.popularity.recompute(tx, [row.id]);
      }
      // Today's bar for every spot that counts (a lower bar can make some hot, a higher one is capped by their own).
      const counted = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM places
        WHERE source = 'user' AND "mapState" IN ('spark', 'hot', 'public')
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
    await this.announce(null, changes);
    return { changed: changes.length };
  }

  /**
   * After the transaction committed: tells realtime and notifications, drops
   * the shared map cache. A spot stays, with or without a trip: only Delete
   * spot removes it (Shahin, 2026-12-04).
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
    limits: ShareLimits,
  ): Promise<'wait' | 'cooldown' | 'first' | 'more'> {
    const [user] = await tx.$queryRaw<
      { firstSpotOnMapAt: Date | null; createdAt: Date }[]
    >`
      SELECT "firstSpotOnMapAt", "createdAt" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const now = new Date();
    if (
      !sharedBefore &&
      !limits.skipsWait &&
      user &&
      this.shareWaitDays(user.firstSpotOnMapAt, user.createdAt, now) !== null
    ) {
      return 'wait';
    }
    const cap = limits.cap;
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
   * (Shahin, 2026-11-30); their stop photos stay with the stop, and its
   * public photos stay with their uploaders, shown nowhere (Two worlds).
   * With `keepMine` (Delete from Spotlight, DELETE /places/{id}; Shahin,
   * 2026-12-17) the maker's own stops move to a new private trip spot of
   * theirs instead, with its description; if the spot was out of Spotlight or
   * hidden, that trip spot can never go on Spotlight again (`spotlightLocked`).
   * Account deletion passes false.
   */
  async deleteSpot(
    userId: string,
    placeId: string,
    options: { keepMine: boolean },
  ): Promise<void> {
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
          description: string | null;
          mapState: SpotChange['from'];
          countryCode: string | null;
          region: string | null;
          city: string | null;
        }[]
      >`
        SELECT name, "normalizedName", "searchText", category, lat, lng, "brandId", description, "mapState",
          "countryCode", region, city
        FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (!spot) return null;
      const stops = await tx.marker.findMany({
        where: { placeId },
        select: { id: true, createdById: true },
      });
      const isMine = (stop: { createdById: string | null }) =>
        options.keepMine && stop.createdById === userId;
      const mineIds = stops.filter(isMine).map((stop) => stop.id);
      const othersIds = stops
        .filter((stop) => !isMine(stop))
        .map((stop) => stop.id);
      const shared = {
        name: spot.name,
        normalizedName: spot.normalizedName,
        searchText: spot.searchText,
        category: spot.category,
        lat: spot.lat,
        lng: spot.lng,
        brandId: spot.brandId,
        countryCode: spot.countryCode,
        region: spot.region,
        city: spot.city,
        source: 'user' as const,
      };
      const copies: string[] = [];
      if (mineIds.length > 0) {
        // My stops keep it as my trip spot, private, as if it never went on Spotlight; an out or hidden spot
        // can't come back this way (Shahin, 2026-12-17).
        const tripSpot = await tx.place.create({
          data: {
            ...shared,
            description: spot.description,
            createdById: userId,
            spotlightLocked:
              spot.mapState === 'out' || spot.mapState === 'hidden',
          },
          select: { id: true },
        });
        copies.push(tripSpot.id);
        await tx.marker.updateMany({
          where: { id: { in: mineIds } },
          data: { placeId: tripSpot.id },
        });
      }
      if (othersIds.length > 0) {
        // Everyone else's stops keep the spot as it looked, on one copy with no
        // maker: nobody can edit it or put it on the map, its details say the
        // maker deleted it, and it goes with its last stop (Shahin, 2026-11-30).
        const copy = await tx.place.create({
          data: {
            ...shared,
            createdById: null,
            spotDeletedAt: new Date(),
          },
          select: { id: true },
        });
        copies.push(copy.id);
        await tx.marker.updateMany({
          where: { id: { in: othersIds } },
          data: { placeId: copy.id },
        });
      }
      // Its public photos lose the place and wait with their uploaders, shown nowhere (Two worlds, 2026-12-13);
      // the likes trigger removes the flames on it.
      await tx.place.delete({ where: { id: placeId } });
      await this.popularity.recompute(tx, copies);
      return {
        markerIds: [...mineIds, ...othersIds],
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
      flames: row.flameCount,
    };
  }
}
