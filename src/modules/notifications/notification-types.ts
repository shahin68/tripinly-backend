import { createHash } from 'node:crypto';
import type {
  AppealStatus,
  NotificationSettings,
  NotificationType,
  ReportReason,
  ReportTargetType,
} from '../../generated/prisma/client';

export const NOTIFICATION_TYPES = [
  'comment_on_marker',
  'added_to_trip',
  'trip_changed_by_collaborator',
  'likes_grouped',
  'join_requested',
  'followed',
  'became_friends',
  'join_accepted',
  'trip_saved',
  'place_hot',
  'comment_reply',
  'comment_mention',
  'join_declined',
  'removed_from_trip',
  'spot_on_map',
  'spot_noticed',
  'spot_almost_hot',
  'spot_hot',
  'spot_days_over',
  'spot_hidden',
  'appeal_decided',
  'trip_made_public',
  'trust_star',
  'content_hidden',
] as const satisfies readonly NotificationType[];

/**
 * A custom spot's notices to its maker (02-domain-rules.md, "Custom spots on
 * the map"): one center row per spot that each notice replaces.
 */
export const SPOT_TYPES = [
  'spot_on_map',
  'spot_noticed',
  'spot_almost_hot',
  'spot_hot',
  'spot_days_over',
  'spot_hidden',
] as const satisfies readonly NotificationType[];
export type SpotNoticeType = (typeof SPOT_TYPES)[number];

/** Spot notices that push (once per spot per APP_SPOT_PUSH_COOLDOWN_DAYS); the rest are center only. */
export const SPOT_PUSHED: ReadonlySet<NotificationType> = new Set([
  'spot_almost_hot',
  'spot_hot',
  'spot_days_over',
]);

/** A new comment on a stop, a reply, or a mention in either: payload CommentPayload. */
export const COMMENT_TYPES = [
  'comment_on_marker',
  'comment_reply',
  'comment_mention',
] as const satisfies readonly NotificationType[];

/**
 * The phone's channel for each push switch: on Android a notification channel
 * of its own (the app creates one per switch, so the system settings list the
 * same six as the app), on iOS the thread its pushes stack in. Stable ids: the
 * app keys its channels by them.
 */
export const CHANNEL_FOR_SETTING = {
  commentOnMarker: 'comments',
  likesGrouped: 'likes',
  tripChangedByCollaborator: 'trip_changes',
  addedToTrip: 'added_to_trips',
  joinRequested: 'join_requests',
  newFollowers: 'followers',
} as const satisfies Record<
  keyof Omit<NotificationSettings, 'userId' | 'updatedAt'>,
  string
>;

export type PushChannel =
  (typeof CHANNEL_FOR_SETTING)[keyof typeof CHANNEL_FOR_SETTING];

/** The channel a notification type's push goes to (its switch's). */
export function channelFor(type: NotificationType): PushChannel {
  return CHANNEL_FOR_SETTING[SETTING_FOR_TYPE[type]];
}

/**
 * The per-type push switch in notification_settings: each switch turns off
 * its whole group (Comments covers replies and mentions; Likes covers flames
 * and saves; New followers covers friends; Added to trips covers accepted
 * join requests).
 */
export const SETTING_FOR_TYPE = {
  comment_on_marker: 'commentOnMarker',
  added_to_trip: 'addedToTrip',
  trip_changed_by_collaborator: 'tripChangedByCollaborator',
  likes_grouped: 'likesGrouped',
  join_requested: 'joinRequested',
  followed: 'newFollowers',
  became_friends: 'newFollowers',
  join_accepted: 'addedToTrip',
  trip_saved: 'likesGrouped',
  place_hot: 'likesGrouped',
  comment_reply: 'commentOnMarker',
  comment_mention: 'commentOnMarker',
  join_declined: 'addedToTrip',
  removed_from_trip: 'addedToTrip',
  // A spot's notices are about its flames.
  spot_on_map: 'likesGrouped',
  spot_noticed: 'likesGrouped',
  spot_almost_hot: 'likesGrouped',
  spot_hot: 'likesGrouped',
  spot_days_over: 'likesGrouped',
  spot_hidden: 'likesGrouped',
  appeal_decided: 'likesGrouped',
  // Told like being added: it's about the trips I'm in.
  trip_made_public: 'addedToTrip',
  // The star is others confirming my work, like flames and likes.
  trust_star: 'likesGrouped',
  // Told like a hidden spot.
  content_hidden: 'likesGrouped',
} as const satisfies Record<
  NotificationType,
  keyof Omit<NotificationSettings, 'userId' | 'updatedAt'>
>;

/** Collaborator changes that count toward trip_changed_by_collaborator. */
export const TRIP_CHANGE_KINDS = [
  'trip_updated',
  'day_added',
  'day_deleted',
  'place_added',
  'place_updated',
  'place_deleted',
  'places_reordered',
  'photo_added',
] as const;
export type TripChangeKind = (typeof TRIP_CHANGE_KINDS)[number];

export const COMMENT_EXCERPT_LENGTH = 80;

/** Payloads stored in notifications.payload, per type. */
export interface CommentPayload {
  /** The latest comment; its text is [excerpt]. */
  commentId: string;
  markerName: string;
  excerpt: string;
  /** A group's comments, oldest first (since 2026-11-07; single rows have only commentId). */
  commentIds?: string[];
}

export interface TripChangesPayload {
  actorIds: string[];
  kinds: Partial<Record<TripChangeKind, number>>;
}

export interface LikesPayload {
  likerIds: string[];
  tripIds: string[];
  /** What was liked; absent on rows from before 2026-11-01 ("liked your post"). */
  targetType?: 'trip' | 'photo' | 'comment';
  /** The photo's or comment's stop name. */
  markerName?: string;
  /** The liked comment's text, shortened. */
  excerpt?: string;
  /** The highest APP_NOTIFICATION_MILESTONES count already pushed. */
  milestone?: number;
}

export interface PlaceHotPayload {
  placeId: string;
  placeName: string;
  /** The highest APP_NOTIFICATION_MILESTONES count already pushed. */
  milestone?: number;
}

/** A custom spot's notice (SPOT_TYPES); the row's placeId is the spot. */
export interface SpotPayload {
  placeId: string;
  placeName: string;
  /** spot_hidden: why. */
  reason?: ReportReason;
}

/** appeal_decided: what was appealed and the answer (center only). */
export interface AppealPayload {
  appealId: string;
  targetType: ReportTargetType;
  targetId: string;
  status: Exclude<AppealStatus, 'open'>;
  /** The spot's name, for a spot. */
  placeName?: string;
  /** The trip's name, for a trip. */
  tripTitle?: string;
  /** The stop's name, for a stop. */
  stopName?: string;
  /** A comment's stop, or its spot: a tap opens its comments. */
  markerId?: string;
  placeId?: string;
}

/** What a content_hidden notice is about: my photo, trip, stop or comment (a spot has spot_hidden). */
export const HIDDEN_CONTENT_TYPES = [
  'photo',
  'trip',
  'marker',
  'comment',
] as const;
export type HiddenContentType = (typeof HIDDEN_CONTENT_TYPES)[number];

/**
 * content_hidden: my photo, trip, stop or comment hidden after reports, why (kept for admins and history, never shown:
 * Shahin 2026-12-18), and its name (a trip's title, a stop's name; for a comment, the stop or spot it is on).
 */
export interface ContentHiddenPayload {
  targetType: HiddenContentType;
  targetId: string;
  reason: ReportReason;
  name?: string;
  /** A comment's stop, or its spot on Spotlight: a tap opens its comments. */
  markerId?: string;
  placeId?: string;
}

/** trust_star: my star was earned, paused by a strike, or is back (the row's actor is me, so it shows my star). */
export const TRUST_STAR_CHANGES = ['earned', 'paused', 'back'] as const;

export interface TrustStarPayload {
  change: (typeof TRUST_STAR_CHANGES)[number];
  /**
   * paused: what was reported and hidden (Shahin, 2026-12-13: "It should point exactly to the reported item"), from its
   * strike: my spot (with its name), my photo or my trip (with its name). None for a strike an admin gave the account
   * itself.
   */
  placeId?: string;
  placeName?: string;
  photoId?: string;
  tripId?: string;
  tripTitle?: string;
  markerId?: string;
  stopName?: string;
}

/**
 * join_declined and removed_from_trip: the trip is named here, not in
 * tripId, so the entry stays (and pushes) after access to it is gone.
 */
export interface MembershipPayload {
  tripId: string;
  tripTitle: string;
}

/**
 * Every grouped row's people, latest first (since 2026-11-07; the row's actorId
 * is the first). The center shows up to [SHOWN_ACTORS] of them.
 */
export interface GroupPayload {
  actorIds?: string[];
}

export const SHOWN_ACTORS = 3;

/** Up to [SHOWN_ACTORS] people of a row, latest first. */
export function shownActorIds(row: {
  actorId: string | null;
  payload: unknown;
}): string[] {
  const ids = (row.payload as GroupPayload | null)?.actorIds;
  return (ids?.length ? ids : row.actorId ? [row.actorId] : []).slice(
    0,
    SHOWN_ACTORS,
  );
}

export type NotificationPayload =
  | CommentPayload
  | TripChangesPayload
  | LikesPayload
  | PlaceHotPayload
  | MembershipPayload
  | SpotPayload
  | AppealPayload
  | TrustStarPayload
  | Record<string, never>;

/**
 * The count to push for: one of [milestones] that is above the one already
 * pushed. Likes and flames in between show only in the notification center.
 */
export function milestoneReached(
  count: number,
  milestones: readonly number[],
  pushed = 0,
): number | undefined {
  return milestones.includes(count) && count > pushed ? count : undefined;
}

/** Friend pushes: at most one per pair per day, so toggling can't spam (a follow pushes once per pair ever). */
export const FOLLOW_REPEAT_SECONDS = 24 * 60 * 60;

export function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= COMMENT_EXCERPT_LENGTH
    ? flat
    : `${flat.slice(0, COMMENT_EXCERPT_LENGTH - 1).trimEnd()}…`;
}

/**
 * About a stop's comments: a new comment or reply, a mention, or a like on a
 * comment. Their "new" mark clears once the stop's comments are seen; the rest
 * clear when the stop opens.
 */
export function isAboutComments(row: {
  type: string;
  payload: unknown;
}): boolean {
  return (
    (COMMENT_TYPES as readonly string[]).includes(row.type) ||
    (row.type === 'likes_grouped' &&
      (row.payload as Partial<LikesPayload> | null)?.targetType === 'comment')
  );
}

/**
 * Where a stop's news is seen, so its "new" mark clears there (Shahin,
 * 2026-11-13): comments in its comments, photos (a photo added or liked) in
 * its photos, flames (no mark, a one-off flicker of the flame) when the stop
 * opens, the rest when the stop opens.
 */
export const NEWS_KINDS = ['comments', 'photos', 'hot', 'other'] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];

export function newsKind(row: { type: string; payload: unknown }): NewsKind {
  if (isAboutComments(row)) return 'comments';
  if (
    row.type === 'place_hot' ||
    (SPOT_TYPES as readonly string[]).includes(row.type)
  )
    return 'hot';
  const payload = row.payload as
    (Partial<LikesPayload> & Partial<TripChangesPayload>) | null;
  if (row.type === 'likes_grouped' && payload?.targetType === 'photo')
    return 'photos';
  if (
    row.type === 'trip_changed_by_collaborator' &&
    payload?.kinds?.photo_added
  )
    return 'photos';
  return 'other';
}

/**
 * A grouped row's pushes replace each other on the phone ("Anna and 3 others
 * liked your photo" over "Anna liked your photo"): their group key, hashed to
 * fit Apple's 64-character collapse id. A single notification replaces nothing.
 */
export function replaceKeyFor(row: {
  id: string;
  groupKey: string | null;
}): string {
  if (!row.groupKey) return row.id;
  return createHash('sha256').update(row.groupKey).digest('hex').slice(0, 32);
}
