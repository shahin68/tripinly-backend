import { Injectable } from '@nestjs/common';
import { keptNoticeIds } from './kept-notices';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import type { Env } from '../../common/config/env';
import { SUPPORTED_LANGUAGES } from '../../common/i18n/i18n.config';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { Notification } from '../../generated/prisma/client';
import {
  toUserSummary,
  USER_SUMMARY_SELECT,
  type UserSummaryDto,
} from '../users/user-summary';
import type {
  AppealPayload,
  CommentPayload,
  ContentHiddenPayload,
  LikesPayload,
  MembershipPayload,
  PlaceHotPayload,
  SpotPayload,
  TripChangesPayload,
  TrustStarPayload,
} from './notification-types';
import { COMMENT_TYPES, SPOT_TYPES, shownActorIds } from './notification-types';
import { StorageService } from '../../common/storage/storage.service';
import {
  type PlaceCover,
  PlaceCoversService,
} from '../places/place-covers.service';

export interface RenderContext {
  actors: Map<string, UserSummaryDto>;
  trips: Map<string, { id: string; title: string; visibility: string }>;
  /** Custom spots of spot notices, by place id: its image. */
  spots: Map<string, { coverThumbUrl: string | null }>;
  /** Rows that can't be removed yet (keptNoticeIds): hidden after reports, no appeal sent. */
  kept: ReadonlySet<string>;
}

const SPOT_TYPE_SET: ReadonlySet<string> = new Set(SPOT_TYPES);

export interface RenderedText {
  title: string;
  body: string;
}

export const FALLBACK_LANGUAGE = 'en';

/** The first candidate we have translations for ("de-AT" → "de"), else English. */
export function resolveLanguage(
  ...candidates: (string | null | undefined)[]
): string {
  for (const candidate of candidates) {
    const base = candidate?.toLowerCase().split(/[-_]/)[0];
    if (base && (SUPPORTED_LANGUAGES as readonly string[]).includes(base)) {
      return base;
    }
  }
  return FALLBACK_LANGUAGE;
}

/**
 * Turns notification rows into localized text and deep links; the same text
 * goes into the push and the in-app list (keys push.<type>.* in i18n).
 */
@Injectable()
export class NotificationRenderer {
  constructor(
    private readonly i18n: I18nService,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
    private readonly covers: PlaceCoversService,
  ) {}

  async context(rows: Notification[]): Promise<RenderContext> {
    const actorIds = new Set<string>();
    const tripIds = new Set<string>();
    const spotIds = new Set<string>();
    for (const row of rows) {
      for (const id of shownActorIds(row)) actorIds.add(id);
      if (row.tripId) tripIds.add(row.tripId);
      if (row.placeId && SPOT_TYPE_SET.has(row.type)) spotIds.add(row.placeId);
    }
    // Every row is the same person's: the spot's image as its maker sees it on the map.
    const recipientId = rows[0]?.recipientId;
    const [actors, trips, spots, covers, kept] = await Promise.all([
      actorIds.size
        ? this.prisma.user.findMany({
            where: { id: { in: [...actorIds] } },
            select: USER_SUMMARY_SELECT,
          })
        : [],
      tripIds.size
        ? this.prisma.trip.findMany({
            where: { id: { in: [...tripIds] } },
            select: { id: true, title: true, visibility: true },
          })
        : [],
      spotIds.size
        ? this.prisma.place.findMany({
            where: { id: { in: [...spotIds] } },
            select: { id: true },
          })
        : [],
      spotIds.size && recipientId
        ? this.covers.coversOf(recipientId, [...spotIds])
        : new Map<string, PlaceCover>(),
      keptNoticeIds(this.prisma, rows),
    ]);
    return {
      actors: new Map(
        actors.map((user) => [user.id, toUserSummary(user, this.storage)]),
      ),
      trips: new Map(trips.map((trip) => [trip.id, trip])),
      spots: new Map(
        spots.map((spot) => [
          spot.id,
          {
            coverThumbUrl: covers.get(spot.id)?.thumbUrl ?? null,
          },
        ]),
      ),
      kept,
    };
  }

  text(row: Notification, context: RenderContext, lang: string): RenderedText {
    const actor = row.actorId ? context.actors.get(row.actorId) : undefined;
    const trip = row.tripId ? context.trips.get(row.tripId) : undefined;
    const args = {
      actor:
        actor?.displayName ??
        actor?.username ??
        this.t('push.someone', lang, {}),
      trip: trip?.title ?? '',
      count: row.count,
    };
    switch (row.type) {
      case 'comment_on_marker':
      case 'comment_reply':
      case 'comment_mention': {
        const payload = row.payload as unknown as CommentPayload;
        const people = this.people(row, context, lang);
        return {
          title: this.t(`push.${row.type}.${people.variant}`, lang, {
            ...args,
            ...people.args,
            marker: payload.markerName,
          }),
          // A deleted comment's grey line has no text (Shahin, 2026-12-01).
          body: payload.excerpt
            ? this.t(`push.${row.type}.body`, lang, {
                excerpt: payload.excerpt,
              })
            : this.t('push.comment_deleted', lang, {}),
        };
      }
      // Added to a public trip without asking: it says what public means (Shahin, 2026-12-03).
      case 'added_to_trip':
        return {
          title: this.t('push.added_to_trip.title', lang, args),
          body: this.t(
            `push.added_to_trip.${trip?.visibility === 'public' ? 'body_public' : 'body'}`,
            lang,
            args,
          ),
        };
      case 'trip_made_public':
        return {
          title: this.t('push.trip_made_public.title', lang, args),
          body: this.t('push.trip_made_public.body', lang, args),
        };
      // Joined a public trip: the accept says what public means, in place of a note on the map (Shahin, 2026-12-06).
      case 'join_accepted':
        return {
          title: this.t('push.join_accepted.title', lang, args),
          body: this.t(
            `push.join_accepted.${trip?.visibility === 'public' ? 'body_public' : 'body'}`,
            lang,
            args,
          ),
        };
      case 'trip_changed_by_collaborator': {
        const payload = row.payload as unknown as TripChangesPayload;
        const kinds = Object.keys(payload.kinds);
        const variant =
          payload.actorIds.length > 1
            ? 'many_actors'
            : kinds.length === 1 && kinds[0] === 'place_added'
              ? 'places_added'
              : 'one_actor';
        return {
          title: this.t('push.trip_changed_by_collaborator.title', lang, args),
          body: this.t(
            `push.trip_changed_by_collaborator.${variant}`,
            lang,
            args,
          ),
        };
      }
      case 'join_requested':
        return {
          title: this.t('push.join_requested.title', lang, args),
          body: this.t('push.join_requested.body', lang, args),
        };
      case 'likes_grouped': {
        const payload = row.payload as unknown as LikesPayload;
        // One entry per item since 2026-11-07: the latest liker and how many others.
        if (payload.targetType && (row.count === 1 || row.groupKey)) {
          const item = {
            ...args,
            count: row.count - 1,
            marker: payload.markerName ?? '',
            excerpt: payload.excerpt ?? '',
          };
          const key = `push.liked.${payload.targetType}`;
          return {
            title: this.t(
              `${key}.${row.count > 1 ? 'title_others' : 'title'}`,
              lang,
              item,
            ),
            // A photo in a place's gallery has no trip.
            body: this.t(
              `${key}.${payload.targetType === 'photo' && !trip ? 'body_place' : 'body'}`,
              lang,
              item,
            ),
          };
        }
        // Rows from before 2026-11-01, and old grouped summaries.
        const inTrip = payload.tripIds.length === 1 && trip !== undefined;
        return {
          title: this.t('push.likes_grouped.title', lang, args),
          body: this.t(
            `push.likes_grouped.${inTrip ? 'in_trip' : 'anywhere'}`,
            lang,
            args,
          ),
        };
      }
      case 'followed': {
        const people = this.people(row, context, lang);
        return {
          title: this.t(`push.followed.${people.variant}`, lang, {
            ...args,
            ...people.args,
          }),
          body: this.t('push.followed.body', lang, args),
        };
      }
      case 'became_friends':
        return {
          title: this.t('push.became_friends.title', lang, args),
          body: this.t('push.became_friends.body', lang, args),
        };
      case 'trip_saved': {
        const people = this.people(row, context, lang);
        return {
          title: this.t(`push.trip_saved.${people.variant}`, lang, {
            ...args,
            ...people.args,
          }),
          body: this.t('push.trip_saved.body', lang, args),
        };
      }
      case 'place_hot': {
        const payload = row.payload as unknown as PlaceHotPayload;
        // Rows from before 2026-11-07 were written once per milestone.
        const hot = {
          ...args,
          place: payload.placeName,
          count: Math.max(row.count, payload.milestone ?? 0),
        };
        return {
          title: this.t('push.place_hot.title', lang, hot),
          body: this.t('push.place_hot.body', lang, hot),
        };
      }
      case 'join_declined':
      case 'removed_from_trip': {
        const payload = row.payload as unknown as MembershipPayload;
        const ended = { ...args, trip: payload.tripTitle };
        return {
          title: this.t(`push.${row.type}.title`, lang, ended),
          body: this.t(`push.${row.type}.body`, lang, ended),
        };
      }
      case 'spot_on_map':
      case 'spot_noticed':
      case 'spot_almost_hot':
      case 'spot_hot':
      case 'spot_days_over':
      case 'spot_hidden': {
        const payload = row.payload as unknown as SpotPayload;
        // The days a new spot has on Spotlight are said here and in the app's Put on Spotlight dialog only (Shahin, 2026-12-17).
        const spot = {
          ...args,
          place: payload.placeName,
          days: this.config.get('APP_SPOT_TRIAL_DAYS', { infer: true }),
        };
        return {
          title: this.t(`push.${row.type}.title`, lang, spot),
          body: this.t(`push.${row.type}.body`, lang, spot),
        };
      }
      case 'trust_star': {
        const payload = row.payload as unknown as TrustStarPayload;
        // Paused names what was reported: my spot, my photo, or neither (an admin's strike on the account).
        const item =
          payload.change !== 'paused'
            ? ''
            : payload.placeId
              ? '_place'
              : payload.markerId
                ? '_stop'
                : payload.tripId
                  ? '_trip'
                  : payload.photoId
                    ? '_photo'
                    : '';
        return {
          title: this.t(`push.trust_star.title_${payload.change}`, lang, args),
          body: this.t(`push.trust_star.body_${payload.change}${item}`, lang, {
            ...args,
            place: payload.placeName ?? '',
            trip: payload.tripTitle ?? '',
            stop: payload.stopName ?? '',
          }),
        };
      }
      case 'content_hidden': {
        const payload = row.payload as unknown as ContentHiddenPayload;
        const item =
          payload.targetType === 'marker' ? 'stop' : payload.targetType;
        return {
          title: this.t(`push.content_hidden.title_${item}`, lang, args),
          body: this.t(`push.content_hidden.body_${item}`, lang, {
            ...args,
            name: payload.name ?? '',
          }),
        };
      }
      case 'appeal_decided': {
        const payload = row.payload as unknown as AppealPayload;
        const item =
          payload.targetType === 'marker'
            ? 'stop'
            : payload.targetType === 'place' ||
                payload.targetType === 'user' ||
                payload.targetType === 'trip' ||
                payload.targetType === 'comment'
              ? payload.targetType
              : 'photo';
        return {
          title: this.t(
            `push.appeal_decided.title_${payload.status}`,
            lang,
            args,
          ),
          body: this.t(`push.appeal_decided.${item}_${payload.status}`, lang, {
            ...args,
            place: payload.placeName ?? '',
            trip: payload.tripTitle ?? '',
            stop: payload.stopName ?? '',
          }),
        };
      }
    }
  }

  /**
   * Where a tap opens (client 04-realtime-and-push.md, Deep links): a stop's
   * comments sheet for comments and comment likes (`markers/{id}/comments`),
   * the stop when the notification is about one (`markers/{id}`), a trip's
   * Members sheet for join requests, the profile for a follow (my Followers
   * for several, `me/followers`), the spot map for flames on a spot
   * (`places/{id}`), else the trip.
   */
  deepLink(row: Notification, context: RenderContext): string {
    const aboutComments =
      (COMMENT_TYPES as readonly string[]).includes(row.type) ||
      (row.type === 'likes_grouped' &&
        (row.payload as Partial<LikesPayload>).targetType === 'comment');
    if (aboutComments && row.markerId) {
      return `pindover://markers/${row.markerId}/comments`;
    }
    // A spot's comments on Spotlight (Two worlds, 2026-12-13).
    if (aboutComments && row.placeId) {
      return `pindover://places/${row.placeId}/comments`;
    }
    switch (row.type) {
      case 'followed':
      case 'became_friends':
      // The star screen (Shahin 2026-12-13); paused opens what was reported, where its Appeal is.
      case 'trust_star': {
        const star = row.payload as unknown as TrustStarPayload;
        if (row.type === 'trust_star') {
          if (star.change === 'paused') {
            if (star.placeId) return `pindover://places/${star.placeId}`;
            if (star.markerId) return `pindover://markers/${star.markerId}`;
            if (star.tripId) return `pindover://trips/${star.tripId}`;
            if (star.photoId) return `pindover://me/photos/${star.photoId}`;
          }
          return 'pindover://me/star';
        }
        if (row.type === 'followed' && shownActorIds(row).length > 1) {
          return 'pindover://me/followers';
        }
        const actor = row.actorId ? context.actors.get(row.actorId) : undefined;
        return actor
          ? `pindover://users/${actor.username}`
          : 'pindover://notifications';
      }
      case 'join_requested':
        return row.tripId
          ? `pindover://trips/${row.tripId}/members`
          : 'pindover://notifications';
      // The trip is public (a join request): open it to see why, or ask elsewhere.
      case 'join_declined':
        return `pindover://trips/${(row.payload as unknown as MembershipPayload).tripId}`;
      case 'removed_from_trip':
        return 'pindover://notifications';
      // The spot's own map (Shahin, 2026-11-23), not the creator's stop.
      case 'place_hot':
        return `pindover://places/${(row.payload as unknown as PlaceHotPayload).placeId}`;
      // A spot's notices open its pin on the spot's map, also when hidden (its maker sees why there).
      case 'spot_on_map':
      case 'spot_noticed':
      case 'spot_almost_hot':
      case 'spot_hot':
      case 'spot_days_over':
      case 'spot_hidden':
        return `pindover://places/${(row.payload as unknown as SpotPayload).placeId}`;
      // My hidden photo opens in my Photos, a trip or stop on its map: each with why and Appeal.
      case 'content_hidden': {
        const payload = row.payload as unknown as ContentHiddenPayload;
        if (payload.targetType === 'photo') {
          return `pindover://me/photos/${payload.targetId}`;
        }
        if (payload.targetType === 'comment') {
          if (payload.markerId) {
            return `pindover://markers/${payload.markerId}/comments`;
          }
          return payload.placeId
            ? `pindover://places/${payload.placeId}/comments`
            : 'pindover://notifications';
        }
        return payload.targetType === 'marker'
          ? `pindover://markers/${payload.targetId}`
          : `pindover://trips/${payload.targetId}`;
      }
      case 'appeal_decided': {
        const payload = row.payload as unknown as AppealPayload;
        if (payload.targetType === 'place') {
          return `pindover://places/${payload.targetId}`;
        }
        if (payload.targetType === 'marker') {
          return `pindover://markers/${payload.targetId}`;
        }
        if (payload.targetType === 'comment' && payload.markerId) {
          return `pindover://markers/${payload.markerId}/comments`;
        }
        if (payload.targetType === 'comment' && payload.placeId) {
          return `pindover://places/${payload.placeId}/comments`;
        }
        return payload.targetType === 'trip'
          ? `pindover://trips/${payload.targetId}`
          : 'pindover://notifications';
      }
      default:
        if (row.markerId) return `pindover://markers/${row.markerId}`;
        return row.tripId
          ? `pindover://trips/${row.tripId}`
          : 'pindover://notifications';
    }
  }

  /**
   * Who a grouped row names: one person once (`title`), one person several
   * times (`title_times`), two people (`title_two`) or more (`title_many`,
   * with how many others).
   */
  private people(
    row: Notification,
    context: RenderContext,
    lang: string,
  ): {
    variant: 'title' | 'title_times' | 'title_two' | 'title_many';
    args: Record<string, string | number>;
  } {
    const ids = (row.payload as { actorIds?: string[] } | null)?.actorIds ?? [];
    const name = (id?: string) => {
      const user = id ? context.actors.get(id) : undefined;
      return (
        user?.displayName ?? user?.username ?? this.t('push.someone', lang, {})
      );
    };
    if (ids.length > 2) {
      return { variant: 'title_many', args: { count: ids.length - 1 } };
    }
    if (ids.length === 2) {
      return { variant: 'title_two', args: { actor2: name(ids[1]) } };
    }
    return { variant: row.count > 1 ? 'title_times' : 'title', args: {} };
  }

  private t(
    key: string,
    lang: string,
    args: Record<string, string | number>,
  ): string {
    return this.i18n.t(key, { lang, args });
  }
}
