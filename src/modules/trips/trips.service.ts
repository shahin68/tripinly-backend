import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  addDays,
  daysBetween,
  parseCalendarDate,
  toCalendarDate,
  tripDaysLocked,
} from '../../common/dates/calendar-date';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  type Page,
  toPage,
} from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type { Prisma, Trip } from '../../generated/prisma/client';
import { BlocksService } from '../moderation/blocks.service';
import { myHiddenStops } from '../moderation/hidden-info';
import {
  assertConfirmedIfShared,
  mayDeleteStop,
} from '../markers/stop-deletion';
import { coverPeople } from '../markers/markers.dto';
import { DestinationsService } from '../places/destinations.service';
import { PlaceCoversService } from '../places/place-covers.service';
import { takeOffTrip } from '../photos/stop-covers';
import {
  deletePhotosGoingWithSpots,
  releaseUserPlaces,
} from '../places/user-places';
import { PhotoJobsService } from '../photos/photos.queue';
import { LimitsService } from '../billing/limits.service';
import { PopularityService } from '../places/popularity.service';
import { likedAmong } from '../social/liked';
import { normalizeUsername } from '../users/username';
import { TripAccessService } from './trip-access.service';
import {
  dayDate,
  destinationColumns,
  toDestination,
  tripDetailInclude,
  toTripDto,
  myHiddenTrips,
  toTripSummaries,
  tripSummaryInclude,
  type TripWithDetails,
} from './trip.mapper';
import type {
  CreateTripDto,
  MeStatsDto,
  TripDayDto,
  TripDto,
  TripSummaryDto,
  UpdateTripDto,
} from './trips.dto';

type Tx = Prisma.TransactionClient;

/**
 * `upgrade`: Pro would lift this limit, so the message says so and the app
 * offers Pro (details.upgrade). Its message is limits.<resource>Pro (limits.json in each language).
 */
export function limitReached(
  resource: string,
  max: number,
  upgrade = false,
): AppException {
  return new AppException(
    ErrorCode.LIMIT_REACHED,
    HttpStatus.UNPROCESSABLE_ENTITY,
    { resource, max, ...(upgrade && { upgrade: true }) },
    // Messages never name the number: it changes on Railway (Shahin 2026-12-19).
    {},
    upgrade
      ? `limits.${resource}Pro`
      : resource === 'markers'
        ? 'limits.markers'
        : undefined,
  );
}

/** Locks the trip row so day positions and dates change one request at a time. */
export async function lockTrip(tx: Tx, tripId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
}

/**
 * Trips and their days. With a start date, endDate is always
 * startDate + (number of days - 1); every day change keeps that true.
 */
@Injectable()
export class TripsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly blocks: BlocksService,
    private readonly events: EventEmitter2,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
    private readonly covers: PlaceCoversService,
    private readonly popularity: PopularityService,
    private readonly limits: LimitsService,
    private readonly photoJobs: PhotoJobsService,
    private readonly destinations: DestinationsService,
  ) {}

  /** Most open invite links in one trip: APP_TRIP_MAX_INVITES, none for a Pro owner (null). */
  maxInvites(ownerId: string): Promise<number | null> {
    return this.limits.tripMaxInvites(ownerId);
  }

  /** Most people in one trip, owner included: APP_TRIP_MAX_MEMBERS, or Pro's hidden cap for a Pro owner. */
  maxMembers(ownerId: string): Promise<number> {
    return this.limits.tripMaxMembers(ownerId);
  }

  /** Most days in one trip: APP_TRIP_MAX_DAYS, or Pro's hidden cap for a Pro owner. */
  maxDays(ownerId: string): Promise<number> {
    return this.limits.tripMaxDays(ownerId);
  }

  async create(userId: string, input: CreateTripDto): Promise<TripDto> {
    const { startDate, endDate, dayCount } = this.resolveNewDates(
      input,
      await this.maxDays(userId),
    );
    const editorIds = await this.resolveUsernames(
      userId,
      input.memberUsernames ?? [],
      'memberUsernames',
    );
    const [maxMembers, maxTrips] = await Promise.all([
      this.maxMembers(userId),
      this.limits.tripsPerUser(userId),
    ]);
    if (editorIds.length + 1 > maxMembers) {
      throw limitReached('members', maxMembers);
    }

    const tripId = await this.prisma.$transaction(async (tx) => {
      // Serialize a user's trip creation so the limit holds under concurrency.
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const owned = await tx.trip.count({ where: { ownerId: userId } });
      if (maxTrips !== null && owned >= maxTrips) {
        throw limitReached('trips', maxTrips, true);
      }
      const trip = await tx.trip.create({
        data: {
          ownerId: userId,
          title: input.title,
          startDate,
          endDate,
          ...destinationColumns(input.destination ?? null),
          // New trips start private; going public is a choice per trip (Shahin, 2026-12-25).
          visibility: input.visibility ?? 'private',
          members: {
            create: [
              { userId, role: 'owner', addedById: userId },
              ...editorIds.map((id) => ({
                userId: id,
                role: 'editor' as const,
                addedById: userId,
              })),
            ],
          },
          days: {
            create: Array.from({ length: dayCount }, (_, position) => ({
              position,
            })),
          },
        },
      });
      return trip.id;
    });

    this.events.emit(
      DomainEvents.TRIP_CREATED,
      domainEvent(
        DomainEvents.TRIP_CREATED,
        userId,
        { memberIds: editorIds },
        tripId,
      ),
    );
    return this.get(userId, tripId);
  }

  async get(userId: string, tripId: string): Promise<TripDto> {
    const { role } = await this.access.assert(userId, tripId, 'view');
    const trip: TripWithDetails = await this.prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      include: tripDetailInclude(userId),
    });
    const people = [
      ...trip.members.map((member) => member.userId),
      ...trip.days.flatMap((day) =>
        day.markers.flatMap((marker) => [
          marker.createdById ?? '',
          ...coverPeople(marker),
        ]),
      ),
      ...trip.photos.map((photo) => photo.uploaderId),
    ].filter(Boolean);
    const placeIds = trip.days.flatMap((day) =>
      day.markers.map((m) => m.placeId),
    );
    const destination = toDestination(trip);
    const [
      hidden,
      liked,
      saved,
      joinRequest,
      covers,
      mineHidden,
      stopsHidden,
      view,
    ] = await Promise.all([
      this.blocks.blockedAmong(userId, people),
      likedAmong(
        this.prisma,
        userId,
        { type: 'trip', ids: [trip.id] },
        { type: 'place', ids: placeIds },
      ),
      this.prisma.tripSave.count({ where: { tripId, userId } }),
      this.prisma.tripJoinRequest.findUnique({
        where: { tripId_userId: { tripId, userId } },
        select: { status: true },
      }),
      this.covers.coversOf(userId, placeIds),
      myHiddenTrips(this.prisma, userId, [trip]),
      myHiddenStops(
        this.prisma,
        userId,
        trip.days.flatMap((day) => day.markers),
      ),
      // Only an empty trip's map shows its destination.
      destination && !placeIds.length
        ? this.destinations.viewOf(destination)
        : null,
    ]);
    return toTripDto(
      trip,
      role,
      this.storage,
      hidden,
      liked,
      {
        userId,
        savedByMe: saved > 0,
        joinRequest: joinRequest?.status ?? null,
        hidden: mineHidden.get(trip.id) ?? null,
        hiddenStops: stopsHidden,
      },
      covers,
      view,
    );
  }

  async update(
    userId: string,
    tripId: string,
    input: UpdateTripDto,
  ): Promise<TripDto> {
    await this.access.assert(userId, tripId, 'manage');
    const changed: Record<string, unknown> = {};

    await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, tripId);
      const trip = await tx.trip.findUniqueOrThrow({ where: { id: tripId } });
      const dayCount = await tx.tripDay.count({ where: { tripId } });
      const data: Prisma.TripUpdateInput = {};

      if (input.title !== undefined && input.title !== trip.title) {
        data.title = changed.title = input.title;
      }
      if (
        input.visibility !== undefined &&
        input.visibility !== trip.visibility
      ) {
        data.visibility = changed.visibility = input.visibility;
      }
      if (input.destination !== undefined) {
        const next = destinationColumns(input.destination);
        if (
          next.destinationName !== trip.destinationName ||
          next.destinationLat !== trip.destinationLat ||
          next.destinationLng !== trip.destinationLng
        ) {
          Object.assign(data, next);
          changed.destination = input.destination;
        }
      }

      if (input.startDate !== undefined || input.endDate !== undefined) {
        if (tripDaysLocked(trip) && datesChange(trip, input)) {
          throw daysLocked();
        }
        const next = await this.resizeForDates(tx, trip, dayCount, input);
        if (
          !sameDate(next.startDate, trip.startDate) ||
          !sameDate(next.endDate, trip.endDate)
        ) {
          data.startDate = next.startDate;
          data.endDate = next.endDate;
          changed.startDate = next.startDate
            ? toCalendarDate(next.startDate)
            : null;
          changed.endDate = next.endDate ? toCalendarDate(next.endDate) : null;
        }
        if (next.dayCount !== dayCount) changed.dayCount = next.dayCount;
      }
      if (Object.keys(changed).length > 0) {
        await tx.trip.update({
          where: { id: tripId },
          data: { ...data, updatedAt: new Date() },
        });
      }
      // A user-made place's likes count only while a public trip has it.
      if (changed.visibility) {
        await this.popularity.recompute(tx, await userPlaceIds(tx, { tripId }));
      }
    });

    if (Object.keys(changed).length > 0) {
      this.events.emit(
        DomainEvents.TRIP_UPDATED,
        domainEvent(DomainEvents.TRIP_UPDATED, userId, changed, tripId),
      );
    }
    return this.get(userId, tripId);
  }

  async delete(userId: string, tripId: string): Promise<void> {
    await this.access.assert(userId, tripId, 'manage');
    await this.remove(userId, tripId);
  }

  /**
   * Deletes a trip without an access check: for callers that already decided
   * (the owner above, moderation, account deletion). Idempotent.
   */
  async remove(actorId: string, tripId: string): Promise<void> {
    const members = await this.prisma.tripMember.findMany({
      where: { tripId },
      select: { userId: true },
    });
    const removed = await this.prisma.$transaction(async (tx) => {
      // The lock keeps uploads from starting meanwhile.
      await lockTrip(tx, tripId);
      const stops = await tx.marker.findMany({
        where: { tripId },
        select: { id: true, placeId: true },
      });
      // My photos go with private spots that go with their last stop; the rest stay with their uploaders, shown
      // nowhere (Two worlds, 2026-12-13).
      const photoIds = await deletePhotosGoingWithSpots(
        tx,
        actorId,
        stops.map((stop) => stop.id),
      );
      await takeOffTrip(tx, { tripId });
      const placeIds = await userPlaceIds(tx, { tripId });
      const { count } = await tx.trip.deleteMany({ where: { id: tripId } });
      if (count === 0) return null;
      await this.popularity.recompute(tx, placeIds);
      return { placeIds: stops.map((stop) => stop.placeId), photoIds };
    });
    if (!removed) return;
    await releaseUserPlaces(this.prisma, removed.placeIds);
    await this.photoJobs.deleteFiles(removed.photoIds);
    this.events.emit(
      DomainEvents.TRIP_DELETED,
      domainEvent(
        DomainEvents.TRIP_DELETED,
        actorId,
        { memberIds: members.map((m) => m.userId) },
        tripId,
      ),
    );
  }

  /**
   * Trips I own or collaborate on, plus trips I saved while they stay public
   * and visible to me; most recently changed first.
   */
  async listMine(
    userId: string,
    cursor?: string,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<TripSummaryDto>> {
    const position = cursor ? decodeCursor(cursor) : undefined;
    const rows = await this.prisma.trip.findMany({
      where: {
        OR: [
          {
            members: { some: { userId } },
            OR: [{ hiddenAt: null }, { ownerId: userId }],
          },
          {
            saves: { some: { userId } },
            visibility: 'public',
            hiddenAt: null,
            owner: BlocksService.notBlockedWith(userId),
          },
        ],
        ...(position && {
          AND: {
            OR: [
              { updatedAt: { lt: new Date(position.at) } },
              { updatedAt: new Date(position.at), id: { lt: position.id } },
            ],
          },
        }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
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
      (row) => ({ at: row.updatedAt.toISOString(), id: row.id }),
      (row) => byId.get(row.id)!,
    );
  }

  async stats(userId: string): Promise<MeStatsDto> {
    const [tripCount, markerCount, photoCount] = await Promise.all([
      this.prisma.tripMember.count({ where: { userId } }),
      this.prisma.marker.count({ where: { createdById: userId } }),
      this.prisma.photo.count({
        where: { uploaderId: userId, status: 'ready' },
      }),
    ]);
    return { tripCount, markerCount, photoCount };
  }

  async addDay(userId: string, tripId: string): Promise<TripDayDto> {
    await this.access.assert(userId, tripId, 'edit_content');
    const { day, trip } = await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, tripId);
      const trip = await tx.trip.findUniqueOrThrow({ where: { id: tripId } });
      if (tripDaysLocked(trip)) throw daysLocked();
      const count = await tx.tripDay.count({ where: { tripId } });
      const maxDays = await this.maxDays(trip.ownerId);
      if (count >= maxDays) {
        throw limitReached('days', maxDays);
      }
      const day = await tx.tripDay.create({
        data: { tripId, position: count },
      });
      const updated = await tx.trip.update({
        where: { id: tripId },
        data: {
          endDate: trip.startDate ? addDays(trip.startDate, count) : null,
          updatedAt: new Date(),
        },
      });
      return { day, trip: updated };
    });
    const dto: TripDayDto = {
      id: day.id,
      position: day.position,
      date: dayDate(trip, day.position),
      markers: [],
    };
    this.events.emit(
      DomainEvents.DAY_CREATED,
      domainEvent(DomainEvents.DAY_CREATED, userId, { day: dto }, tripId),
    );
    return dto;
  }

  /** Deletes a day with its markers; later days move up. A trip keeps at least one day. */
  async deleteDay(
    userId: string,
    dayId: string,
    confirm = false,
  ): Promise<void> {
    const { trip } = await this.access.assertForDay(
      userId,
      dayId,
      'edit_content',
    );
    const stopPlaceIds: string[] = [];
    const goingPhotoIds: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      await lockTrip(tx, trip.id);
      const day = await tx.tripDay.findUnique({ where: { id: dayId } });
      if (!day) throw AppException.notFound();
      if (tripDaysLocked(trip)) throw daysLocked();
      const count = await tx.tripDay.count({ where: { tripId: trip.id } });
      if (count <= 1) throw AppException.validation({ id: ['lastDay'] });
      // Its stops go too, so the same rule as deleting each of them (B4, B5).
      const stops = await tx.marker.findMany({
        where: { dayId },
        select: { id: true, placeId: true, createdById: true },
      });
      if (stops.some((stop) => !mayDeleteStop(userId, trip.ownerId, stop))) {
        throw AppException.forbidden();
      }
      await assertConfirmedIfShared(
        tx,
        stops.map((stop) => stop.id),
        userId,
        confirm,
      );
      stopPlaceIds.push(...stops.map((stop) => stop.placeId));
      goingPhotoIds.push(
        ...(await deletePhotosGoingWithSpots(
          tx,
          userId,
          stops.map((stop) => stop.id),
        )),
      );
      await takeOffTrip(tx, { marker: { dayId } });
      const placeIds = await userPlaceIds(tx, { dayId });
      await tx.tripDay.delete({ where: { id: dayId } });
      await this.popularity.recompute(tx, placeIds);
      await shiftDaysUp(tx, trip.id, day.position);
      const current = await tx.trip.findUniqueOrThrow({
        where: { id: trip.id },
      });
      await tx.trip.update({
        where: { id: trip.id },
        data: {
          endDate: current.startDate
            ? addDays(current.startDate, count - 2)
            : null,
          updatedAt: new Date(),
        },
      });
    });
    await releaseUserPlaces(this.prisma, stopPlaceIds);
    await this.photoJobs.deleteFiles(goingPhotoIds);
    this.events.emit(
      DomainEvents.DAY_DELETED,
      domainEvent(DomainEvents.DAY_DELETED, userId, { dayId }, trip.id),
    );
  }

  /** Every trip has dates (Shahin 2026-12-03); without an end date it has one day. */
  private resolveNewDates(
    input: CreateTripDto,
    maxDays: number,
  ): {
    startDate: Date;
    endDate: Date;
    dayCount: number;
  } {
    const startDate = parseCalendarDate(input.startDate);
    const endDate = input.endDate ? parseCalendarDate(input.endDate) : null;
    if (!startDate) throw AppException.validation({ startDate: ['isDate'] });
    if (input.endDate && !endDate)
      throw AppException.validation({ endDate: ['isDate'] });
    const dayCount = endDate ? daysBetween(startDate, endDate) + 1 : 1;
    if (dayCount < 1)
      throw AppException.validation({ endDate: ['beforeStartDate'] });
    if (dayCount > maxDays) throw limitReached('days', maxDays);
    return { startDate, endDate: addDays(startDate, dayCount - 1), dayCount };
  }

  /**
   * Applies new dates: the trip gets one day per date, adding empty days or
   * removing trailing empty ones. Dates can't be removed (Shahin 2026-12-03); a
   * trip made before that without dates gets them here.
   */
  private async resizeForDates(
    tx: Tx,
    trip: Trip,
    dayCount: number,
    input: UpdateTripDto,
  ): Promise<{
    startDate: Date | null;
    endDate: Date | null;
    dayCount: number;
  }> {
    const startDate =
      input.startDate !== undefined
        ? parseCalendarDate(input.startDate)
        : trip.startDate;
    if (input.startDate !== undefined && !startDate) {
      throw AppException.validation({ startDate: ['isDate'] });
    }
    if (!startDate)
      throw AppException.validation({ endDate: ['requiresStartDate'] });

    let target = dayCount;
    if (input.endDate !== undefined) {
      const endDate = parseCalendarDate(input.endDate);
      if (!endDate) throw AppException.validation({ endDate: ['isDate'] });
      target = daysBetween(startDate, endDate) + 1;
      if (target < 1)
        throw AppException.validation({ endDate: ['beforeStartDate'] });
      const maxDays = await this.maxDays(trip.ownerId);
      if (target > maxDays) throw limitReached('days', maxDays);
    }

    if (target > dayCount) {
      await tx.tripDay.createMany({
        data: Array.from({ length: target - dayCount }, (_, i) => ({
          tripId: trip.id,
          position: dayCount + i,
        })),
      });
    } else if (target < dayCount) {
      const markersOnRemoved = await tx.marker.count({
        where: { tripId: trip.id, day: { position: { gte: target } } },
      });
      if (markersOnRemoved > 0)
        throw AppException.validation({ endDate: ['daysNotEmpty'] });
      await tx.tripDay.deleteMany({
        where: { tripId: trip.id, position: { gte: target } },
      });
    }
    return {
      startDate,
      endDate: addDays(startDate, target - 1),
      dayCount: target,
    };
  }

  /**
   * Users the owner may add, from usernames: all-or-nothing, with per-entry
   * validation errors under `<field>.<index>`. The owner is skipped.
   */
  async resolveUsernames(
    ownerId: string,
    usernames: string[],
    field: string,
  ): Promise<string[]> {
    if (usernames.length === 0) return [];
    const normalized = usernames.map(normalizeUsername);
    const users = await this.prisma.user.findMany({
      where: {
        username: { in: normalized },
        onboardedAt: { not: null },
        status: 'active',
      },
      select: { id: true, username: true },
    });
    const byName = new Map(users.map((user) => [user.username, user.id]));
    const blocked = await this.blocks.blockedAmong(
      ownerId,
      users.map((user) => user.id),
    );
    const iBlocked = new Set(
      (
        await this.prisma.block.findMany({
          where: {
            blockerId: ownerId,
            blockedId: { in: users.map((user) => user.id) },
          },
          select: { blockedId: true },
        })
      ).map((row) => row.blockedId),
    );

    const fields: Record<string, string[]> = {};
    const ids = new Set<string>();
    normalized.forEach((name, index) => {
      const id = byName.get(name);
      if (id === ownerId) return;
      if (!id || (blocked.has(id) && !iBlocked.has(id))) {
        fields[`${field}.${index}`] = ['notFound'];
      } else if (iBlocked.has(id)) {
        fields[`${field}.${index}`] = ['blocked'];
      } else {
        ids.add(id);
      }
    });
    if (Object.keys(fields).length > 0) throw AppException.validation(fields);
    return [...ids];
  }
}

/** Closes the gap after a deleted day. Two steps keep (tripId, position) unique throughout. */
async function shiftDaysUp(
  tx: Tx,
  tripId: string,
  fromPosition: number,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE trip_days SET position = -position - 1
    WHERE "tripId" = ${tripId}::uuid AND position > ${fromPosition}`;
  await tx.$executeRaw`
    UPDATE trip_days SET position = -position - 2
    WHERE "tripId" = ${tripId}::uuid AND position < 0`;
}

/**
 * User-made places of these markers: the ones whose popularity a change to the
 * markers can move, since their likes count only while a public trip has them.
 */
export async function userPlaceIds(
  tx: Tx,
  where: Prisma.MarkerWhereInput,
): Promise<string[]> {
  const markers = await tx.marker.findMany({
    where: { ...where, place: { source: 'user' } },
    select: { placeId: true },
    distinct: ['placeId'],
  });
  return markers.map((marker) => marker.placeId);
}

/** 409: the trip has ended, its days are locked (Shahin, 2026-12-25). */
function daysLocked(): AppException {
  return new AppException(ErrorCode.TRIP_DAYS_LOCKED, HttpStatus.CONFLICT);
}

/** The update asks for other dates than the trip has (the same dates again pass). */
function datesChange(
  trip: { startDate: Date | null; endDate: Date | null },
  input: { startDate?: string; endDate?: string },
): boolean {
  return (
    (input.startDate !== undefined &&
      !sameDate(parseCalendarDate(input.startDate), trip.startDate)) ||
    (input.endDate !== undefined &&
      !sameDate(parseCalendarDate(input.endDate), trip.endDate))
  );
}

function sameDate(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}
