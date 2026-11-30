/** Socket.IO namespace for the app (docs/knowledge/05-realtime-and-notifications.md). */
export const REALTIME_NAMESPACE = '/v1/realtime';

export const userRoom = (userId: string): string => `user:${userId}`;
export const tripRoom = (tripId: string): string => `trip:${tripId}`;

/** Events sent to a user's own room. */
export const UserEvents = {
  TRIPS_CHANGED: 'trips.changed',
  FOLLOWS_CHANGED: 'follows.changed',
  NOTIFICATION_CREATED: 'notification.created',
  NOTIFICATIONS_CHANGED: 'notifications.changed',
  PRO_CHANGED: 'pro.changed',
  ME_CHANGED: 'me.changed',
  ACCOUNT_SUSPENDED: 'account.suspended',
  /** One of my custom spots moved on the map (`{ placeId, mapState, onMap, isNew, hotCount }`), or anything else on it changed: flames, a photo, a stop there, an edit (`{ placeId, mapState, onMap, isNew }`). */
  SPOT_CHANGED: 'spot.changed',
} as const;

/** What every realtime event carries on the wire. */
export interface RealtimeMessage<T = unknown> {
  event: string;
  tripId: string | null;
  /** Who caused it; null for system events. */
  actorId: string | null;
  at: string;
  data: T;
}
