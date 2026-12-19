import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Env } from '../../common/config/env';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { withClientIds } from '../../common/errors/id-conflict';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type { Prisma } from '../../generated/prisma/client';
import { BlocksService } from '../moderation/blocks.service';
import { myHiddenStops } from '../moderation/hidden-info';
import { takeDownComments } from '../social/comment-deletion';
import { closeReportsOnMissingTargets } from '../moderation/report-targets';
import { PhotoJobsService } from '../photos/photos.queue';
import { PopularityService } from '../places/popularity.service';
import { likedAmong } from '../social/liked';
import {
  PlaceMatchingService,
  type PlaceInput,
} from '../places/place-matching.service';
import { PlaceCoversService } from '../places/place-covers.service';
import { PlacesService } from '../places/places.service';
import { SpotStateService } from '../places/spot-state.service';
import { isListed } from '../places/spot-rules';
import { CUSTOM_SPOT, OTHERS_CONTRIBUTED } from '../places/spot-sql';
import { refreshStopCovers, takeOffTrip } from '../photos/stop-covers';
import {
  deletePhotosGoingWithSpots,
  releaseUserPlaces,
} from '../places/user-places';
import { recountLikes } from '../social/counters.service';
import { TripAccessService } from '../trips/trip-access.service';
import { limitReached, lockTrip } from '../trips/trips.service';
import {
  coverPeople,
  type CopyMarkerDto,
  type CreateMarkerDto,
  MARKER_INCLUDE,
  type MarkerDto,
  type MarkerWithCreator,
  toMarkerDto,
  type UpdateMarkerDto,
} from './markers.dto';
import { assertConfirmedIfShared, mayDeleteStop } from './stop-deletion';

type Tx = Prisma.TransactionClient;

/**
 * Markers on trip days. Positions are 0-based and contiguous per day; every
 * change runs under the trip lock so concurrent edits can't leave gaps.
 */
@Injectable()
export class MarkersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly places: PlaceMatchingService,
    private readonly placeLookup: PlacesService,
    private readonly blocks: BlocksService,
    private readonly events: EventEmitter2,
    private readonly storage: StorageService,
    private readonly photoJobs: PhotoJobsService,
    private readonly covers: PlaceCoversService,
    private readonly spotState: SpotStateService,
    private readonly config: ConfigService<Env, true>,
    private readonly popularity: PopularityService,
  ) {}

  /** Most stops in one day, for everyone (APP_TRIP_MAX_STOPS_PER_DAY). */
  private get maxStopsPerDay(): number {
    return this.config.get('APP_TRIP_MAX_STOPS_PER_DAY', { infer: true });
  }

  async create(
    userId: string,
    dayId: string,
    input: CreateMarkerDto,
    lang: string,
  ): Promise<MarkerDto> {
    const { trip } = await this.access.assertForDay(
      userId,
      dayId,
      'edit_content',
    );
    // A point with no name is named after what's there, before the trip lock.
    const placeInput =
      input.location && input.name === undefined && !input.placeId
        ? await this.placeLookup.placeAt(
            input.location.lat,
            input.location.lng,
            lang,
          )
        : toPlaceInput(input);
    // A spot made in a trip is a trip spot, private and only in its trips (Two worlds, 2026-12-13): no
    // similar-spot check and no share limits; Put on Spotlight (POST /places/{id}/publish) runs them.
    const maxDescription = this.config.get('APP_SPOT_DESCRIPTION_MAX_CHARS', {
      infer: true,
    });
    if (input.description && input.description.length > maxDescription) {
      throw AppException.validation({ description: ['tooLong'] });
    }
    const marker = await withClientIds(input.id !== undefined, () =>
      this.prisma.$transaction(async (tx) => {
        await lockTrip(tx, trip.id);
        await assertDayInTrip(tx, dayId, trip.id);
        const count = await tx.marker.count({ where: { dayId } });
        if (count >= this.maxStopsPerDay) {
          throw limitReached('markers', this.maxStopsPerDay);
        }
        const place = await this.places.match(tx, placeInput, userId);
        if (place.created && input.description) {
          await tx.place.update({
            where: { id: place.id },
            data: { description: input.description },
          });
        }
        const position = Math.min(input.position ?? count, count);
        await tx.marker.updateMany({
          where: { dayId, position: { gte: position } },
          data: { position: { increment: 1 } },
        });
        const created = await tx.marker.create({
          data: {
            id: input.id,
            dayId,
            tripId: trip.id,
            placeId: place.id,
            name: input.name ?? place.name,
            lat: input.location?.lat ?? place.lat,
            lng: input.location?.lng ?? place.lng,
            time: input.time ?? null,
            position,
            createdById: userId,
          },
          include: MARKER_INCLUDE,
        });
        // A user-made place's likes count once a public trip has it.
        await this.popularity.recompute(tx, [place.id]);
        await touchTrip(tx, trip.id);
        return created;
      }),
    );

    this.events.emit(
      DomainEvents.MARKER_CREATED,
      domainEvent(
        DomainEvents.MARKER_CREATED,
        userId,
        { marker: toMarkerDto(marker, this.storage) },
        trip.id,
      ),
    );

    return this.toVisibleDto(userId, marker);
  }

  async get(userId: string, markerId: string): Promise<MarkerDto> {
    await this.access.assertForMarker(userId, markerId, 'view');
    const marker = await this.prisma.marker.findUniqueOrThrow({
      where: { id: markerId },
      include: MARKER_INCLUDE,
    });
    return this.toVisibleDto(userId, marker);
  }

  async update(
    userId: string,
    markerId: string,
    input: UpdateMarkerDto,
  ): Promise<MarkerDto> {
    if (input.placeId && input.location) {
      throw AppException.validation({ location: ['notWithPlaceId'] });
    }
    const { trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'edit_content',
    );

    const result = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      const current = await tx.marker.findUnique({ where: { id: markerId } });
      if (!current) throw AppException.notFound();
      const data: Prisma.MarkerUncheckedUpdateInput = {};
      // The marker's likes count toward its place: moving it moves them.
      let movedPlaces: string[] = [];
      let leftPlaceId: string | null = null;

      if (input.name !== undefined) data.name = input.name;
      if (input.time !== undefined) data.time = input.time;
      if (input.placeId || input.location) {
        const place = await this.places.match(
          tx,
          input.placeId
            ? { placeId: input.placeId }
            : {
                name: input.name ?? current.name,
                lat: input.location!.lat,
                lng: input.location!.lng,
              },
          userId,
        );
        data.placeId = place.id;
        if (place.id !== current.placeId) leftPlaceId = current.placeId;
        if (place.id !== current.placeId) {
          movedPlaces = [current.placeId, place.id];
        }
        data.lat = input.location?.lat ?? place.lat;
        data.lng = input.location?.lng ?? place.lng;
      }

      const targetDayId = input.dayId ?? current.dayId;
      if (targetDayId !== current.dayId || input.position !== undefined) {
        if (targetDayId !== current.dayId) {
          await assertDayInTrip(tx, targetDayId, trip.id, 'dayId');
          const count = await tx.marker.count({
            where: { dayId: targetDayId },
          });
          if (count >= this.maxStopsPerDay) {
            throw limitReached('markers', this.maxStopsPerDay);
          }
        }
        // Take the marker out of its day, then insert it at the target position.
        await tx.marker.updateMany({
          where: { dayId: current.dayId, position: { gt: current.position } },
          data: { position: { decrement: 1 } },
        });
        const remaining = await tx.marker.count({
          where: { dayId: targetDayId, id: { not: markerId } },
        });
        const position = Math.min(input.position ?? remaining, remaining);
        await tx.marker.updateMany({
          where: {
            dayId: targetDayId,
            id: { not: markerId },
            position: { gte: position },
          },
          data: { position: { increment: 1 } },
        });
        data.dayId = targetDayId;
        data.position = position;
      }

      const updated = await tx.marker.update({
        where: { id: markerId },
        data,
        include: MARKER_INCLUDE,
      });
      await this.popularity.recompute(tx, movedPlaces);
      await touchTrip(tx, trip.id);
      return { updated, leftPlaceId };
    });
    const marker = result.updated;
    if (result.leftPlaceId)
      await releaseUserPlaces(this.prisma, [result.leftPlaceId]);

    // A hidden stop is only its maker's to see: no live event shows it to the trip.
    if (!marker.hiddenAt) {
      this.events.emit(
        DomainEvents.MARKER_UPDATED,
        domainEvent(
          DomainEvents.MARKER_UPDATED,
          userId,
          { marker: toMarkerDto(marker, this.storage) },
          trip.id,
        ),
      );
    }
    return this.toVisibleDto(userId, marker);
  }

  /**
   * Whoever added the stop, or the trip owner, deletes it with its comments
   * and likes; with other people's photos, comments or comment likes on it only when
   * `confirm` (B4, B5). Its photos stay with their uploaders. Other editors get 403: they use removeMine.
   */
  async delete(
    userId: string,
    markerId: string,
    confirm = false,
  ): Promise<void> {
    const { trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'edit_content',
    );
    const stop = await this.prisma.marker.findUnique({
      where: { id: markerId },
      select: { createdById: true },
    });
    if (!stop) throw AppException.notFound();
    if (!mayDeleteStop(userId, trip.ownerId, stop)) {
      throw AppException.forbidden();
    }
    await assertConfirmedIfShared(this.prisma, [markerId], userId, confirm);
    if (!(await this.remove(userId, markerId, trip.id))) {
      throw AppException.notFound();
    }
  }

  /**
   * Takes the caller's own photos and likes off a stop and turns their
   * comments into grey lines; the stop and everyone else's content stay (B4). Anyone who can see the stop may do it.
   * A cover among their photos passes to the stop's next best photo (`refreshStopCovers`).
   */
  async removeMine(userId: string, markerId: string): Promise<void> {
    const { trip } = await this.access.assertForMarker(
      userId,
      markerId,
      'view',
    );
    const result = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      const marker = await tx.marker.findUnique({
        where: { id: markerId },
        select: { placeId: true },
      });
      if (!marker) throw AppException.notFound();
      const photos = await tx.photo.findMany({
        where: { markerId, uploaderId: userId },
        select: { id: true },
      });
      const comments = await tx.comment.findMany({
        where: { markerId, authorId: userId },
        select: { id: true },
      });
      const photoIds = photos.map((p) => p.id);
      // Their photos' own likes go with them (likes trigger). Their comments
      // stay as grey lines, so replies keep their place (Shahin, 2026-12-01).
      await tx.photo.deleteMany({ where: { id: { in: photoIds } } });
      const commentIds = await takeDownComments(
        tx,
        comments.map((c) => c.id),
        'deleted',
      );

      const [otherPhotos, otherComments] = await Promise.all([
        tx.photo.findMany({ where: { markerId }, select: { id: true } }),
        tx.comment.findMany({
          where: { markerId, deletion: null },
          select: { id: true },
        }),
      ]);
      const likes = await tx.like.findMany({
        where: {
          userId,
          OR: [
            {
              targetType: 'photo',
              targetId: { in: otherPhotos.map((p) => p.id) },
            },
            {
              targetType: 'comment',
              targetId: { in: otherComments.map((c) => c.id) },
            },
          ],
        },
        select: { id: true, targetType: true, targetId: true },
      });
      await tx.like.deleteMany({
        where: { id: { in: likes.map((like) => like.id) } },
      });
      const unliked = (type: string) =>
        likes.filter((l) => l.targetType === type).map((l) => l.targetId);
      await recountLikes(tx, 'photo', unliked('photo'));
      await recountLikes(tx, 'comment', unliked('comment'));
      // Hidden comments don't count (Shahin, 2026-12-18).
      const commentCount = await tx.comment.count({
        where: { markerId, deletion: null, hiddenAt: null },
      });
      await tx.marker.update({
        where: { id: markerId },
        data: { commentCount },
      });

      // Their photo as the cover passes to the stop's next best photo.
      await refreshStopCovers(tx, [markerId]);
      const { coverPhotoId } = await tx.marker.findUniqueOrThrow({
        where: { id: markerId },
        select: { coverPhotoId: true },
      });
      return {
        photoIds,
        commentIds,
        coverPhotoId,
        commentCount,
      };
    });

    await this.photoJobs.deleteFiles(result.photoIds);
    const emit = (
      name: (typeof DomainEvents)[keyof typeof DomainEvents],
      data: unknown,
    ) => this.events.emit(name, domainEvent(name, userId, data, trip.id));
    for (const photoId of result.photoIds) {
      emit(DomainEvents.PHOTO_DELETED, {
        photoId,
        markerId,
        coverPhotoId: result.coverPhotoId,
      });
    }
    for (const commentId of result.commentIds) {
      emit(DomainEvents.COMMENT_DELETED, {
        commentId,
        markerId,
        deletion: 'deleted',
        commentCount: result.commentCount,
      });
    }
  }

  /**
   * POST /places/{id}/leave (Two worlds, 2026-12-13): the maker leaves a spot others added to, on Spotlight or out of
   * it. Their name goes ("Spot by"), their comments on it and their public photos of it are deleted (a comment with
   * replies stays as a grey line), and it stays for the others as a community spot that nobody edits or deletes. Their
   * own stops on it stay in their trips. 409 SPOT_NO_CONTRIBUTIONS when nobody else added to it: they delete it instead.
   */
  async leaveSpot(userId: string, placeId: string): Promise<void> {
    const left = await this.prisma.$transaction(async (tx) => {
      const [spot] = await tx.$queryRaw<
        { createdById: string | null; mapState: string; contributed: boolean }[]
      >`
        SELECT p."createdById", p."mapState", ${OTHERS_CONTRIBUTED} AS contributed
        FROM places p WHERE p.id = ${placeId}::uuid AND ${CUSTOM_SPOT}
        FOR UPDATE OF p`;
      if (
        !spot ||
        spot.createdById !== userId ||
        !(isListed(spot.mapState) || spot.mapState === 'out')
      ) {
        throw AppException.notFound();
      }
      if (!spot.contributed) {
        throw new AppException(
          ErrorCode.SPOT_NO_CONTRIBUTIONS,
          HttpStatus.CONFLICT,
        );
      }
      // My comments: a main comment others replied to stays as a grey line, the rest go with their replies.
      const comments = await tx.comment.findMany({
        where: { placeId, authorId: userId, deletion: null },
        select: {
          id: true,
          parentId: true,
          replies: {
            where: { authorId: { not: userId } },
            select: { id: true },
            take: 1,
          },
        },
      });
      const keep = comments
        .filter((c) => c.parentId === null && c.replies.length > 0)
        .map((c) => c.id);
      const gone = comments
        .filter((c) => !keep.includes(c.id))
        .map((c) => c.id);
      const greyed = await takeDownComments(tx, keep, 'deleted');
      await tx.comment.deleteMany({ where: { id: { in: gone } } });
      const photos = await tx.photo.findMany({
        where: { placeId, uploaderId: userId },
        select: { id: true },
      });
      await tx.photo.deleteMany({
        where: { id: { in: photos.map((photo) => photo.id) } },
      });
      await this.spotState.makeCommunity(tx, placeId);
      await this.popularity.recompute(tx, [placeId]);
      return {
        photoIds: photos.map((photo) => photo.id),
        commentIds: [...greyed, ...gone],
      };
    });
    await this.photoJobs.deleteFiles(left.photoIds);
    for (const commentId of left.commentIds) {
      this.events.emit(
        DomainEvents.COMMENT_DELETED,
        domainEvent(DomainEvents.COMMENT_DELETED, userId, {
          commentId,
          markerId: null,
          placeId,
          deletion: null,
          commentCount: 0,
        }),
      );
    }
    await this.spotState.dropMapCache();
    // My Spots list on every device of mine drops it.
    this.events.emit(
      DomainEvents.SPOT_EDITED,
      domainEvent(DomainEvents.SPOT_EDITED, userId, { placeId }),
    );
  }

  /**
   * DELETE /places/{id}: my custom spot goes for everyone (Shahin, 2026-11-30),
   * in any state, while nobody else added to it (Two worlds, 2026-12-13: a
   * comment, a vote or a photo, never flames alone; else 409
   * SPOT_HAS_CONTRIBUTIONS and I can only leave it). Delete from Spotlight
   * (Shahin, 2026-12-17): my own stops stay, on a new private trip spot of
   * mine; everyone else's stay in their trips on a copy nobody can edit or
   * share, which goes with its last stop (Shahin, 2026-11-30). An open appeal
   * about it ends; a strike it caused stays.
   */
  async deleteSpot(userId: string, placeId: string): Promise<void> {
    const [place] = await this.prisma.$queryRaw<
      { createdById: string | null; contributed: boolean }[]
    >`
      SELECT p."createdById", ${OTHERS_CONTRIBUTED} AS contributed
      FROM places p WHERE p.id = ${placeId}::uuid AND ${CUSTOM_SPOT}`;
    if (!place || place.createdById !== userId) {
      throw AppException.notFound();
    }
    if (place.contributed) {
      throw new AppException(
        ErrorCode.SPOT_HAS_CONTRIBUTIONS,
        HttpStatus.CONFLICT,
      );
    }
    await this.spotState.deleteSpot(userId, placeId, { keepMine: true });
    await this.prisma.appeal.deleteMany({
      where: { targetType: 'place', targetId: placeId, status: 'open' },
    });
    await closeReportsOnMissingTargets(this.prisma);
  }

  /**
   * Deletes a marker without an access check (moderation, and delete above).
   * Returns false when it was already gone.
   */
  async remove(
    actorId: string,
    markerId: string,
    tripId?: string,
  ): Promise<boolean> {
    const tripOf =
      tripId ??
      (
        await this.prisma.marker.findUnique({
          where: { id: markerId },
          select: { tripId: true },
        })
      )?.tripId;
    if (!tripOf) return false;
    const trip = { id: tripOf };
    const result = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      const marker = await tx.marker.findUnique({ where: { id: markerId } });
      if (!marker) return null;
      // My photos go when its private spot goes with it; the rest stay with their uploaders, shown nowhere.
      const photoIds = await deletePhotosGoingWithSpots(tx, actorId, [
        markerId,
      ]);
      await takeOffTrip(tx, { markerId });
      await tx.marker.delete({ where: { id: markerId } });
      await this.popularity.recompute(tx, [marker.placeId]);
      await tx.marker.updateMany({
        where: { dayId: marker.dayId, position: { gt: marker.position } },
        data: { position: { decrement: 1 } },
      });
      await touchTrip(tx, trip.id);
      return { dayId: marker.dayId, placeId: marker.placeId, photoIds };
    });
    if (!result) return false;
    await releaseUserPlaces(this.prisma, [result.placeId]);
    await this.photoJobs.deleteFiles(result.photoIds);
    this.events.emit(
      DomainEvents.MARKER_DELETED,
      domainEvent(
        DomainEvents.MARKER_DELETED,
        actorId,
        { markerId, dayId: result.dayId },
        trip.id,
      ),
    );
    return true;
  }

  /**
   * Deletes all of a day's markers in one go ("clear day"). Moderated (hidden)
   * markers stay, as they do for reorder; they move up to fill the gap.
   */
  async clearDay(
    userId: string,
    dayId: string,
    confirm = false,
  ): Promise<void> {
    const { trip } = await this.access.assertForDay(
      userId,
      dayId,
      'edit_content',
    );
    const result = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      await assertDayInTrip(tx, dayId, trip.id);
      const markers = await tx.marker.findMany({
        where: { dayId },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          placeId: true,
          hiddenAt: true,
          createdById: true,
        },
      });
      const deleted = markers.filter((m) => !m.hiddenAt);
      if (deleted.length === 0) return null;
      // All or nothing: a day with other people's stops is cleared by the trip owner.
      if (deleted.some((m) => !mayDeleteStop(userId, trip.ownerId, m))) {
        throw AppException.forbidden();
      }
      const markerIds = deleted.map((m) => m.id);
      await assertConfirmedIfShared(tx, markerIds, userId, confirm);
      const photoIds = await deletePhotosGoingWithSpots(tx, userId, markerIds);
      await takeOffTrip(tx, { markerId: { in: markerIds } });
      await tx.marker.deleteMany({ where: { id: { in: markerIds } } });
      await this.popularity.recompute(
        tx,
        deleted.map((m) => m.placeId),
      );
      for (const [position, marker] of markers
        .filter((m) => m.hiddenAt)
        .entries()) {
        await tx.marker.update({
          where: { id: marker.id },
          data: { position },
        });
      }
      await touchTrip(tx, trip.id);
      return {
        markerIds,
        placeIds: deleted.map((m) => m.placeId),
        photoIds,
      };
    });
    if (!result) return;
    await releaseUserPlaces(this.prisma, result.placeIds);
    await this.photoJobs.deleteFiles(result.photoIds);
    for (const markerId of result.markerIds) {
      this.events.emit(
        DomainEvents.MARKER_DELETED,
        domainEvent(
          DomainEvents.MARKER_DELETED,
          userId,
          { markerId, dayId },
          trip.id,
        ),
      );
    }
  }

  /**
   * Copies a marker of a public trip (not my own) to a day of a trip I can
   * edit: same name, location, time and place; no photos, comments or likes.
   */
  async copy(
    userId: string,
    markerId: string,
    input: CopyMarkerDto,
  ): Promise<MarkerDto> {
    await this.access.assertForMarker(userId, markerId, 'copy');
    const source = await this.prisma.marker.findUniqueOrThrow({
      where: { id: markerId },
    });
    const { trip } = await this.access.assertForDay(
      userId,
      input.dayId,
      'edit_content',
    );

    const marker = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      await assertDayInTrip(tx, input.dayId, trip.id);
      const count = await tx.marker.count({ where: { dayId: input.dayId } });
      if (count >= this.maxStopsPerDay) {
        throw limitReached('markers', this.maxStopsPerDay);
      }
      const position = Math.min(input.position ?? count, count);
      await tx.marker.updateMany({
        where: { dayId: input.dayId, position: { gte: position } },
        data: { position: { increment: 1 } },
      });
      const created = await tx.marker.create({
        data: {
          dayId: input.dayId,
          tripId: trip.id,
          placeId: source.placeId,
          name: source.name,
          lat: source.lat,
          lng: source.lng,
          time: source.time,
          position,
          createdById: userId,
          copiedFromMarkerId: source.id,
        },
        include: MARKER_INCLUDE,
      });
      await this.popularity.recompute(tx, [source.placeId]);
      await touchTrip(tx, trip.id);
      return created;
    });

    this.events.emit(
      DomainEvents.MARKER_CREATED,
      domainEvent(
        DomainEvents.MARKER_CREATED,
        userId,
        { marker: toMarkerDto(marker, this.storage) },
        trip.id,
      ),
    );
    return this.toVisibleDto(userId, marker);
  }

  /** Sets the order of a day's markers; the IDs must be exactly the day's (visible) markers. */
  async reorder(
    userId: string,
    dayId: string,
    markerIds: string[],
  ): Promise<string[]> {
    const { trip } = await this.access.assertForDay(
      userId,
      dayId,
      'edit_content',
    );
    const ordered = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      await assertDayInTrip(tx, dayId, trip.id);
      const markers = await tx.marker.findMany({
        where: { dayId },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true, hiddenAt: true },
      });
      const visible = markers.filter((m) => !m.hiddenAt).map((m) => m.id);
      const requested = new Set(markerIds);
      if (
        requested.size !== markerIds.length ||
        requested.size !== visible.length ||
        visible.some((id) => !requested.has(id))
      ) {
        throw AppException.validation({ markerIds: ['mustMatchDayMarkers'] });
      }
      // Moderated (hidden) markers keep their relative order after the visible ones.
      const final = [
        ...markerIds,
        ...markers.filter((m) => m.hiddenAt).map((m) => m.id),
      ];
      for (const [position, id] of final.entries()) {
        await tx.marker.update({ where: { id }, data: { position } });
      }
      await touchTrip(tx, trip.id);
      return markerIds;
    });
    this.events.emit(
      DomainEvents.MARKERS_REORDERED,
      domainEvent(
        DomainEvents.MARKERS_REORDERED,
        userId,
        { dayId, markerIds: ordered },
        trip.id,
      ),
    );
    return ordered;
  }

  /** The marker as [userId] sees it; live events get the neutral `toMarkerDto(marker, storage)`. */
  private async toVisibleDto(
    userId: string,
    marker: MarkerWithCreator,
  ): Promise<MarkerDto> {
    const people = [marker.createdById, ...coverPeople(marker)].filter(
      (id): id is string => !!id,
    );
    const [hidden, liked, covers, stopsHidden] = await Promise.all([
      this.blocks.blockedAmong(userId, people),
      likedAmong(this.prisma, userId, { type: 'place', ids: [marker.placeId] }),
      this.covers.coversOf(userId, [marker.placeId]),
      myHiddenStops(this.prisma, userId, [marker]),
    ]);
    return toMarkerDto(
      marker,
      this.storage,
      hidden,
      liked,
      covers,
      userId,
      stopsHidden,
    );
  }
}

function toPlaceInput(input: CreateMarkerDto): PlaceInput {
  if (input.placeId && input.location) {
    throw AppException.validation({ location: ['notWithPlaceId'] });
  }
  if (input.placeId) {
    if (input.osmType || input.osmId) {
      throw AppException.validation({ osmId: ['notWithPlaceId'] });
    }
    return { placeId: input.placeId };
  }
  // DTO validation guarantees location here; create() looks up a missing name.
  return {
    name: input.name!,
    lat: input.location!.lat,
    lng: input.location!.lng,
    category: input.category,
    osm:
      input.osmType && input.osmId
        ? { type: input.osmType, id: BigInt(input.osmId) }
        : undefined,
  };
}

async function assertDayInTrip(
  tx: Tx,
  dayId: string,
  tripId: string,
  field?: string,
): Promise<void> {
  const day = await tx.tripDay.findUnique({
    where: { id: dayId },
    select: { tripId: true },
  });
  if (!day || day.tripId !== tripId) {
    throw field
      ? AppException.validation({ [field]: ['notInTrip'] })
      : AppException.notFound();
  }
}

async function touchTrip(tx: Tx, tripId: string): Promise<void> {
  await tx.trip.update({
    where: { id: tripId },
    data: { updatedAt: new Date() },
  });
}
