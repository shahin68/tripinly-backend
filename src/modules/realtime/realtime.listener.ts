import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  type DomainEvent,
  type DomainEventName,
  DomainEvents,
  OnDomainEvents,
} from '../../common/events/domain-events';
import { RealtimePublisher } from './realtime.publisher';
import type { SpotChange } from '../places/spot-state.service';
import {
  PLACE_CHANGED,
  type RealtimeMessage,
  UserEvents,
} from './realtime.rooms';
import { isListed } from '../places/spot-rules';

/** Trip-room events that go out with the service's data as is. */
const PASS_THROUGH = [
  DomainEvents.DAY_CREATED,
  DomainEvents.DAY_DELETED,
  DomainEvents.MARKER_DELETED,
  DomainEvents.MARKERS_REORDERED,
  DomainEvents.MARKER_COVER_CHANGED,
  DomainEvents.PHOTO_FAILED,
  DomainEvents.PHOTO_DELETED,
  DomainEvents.COMMENT_DELETED,
  DomainEvents.COMMENT_HIDDEN,
];

/** Events whose DTO was built for the actor; likedByMe and hotByMe are reset so the payload is viewer-neutral. */
const VIEWER_NEUTRAL = {
  [DomainEvents.MARKER_CREATED]: ['marker', 'hotByMe'],
  [DomainEvents.MARKER_UPDATED]: ['marker', 'hotByMe'],
  [DomainEvents.PHOTO_PROCESSING]: ['photo', 'likedByMe'],
  [DomainEvents.PHOTO_READY]: ['photo', 'likedByMe'],
} as const;

/** A like.count_changed (`targetType`, `targetId`, `count`) or a place.hot_changed (`placeId`, `hotCount`). */
type CountData =
  | { targetType: string; targetId: string; count: number }
  | { placeId: string; hotCount: number };

/**
 * Maps domain events to Socket.IO rooms (the realtime-event skill). Runs in the
 * api and the worker; each handles the events emitted in its own process.
 */
@Injectable()
export class RealtimeListener {
  private readonly logger = new Logger(RealtimeListener.name);

  constructor(
    private readonly publisher: RealtimePublisher,
    private readonly prisma: PrismaService,
  ) {}

  @OnDomainEvents(...PASS_THROUGH)
  onTripEvent(event: DomainEvent): Promise<void> {
    return this.safely(event, () => this.toTripOrUploader(event, event.data));
  }

  @OnDomainEvents(...(Object.keys(VIEWER_NEUTRAL) as DomainEventName[]))
  onEntityEvent(event: DomainEvent): Promise<void> {
    return this.safely(event, () => {
      const [key, mine] =
        VIEWER_NEUTRAL[event.event as keyof typeof VIEWER_NEUTRAL];
      const entity = event.data[key] as Record<string, unknown>;
      return this.toTripOrUploader(event, {
        [key]: { ...entity, [mine]: false },
      });
    });
  }

  /**
   * Place photos have no trip room: their uploader hears photo.ready and
   * photo.failed in their own room. Other trip-less events go nowhere.
   */
  private toTripOrUploader(
    event: DomainEvent<unknown>,
    data: unknown,
  ): Promise<void> {
    if (event.tripId) return this.toTrip(event, data);
    if (
      event.actorId &&
      (event.event === DomainEvents.PHOTO_READY ||
        event.event === DomainEvents.PHOTO_FAILED)
    ) {
      this.publisher.toUser(event.actorId, {
        event: event.event,
        tripId: null,
        actorId: event.actorId,
        at: event.at,
        data,
      });
    }
    return Promise.resolve();
  }

  @OnEvent(DomainEvents.COMMENT_CREATED)
  onCommentCreated(event: DomainEvent): Promise<void> {
    return this.safely(event, () =>
      this.toTrip(event, { comment: event.data.comment }),
    );
  }

  @OnEvent(DomainEvents.LIKE_COUNT_CHANGED)
  onLikeCountChanged(event: DomainEvent<CountData>): Promise<void> {
    if (event.tripId) return this.sendCount(event);
    return Promise.resolve();
  }

  /** A place's hot count shows on its stops, so it goes to every trip with a stop there. */
  @OnEvent(DomainEvents.PLACE_HOT_CHANGED)
  onPlaceHotChanged(event: DomainEvent<CountData>): Promise<void> {
    return this.sendCount(event);
  }

  /**
   * A custom spot moved on the map: every trip with a stop there hears whether
   * it is on the map and new (the pin's badges, its card line), and its maker
   * hears its state, in their user room too (Profile, Spots; the stop's ⓘ
   * details). A public map open elsewhere refreshes on its own timer.
   */
  @OnEvent(DomainEvents.PLACE_STATE_CHANGED)
  onPlaceStateChanged(event: DomainEvent<SpotChange>): Promise<void> {
    return this.safely(event, async () => {
      const { placeId, makerId, to, flames } = event.data;
      const onMap = isListed(to);
      const stops = await this.prisma.marker.findMany({
        where: { placeId, hiddenAt: null },
        select: { tripId: true },
        distinct: ['tripId'],
      });
      const shared = {
        placeId,
        onMap,
        isNew: to === 'spark',
        hotCount: to === 'hidden' ? 0 : flames,
      };
      for (const { tripId } of stops) {
        await this.toTrip({ ...event, tripId }, shared);
      }
      if (makerId) {
        this.publisher.toUser(makerId, {
          event: UserEvents.SPOT_CHANGED,
          tripId: null,
          actorId: event.actorId,
          at: event.at,
          data: { ...shared, mapState: to },
        });
      }
    });
  }

  /**
   * A place open on someone's screen (Shahin, 2026-12-13: "literally every social change on it should be live"):
   * flames, a comment, a like on one of its comments or public album photos, a photo coming or going in its public
   * album, its state or an edit. Its room hears place.changed and reloads; nobody else is told.
   */
  @OnDomainEvents(
    DomainEvents.PLACE_HOT_CHANGED,
    DomainEvents.SPOT_COMMENT_CREATED,
    DomainEvents.COMMENT_DELETED,
    DomainEvents.COMMENT_HIDDEN,
    DomainEvents.LIKE_COUNT_CHANGED,
    DomainEvents.PHOTO_READY,
    DomainEvents.PHOTO_DELETED,
    DomainEvents.PLACE_STATE_CHANGED,
    DomainEvents.SPOT_EDITED,
  )
  onPlaceOpen(event: DomainEvent): Promise<void> {
    return this.safely(event, async () => {
      const place = await this.openPlaceOf(event);
      if (!place) return;
      await this.publisher.toPlace(place.placeId, {
        event: PLACE_CHANGED,
        tripId: null,
        actorId: event.actorId,
        at: event.at,
        data: place,
      });
    });
  }

  /**
   * The place whose room hears [event], and what changed on it: `flames`, `comments` (one, or a like on one),
   * `photos` (its public album, or a like on one) or `spot` (its state or an edit).
   */
  private async openPlaceOf(
    event: DomainEvent,
  ): Promise<{ placeId: string; change: string } | null> {
    const data = event.data as {
      placeId?: string | null;
      photo?: { placeId: string | null; markerId: string | null };
      targetType?: string;
      targetId?: string;
    };
    const of = (placeId: string | null | undefined, change: string) =>
      placeId ? { placeId, change } : null;
    switch (event.event) {
      case DomainEvents.LIKE_COUNT_CHANGED: {
        if (data.targetType === 'comment' && data.targetId) {
          const comment = await this.prisma.comment.findUnique({
            where: { id: data.targetId },
            select: { placeId: true },
          });
          return of(comment?.placeId, 'comments');
        }
        if (data.targetType === 'photo' && data.targetId) {
          const photo = await this.prisma.photo.findUnique({
            where: { id: data.targetId },
            select: { placeId: true, markerId: true },
          });
          return of(photo && !photo.markerId ? photo.placeId : null, 'photos');
        }
        return null;
      }
      case DomainEvents.PHOTO_READY:
        // A public album photo has no stop; a trip photo stays in its trip room.
        return of(
          data.photo && !data.photo.markerId ? data.photo.placeId : null,
          'photos',
        );
      case DomainEvents.PHOTO_DELETED:
        return of(data.placeId, 'photos');
      case DomainEvents.PLACE_HOT_CHANGED:
        return of(data.placeId, 'flames');
      case DomainEvents.SPOT_COMMENT_CREATED:
      case DomainEvents.COMMENT_DELETED:
      case DomainEvents.COMMENT_HIDDEN:
        return of(data.placeId, 'comments');
      default:
        return of(data.placeId, 'spot');
    }
  }

  /**
   * Anything else on a custom spot its maker's Spots list shows (Shahin, 2026-11-30: live): flames, a photo (its
   * cover), a new stop there (a new spot, its trips) and an edit. Its maker hears spot.changed with where it stands, as
   * for a move, on every device of theirs; the apps reload the list once a burst settles.
   */
  @OnDomainEvents(
    DomainEvents.PLACE_HOT_CHANGED,
    DomainEvents.PHOTO_READY,
    DomainEvents.PHOTO_DELETED,
    DomainEvents.MARKER_CREATED,
    DomainEvents.SPOT_EDITED,
  )
  onSpotTouched(event: DomainEvent): Promise<void> {
    return this.safely(event, async () => {
      const data = event.data as {
        placeId?: string;
        photo?: { placeId: string | null; markerId: string | null };
        marker?: { placeId: string | null };
        markerId?: string | null;
      };
      const markerId = data.photo?.markerId ?? data.markerId ?? null;
      const placeId =
        data.placeId ??
        data.photo?.placeId ??
        data.marker?.placeId ??
        (markerId
          ? (
              await this.prisma.marker.findUnique({
                where: { id: markerId },
                select: { placeId: true },
              })
            )?.placeId
          : null);
      if (!placeId) return;
      const place = await this.prisma.place.findUnique({
        where: { id: placeId },
        select: {
          source: true,
          createdById: true,
          mapState: true,
          spotDeletedAt: true,
        },
      });
      if (
        place?.source !== 'user' ||
        !place.createdById ||
        place.spotDeletedAt
      ) {
        return;
      }
      this.publisher.toUser(place.createdById, {
        event: UserEvents.SPOT_CHANGED,
        tripId: null,
        actorId: event.actorId,
        at: event.at,
        data: {
          placeId,
          onMap: isListed(place.mapState),
          isNew: place.mapState === 'spark',
          mapState: place.mapState,
        },
      });
    });
  }

  @OnEvent(DomainEvents.TRIP_CREATED)
  onTripCreated(event: DomainEvent<{ memberIds: string[] }>): Promise<void> {
    return this.safely(event, () => {
      for (const userId of new Set([event.actorId, ...event.data.memberIds])) {
        this.tripsChanged(userId, event, 'added');
      }
      return Promise.resolve();
    });
  }

  @OnEvent(DomainEvents.TRIP_UPDATED)
  onTripUpdated(event: DomainEvent): Promise<void> {
    return this.safely(event, async () => {
      await this.toTrip(event, event.data);
      if (event.data.visibility === 'private') {
        const members = await this.prisma.tripMember.findMany({
          where: { tripId: event.tripId },
          select: { userId: true },
        });
        this.publisher.keepOnlyMembers(
          event.tripId!,
          members.map((member) => member.userId),
        );
      }
    });
  }

  @OnEvent(DomainEvents.TRIP_DELETED)
  onTripDeleted(event: DomainEvent<{ memberIds: string[] }>): Promise<void> {
    return this.safely(event, async () => {
      await this.toTrip(event, {});
      this.publisher.clearTrip(event.tripId!);
      for (const userId of event.data.memberIds) {
        this.tripsChanged(userId, event, 'removed');
      }
    });
  }

  @OnEvent(DomainEvents.MEMBER_ADDED)
  onMemberAdded(
    event: DomainEvent<{ member: { user: { id: string } } }>,
  ): Promise<void> {
    return this.safely(event, async () => {
      await this.toTrip(event, event.data);
      this.tripsChanged(event.data.member.user.id, event, 'added');
    });
  }

  @OnEvent(DomainEvents.MEMBER_REMOVED)
  onMemberRemoved(
    event: DomainEvent<{ userId: string; reason: string }>,
  ): Promise<void> {
    return this.safely(event, async () => {
      await this.toTrip(event, event.data);
      this.tripsChanged(event.data.userId, event, 'removed');
      const trip = await this.prisma.trip.findUnique({
        where: { id: event.tripId },
        select: { visibility: true },
      });
      // A former editor may keep watching a public trip, unless a block ended it.
      if (event.data.reason === 'blocked' || trip?.visibility !== 'public') {
        this.publisher.evictFromTrip(event.tripId!, [event.data.userId]);
      }
    });
  }

  @OnEvent(DomainEvents.USER_BLOCKED)
  onUserBlocked(event: DomainEvent<{ blockedId: string }>): Promise<void> {
    return this.safely(event, async () => {
      const blockerId = event.actorId;
      const { blockedId } = event.data;
      const trips = await this.prisma.trip.findMany({
        where: { ownerId: { in: [blockerId, blockedId] } },
        select: { id: true, ownerId: true },
      });
      const ownedBy = (ownerId: string) =>
        trips.filter((trip) => trip.ownerId === ownerId).map((t) => t.id);
      this.publisher.leaveTrips(blockedId, ownedBy(blockerId));
      this.publisher.leaveTrips(blockerId, ownedBy(blockedId));
    });
  }

  /** Both people's counts and lists changed, so both hear it (on every device). */
  @OnDomainEvents(DomainEvents.USER_FOLLOWED, DomainEvents.USER_UNFOLLOWED)
  onFollowChanged(event: DomainEvent<{ followeeId: string }>): Promise<void> {
    return this.safely(event, () => {
      const followerId = event.actorId;
      const { followeeId } = event.data;
      const message: RealtimeMessage = {
        event: UserEvents.FOLLOWS_CHANGED,
        tripId: null,
        actorId: followerId,
        at: event.at,
        data: {
          followerId,
          followeeId,
          following: event.event === DomainEvents.USER_FOLLOWED,
        },
      };
      this.publisher.toUser(followerId, message);
      this.publisher.toUser(followeeId, message);
      return Promise.resolve();
    });
  }

  /** Mine alone, on every device: the app clears the same dots everywhere. */
  @OnEvent(DomainEvents.NOTIFICATIONS_CHANGED)
  onNotificationsChanged(event: DomainEvent): Promise<void> {
    return this.safely(event, () => {
      this.publisher.toUser(event.actorId, {
        event: UserEvents.NOTIFICATIONS_CHANGED,
        tripId: null,
        actorId: null,
        at: event.at,
        data: event.data,
      });
      return Promise.resolve();
    });
  }

  /** My Pro, on every device of mine: the same entitlements and end everywhere at once. */
  @OnEvent(DomainEvents.PRO_CHANGED)
  onProChanged(event: DomainEvent): Promise<void> {
    return this.safely(event, () => {
      this.publisher.toUser(event.actorId, {
        event: UserEvents.PRO_CHANGED,
        tripId: null,
        actorId: null,
        at: event.at,
        data: event.data,
      });
      return Promise.resolve();
    });
  }

  /** My account changed: my other devices ask GET /me again (no data: the account isn't copied into the event). */
  @OnEvent(DomainEvents.ME_CHANGED)
  onMeChanged(event: DomainEvent): Promise<void> {
    return this.safely(event, () => {
      this.publisher.toUser(event.actorId, {
        event: UserEvents.ME_CHANGED,
        tripId: null,
        actorId: null,
        at: event.at,
        data: {},
      });
      return Promise.resolve();
    });
  }

  /**
   * Suspension or deletion: their live sockets close at once. A suspended
   * user is told first so the app can explain why.
   */
  @OnEvent(DomainEvents.ACCOUNT_CLOSED)
  onAccountClosed(
    event: DomainEvent<{ userId: string; reason: 'suspended' | 'deleted' }>,
  ): Promise<void> {
    return this.safely(event, () => {
      const { userId, reason } = event.data;
      if (reason === 'suspended') {
        this.publisher.toUser(userId, {
          event: UserEvents.ACCOUNT_SUSPENDED,
          tripId: null,
          actorId: null,
          at: event.at,
          data: {},
        });
      }
      this.publisher.disconnectUser(userId);
      return Promise.resolve();
    });
  }

  private toTrip(event: DomainEvent<unknown>, data: unknown): Promise<void> {
    return this.publisher.toTrip({
      event: event.event,
      tripId: event.tripId!,
      actorId: event.actorId,
      at: event.at,
      data,
    });
  }

  private tripsChanged(
    userId: string,
    event: DomainEvent,
    change: 'added' | 'removed',
  ): void {
    const message: RealtimeMessage = {
      event: UserEvents.TRIPS_CHANGED,
      tripId: event.tripId ?? null,
      actorId: event.actorId,
      at: event.at,
      data: { tripId: event.tripId, change },
    };
    this.publisher.toUser(userId, message);
  }

  /** Every like and hot change goes out at once, with the count after it (Shahin, 2026-11-01: likes are live). */
  private sendCount(event: DomainEvent<CountData>): Promise<void> {
    const { data } = event;
    return this.safely(event, async () => {
      if (!('placeId' in data)) {
        const { targetType, targetId, count } = data;
        return this.toTrip(event, { targetType, targetId, count });
      }
      const stops = await this.prisma.marker.findMany({
        where: { placeId: data.placeId, hiddenAt: null },
        select: { tripId: true },
        distinct: ['tripId'],
      });
      for (const { tripId } of stops) {
        await this.toTrip({ ...event, tripId }, data);
      }
    });
  }

  private async safely(
    event: DomainEvent<unknown>,
    send: () => Promise<void>,
  ): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.logger.warn(
        `Realtime ${event.event} not delivered: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
