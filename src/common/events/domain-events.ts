import { applyDecorators } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

/**
 * Domain events emitted by services after their transaction commits. Realtime
 * and notification modules subscribe; services never call gateways directly.
 * Event names and payloads follow docs/knowledge/05-realtime-and-notifications.md.
 */
export const DomainEvents = {
  TRIP_CREATED: 'trip.created',
  TRIP_UPDATED: 'trip.updated',
  TRIP_DELETED: 'trip.deleted',
  /** Someone asked to join a trip; data `{ requestId, ownerId }`. For the owner's notification, not the trip room. */
  JOIN_REQUESTED: 'join_request.created',
  /** The owner declined a join request; data `{ userId }` (who asked). For their notification, not the trip room. */
  JOIN_DECLINED: 'join_request.declined',
  /** Someone saved another person's public trip (the owner hears about it). */
  TRIP_SAVED: 'trip.saved',
  DAY_CREATED: 'day.created',
  DAY_DELETED: 'day.deleted',
  MARKER_CREATED: 'marker.created',
  MARKER_UPDATED: 'marker.updated',
  MARKER_DELETED: 'marker.deleted',
  MARKERS_REORDERED: 'markers.reordered',
  MARKER_COVER_CHANGED: 'marker.cover_changed',
  PHOTO_PROCESSING: 'photo.processing',
  PHOTO_READY: 'photo.ready',
  PHOTO_FAILED: 'photo.failed',
  PHOTO_DELETED: 'photo.deleted',
  COMMENT_CREATED: 'comment.created',
  COMMENT_DELETED: 'comment.deleted',
  /**
   * A comment hidden after reports or brought back (Shahin, 2026-12-18); data `{ commentId, markerId, placeId, hidden,
   * commentCount }`. Its trip room (or its open spot) reloads its comments.
   */
  COMMENT_HIDDEN: 'comment.hidden',
  /** A comment on a spot on Spotlight (Two worlds, 2026-12-13): no trip room, only notices. */
  SPOT_COMMENT_CREATED: 'spot_comment.created',
  /** Any like or unlike; realtime sends it at once (see 05-realtime). */
  LIKE_COUNT_CHANGED: 'like.count_changed',
  /** A place marked or unmarked hot; realtime sends it at once (see 05-realtime). */
  PLACE_HOT_CHANGED: 'place.hot_changed',
  /**
   * A custom spot moved on the public map (new, hot, public, private,
   * hidden, or deleted); data SpotChange. Realtime sends it to every trip with
   * a stop there and to its maker; notifications tell the maker.
   */
  PLACE_STATE_CHANGED: 'place.state_changed',
  /** Its maker edited a custom spot (name, kind, description); data `{ placeId }`. Realtime tells the maker's devices. */
  SPOT_EDITED: 'spot.edited',
  /** An appeal was answered (upheld or restored); data `{ appealId }`. Notifications tell whoever sent it. */
  APPEAL_DECIDED: 'appeal.decided',
  /** Someone's trust star was earned, paused or is back; data TrustChange. Notifications tell them. */
  TRUST_CHANGED: 'trust.changed',
  /** My photo, trip, stop or comment was hidden after reports; data ContentHidden. Notifications tell its owner. */
  CONTENT_HIDDEN: 'content.hidden',
  MEMBER_ADDED: 'member.added',
  MEMBER_REMOVED: 'member.removed',
  USER_BLOCKED: 'user.blocked',
  /** Someone followed a user; data `{ followeeId }`. Not a trip event; no push yet. */
  USER_FOLLOWED: 'user.followed',
  /** Someone stopped following a user; data `{ followeeId }`. Not a trip event. */
  USER_UNFOLLOWED: 'user.unfollowed',
  /**
   * My notifications were read, removed or seen somewhere; data
   * NotificationsChange. Sent to my own room so every screen and device drops
   * the same dots (2026-11-07).
   */
  NOTIFICATIONS_CHANGED: 'notifications.changed',
  /**
   * My Pindover Pro changed (purchase, renewal, expiry, refund, restore …);
   * data ProStatusDto. Sent to my own room so every device has the same Pro
   * at once (2026-11-21).
   */
  PRO_CHANGED: 'pro.changed',
  /**
   * My own account (GET /me) changed: profile, username, photo, consents or
   * onboarding; data `{}`. Sent to my own room so my other devices ask GET /me
   * again instead of waiting for the next start (2026-11-22). Pro has its own.
   */
  ME_CHANGED: 'me.changed',
  /** A user was suspended or started account deletion; data `{ userId, reason }`. Not a trip event. */
  ACCOUNT_CLOSED: 'account.closed',
} as const;

export type DomainEventName = (typeof DomainEvents)[keyof typeof DomainEvents];

export interface DomainEvent<T = Record<string, unknown>> {
  event: DomainEventName;
  tripId?: string;
  actorId: string;
  at: string;
  data: T;
}

export function domainEvent<T>(
  event: DomainEventName,
  actorId: string,
  data: T,
  tripId?: string,
): DomainEvent<T> {
  return { event, tripId, actorId, at: new Date().toISOString(), data };
}

/**
 * Listens to several domain events with one handler. (An array passed to
 * @OnEvent is an EventEmitter2 namespace path, not a list of events.)
 */
export function OnDomainEvents(
  ...events: readonly DomainEventName[]
): MethodDecorator {
  return applyDecorators(...events.map((event) => OnEvent(event)));
}
