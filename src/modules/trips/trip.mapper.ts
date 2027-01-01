import {
  addDays,
  toCalendarDate,
  tripDaysLocked,
} from '../../common/dates/calendar-date';
import type {
  JoinRequestStatus,
  Prisma,
  Trip,
  TripRole,
} from '../../generated/prisma/client';
import {
  coverPeople,
  MARKER_INCLUDE,
  stopCover,
  toMarkerDto,
} from '../markers/markers.dto';
import type {
  PlaceCover,
  PlaceCoversService,
} from '../places/place-covers.service';
import { BlocksService } from '../moderation/blocks.service';
import { type HiddenInfoDto, hiddenInfoOf } from '../moderation/hidden-info';
import { cardUrl, thumbUrl, type UrlSigner } from '../photos/photo-keys';
import { likedAmong } from '../social/liked';
import {
  toUserSummary,
  USER_SUMMARY_SELECT,
  type UserSummaryRow,
} from '../users/user-summary';
import type { Bbox } from '../places/bbox';
import type { DestinationDto, TripDto, TripSummaryDto } from './trips.dto';

type Summary = UserSummaryRow;

/** With no stop image at all, the card shows the trip's first photo. */
export const TRIP_FIRST_PHOTO = {
  where: { status: 'ready', hiddenAt: null, marker: { hiddenAt: null } },
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  take: 1,
  select: { id: true, uploaderId: true, hasCard: true },
} satisfies Prisma.Trip$photosArgs;

export const TRIP_DETAIL_INCLUDE = {
  owner: { select: USER_SUMMARY_SELECT },
  members: {
    include: { user: { select: USER_SUMMARY_SELECT } },
    // Owner first (enum order), then by join date.
    orderBy: [{ role: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  },
  days: {
    orderBy: { position: 'asc' },
    include: {
      markers: {
        where: { hiddenAt: null },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        include: MARKER_INCLUDE,
      },
    },
  },
  photos: TRIP_FIRST_PHOTO,
  _count: {
    select: {
      saves: true,
      // Same people as the owner's request list (blocks delete requests).
      joinRequests: {
        where: { status: 'pending', user: { status: 'active' } },
      },
    },
  },
} satisfies Prisma.TripInclude;

/**
 * The trip as [userId] reads it: its visible stops, plus the stops they added that reports hid, which only they still
 * see, marked (Shahin, 2026-12-13).
 */
export function tripDetailInclude(userId: string) {
  return {
    ...TRIP_DETAIL_INCLUDE,
    days: {
      ...TRIP_DETAIL_INCLUDE.days,
      include: {
        markers: {
          ...TRIP_DETAIL_INCLUDE.days.include.markers,
          where: { OR: [{ hiddenAt: null }, { createdById: userId }] },
        },
      },
    },
  } satisfies Prisma.TripInclude;
}

export type TripWithDetails = Prisma.TripGetPayload<{
  include: typeof TRIP_DETAIL_INCLUDE;
}>;

export function dayDate(
  trip: Pick<Trip, 'startDate'>,
  position: number,
): string | null {
  return trip.startDate
    ? toCalendarDate(addDays(trip.startDate, position))
    : null;
}

export function toDestination(
  trip: Pick<Trip, 'destinationName' | 'destinationLat' | 'destinationLng'>,
): DestinationDto | null {
  if (
    trip.destinationName === null ||
    trip.destinationLat === null ||
    trip.destinationLng === null
  ) {
    return null;
  }
  return {
    name: trip.destinationName,
    location: { lat: trip.destinationLat, lng: trip.destinationLng },
  };
}

/** The columns for a destination from the API; null clears them. */
export function destinationColumns(destination: DestinationDto | null) {
  return {
    destinationName: destination?.name ?? null,
    destinationLat: destination?.location.lat ?? null,
    destinationLng: destination?.location.lng ?? null,
  };
}

/** The viewer's own save and join request on a trip. */
export interface TripViewerState {
  /** Who reads the trip; null in live events. */
  userId: string | null;
  savedByMe: boolean;
  joinRequest: JoinRequestStatus | null;
  /** My own trip hidden after reports: why and its appeal (myHiddenTrips). */
  hidden: HiddenInfoDto | null;
  /** My own stops in it hidden after reports (myHiddenStops). */
  hiddenStops: ReadonlyMap<string, HiddenInfoDto>;
}

const NO_VIEWER_STATE: TripViewerState = {
  userId: null,
  savedByMe: false,
  joinRequest: null,
  hidden: null,
  hiddenStops: new Map(),
};

/**
 * Why each of the viewer's own trips among [trips] is hidden after reports, and its appeal (Shahin, 2026-12-13: my
 * hidden trip shows a crossed-out eye and Appeal): the one check the trip and every trip list use. Someone else's
 * trip never gets it.
 */
export function myHiddenTrips(
  db: Pick<Prisma.TransactionClient, 'userStrike' | 'appeal'>,
  userId: string,
  trips: readonly { id: string; ownerId: string; hiddenAt: Date | null }[],
): Promise<Map<string, HiddenInfoDto>> {
  return hiddenInfoOf(
    db,
    'trip',
    trips
      .filter((trip) => trip.ownerId === userId && trip.hiddenAt)
      .map((trip) => trip.id),
  );
}

/**
 * `hiddenUserIds`: users with a block in either direction with the viewer.
 * They are left out of the member list and shown as no creator on markers,
 * and their cover photos aren't shown. `likedIds`: the trip and markers the
 * viewer liked. `placeCovers`: the stops' places' images, for stops without a
 * cover of their own. `destinationView`: what its map shows while it has no
 * stops (DestinationsService.viewOf).
 */
export function toTripDto(
  trip: TripWithDetails,
  myRole: TripRole | null,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string> = new Set(),
  likedIds: ReadonlySet<string> = new Set(),
  viewer: TripViewerState = NO_VIEWER_STATE,
  placeCovers: ReadonlyMap<string, PlaceCover> = new Map(),
  destinationView: Bbox | null = null,
): TripDto {
  const destination = toDestination(trip);
  const cover = tripCover(
    trip.days.flatMap((day) => day.markers),
    trip.photos[0],
    signer,
    hiddenUserIds,
    placeCovers,
  );
  return {
    id: trip.id,
    title: trip.title,
    startDate: trip.startDate ? toCalendarDate(trip.startDate) : null,
    endDate: trip.endDate ? toCalendarDate(trip.endDate) : null,
    daysLocked: tripDaysLocked(trip),
    destination: destination && {
      name: destination.name,
      location: destination.location,
      view: destinationView && {
        west: destinationView.minLng,
        south: destinationView.minLat,
        east: destinationView.maxLng,
        north: destinationView.maxLat,
      },
    },
    visibility: trip.visibility,
    owner: toUserSummary(trip.owner, signer),
    myRole: myRole ?? 'viewer',
    members: trip.members
      .filter((member) => !hiddenUserIds.has(member.userId))
      .map((member) => ({
        user: toUserSummary(member.user, signer),
        role: member.role,
      })),
    likeCount: trip.likeCount,
    likedByMe: likedIds.has(trip.id),
    saveCount: trip._count.saves,
    savedByMe: viewer.savedByMe,
    myJoinRequest: viewer.joinRequest,
    pendingJoinRequestCount: myRole === 'owner' ? trip._count.joinRequests : 0,
    hidden: viewer.hidden,
    coverPhotoId: cover?.id ?? null,
    coverThumbUrl: cover?.thumbUrl ?? null,
    days: trip.days.map((day) => ({
      id: day.id,
      position: day.position,
      date: dayDate(trip, day.position),
      markers: day.markers.map((marker) =>
        toMarkerDto(
          marker,
          signer,
          hiddenUserIds,
          likedIds,
          placeCovers,
          viewer.userId,
          viewer.hiddenStops,
        ),
      ),
    })),
    createdAt: trip.createdAt.toISOString(),
    updatedAt: trip.updatedAt.toISOString(),
  };
}

/** The trip's stops (in trip order) with what the card image needs: their covers and how hot their places are. */
export const TRIP_COVER_MARKER = {
  where: { hiddenAt: null },
  orderBy: [{ day: { position: 'asc' } }, { position: 'asc' }, { id: 'asc' }],
  select: {
    id: true,
    placeId: true,
    coverPhotoId: true,
    coverPhoto: MARKER_INCLUDE.coverPhoto,
    place: { select: { popularity: true, prominence: true } },
  },
} satisfies Prisma.Trip$markersArgs;

type FirstPhoto = { id: string; uploaderId: string; hasCard: boolean };

type CoverStop = Parameters<typeof stopCover>[0] & {
  placeId: string;
  place: { popularity: number; prominence: number };
};

/**
 * [stops] (in trip order) hottest first: the most flames on the place, then the
 * highest map rank (QRank prominence, for OSM places without flames), then the
 * earlier stop. The trip card takes its image from the first one with an image
 * (Shahin, 2026-11-30).
 */
export function hottestFirst<T extends CoverStop>(stops: readonly T[]): T[] {
  return stops
    .map((stop, order) => ({ stop, order }))
    .sort(
      (a, b) =>
        b.stop.place.popularity - a.stop.place.popularity ||
        b.stop.place.prominence - a.stop.place.prominence ||
        a.order - b.order,
    )
    .map(({ stop }) => stop);
}

/**
 * The places whose image the card may need: those of the hottest stops down to
 * the first one with a cover of its own, which ends the search (`tripCover`).
 */
export function coverCandidatePlaceIds(
  stops: readonly CoverStop[],
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  for (const stop of hottestFirst(stops)) {
    if (stopCover(stop, signer, hiddenUserIds)) break;
    ids.push(stop.placeId);
  }
  return ids;
}

/**
 * The trip card's image (Shahin, 2026-11-30): the pin image of the trip's
 * hottest stop that has one (`hottestFirst`), across the whole trip: its own
 * cover (its best trip photo), else its place's image (`placeCovers`, a public
 * photo or Commons). A stop's own cover doesn't win over a hotter stop. With no stop image at all,
 * [firstPhoto] (`TRIP_FIRST_PHOTO`), else none (the app's map icon).
 */
function tripCover(
  stops: readonly CoverStop[],
  firstPhoto: FirstPhoto | undefined,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string>,
  placeCovers: ReadonlyMap<string, PlaceCover>,
): Pick<PlaceCover, 'id' | 'thumbUrl' | 'cardUrl'> | null {
  for (const stop of hottestFirst(stops)) {
    const cover =
      stopCover(stop, signer, hiddenUserIds) ?? placeCovers.get(stop.placeId);
    if (cover) return cover;
  }
  if (firstPhoto && !hiddenUserIds.has(firstPhoto.uploaderId)) {
    return {
      id: firstPhoto.id,
      thumbUrl: thumbUrl(signer, firstPhoto.id),
      cardUrl: cardUrl(signer, firstPhoto),
    };
  }
  return null;
}

export type TripWithCounts = Trip & {
  owner: Summary;
  _count: { days: number; markers: number; members: number; saves: number };
  saves: { userId: string }[];
  markers: Prisma.MarkerGetPayload<{
    select: typeof TRIP_COVER_MARKER.select;
  }>[];
  photos: FirstPhoto[];
};

export function toTripSummaryDto(
  trip: TripWithCounts,
  role: TripRole | null,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string> = new Set(),
  likedIds: ReadonlySet<string> = new Set(),
  placeCovers: ReadonlyMap<string, PlaceCover> = new Map(),
  withMySpots: ReadonlySet<string> = new Set(),
  hiddenInfo: ReadonlyMap<string, HiddenInfoDto> = new Map(),
): TripSummaryDto {
  const cover = tripCover(
    trip.markers,
    trip.photos[0],
    signer,
    hiddenUserIds,
    placeCovers,
  );
  return {
    id: trip.id,
    title: trip.title,
    startDate: trip.startDate ? toCalendarDate(trip.startDate) : null,
    endDate: trip.endDate ? toCalendarDate(trip.endDate) : null,
    daysLocked: tripDaysLocked(trip),
    visibility: trip.visibility,
    owner: toUserSummary(trip.owner, signer),
    role: role ?? 'viewer',
    coverPhotoId: cover?.id ?? null,
    coverThumbUrl: cover?.thumbUrl ?? null,
    coverCardUrl: cover?.cardUrl ?? null,
    dayCount: trip._count.days,
    markerCount: trip._count.markers,
    editorCount: trip._count.members,
    hasMySpots: withMySpots.has(trip.id),
    likeCount: trip.likeCount,
    likedByMe: likedIds.has(trip.id),
    saveCount: trip._count.saves,
    savedByMe: trip.saves.length > 0,
    hidden: hiddenInfo.get(trip.id) ?? null,
    createdAt: trip.createdAt.toISOString(),
    updatedAt: trip.updatedAt.toISOString(),
  };
}

/** What every trip list (mine, Explore, profiles) loads per trip. */
export function tripSummaryInclude(userId: string) {
  return {
    owner: { select: USER_SUMMARY_SELECT },
    members: { where: { userId }, select: { role: true } },
    saves: { where: { userId }, select: { userId: true } },
    _count: {
      select: {
        days: true,
        markers: true,
        members: { where: { role: 'editor' } },
        saves: true,
      },
    },
    markers: TRIP_COVER_MARKER,
    photos: TRIP_FIRST_PHOTO,
  } satisfies Prisma.TripInclude;
}

type SummaryRow = TripWithCounts & { members: { role: TripRole }[] };

/** Summaries for one viewer: hides covers across blocks, fills likedByMe and the card images. */
export async function toTripSummaries(
  db: Pick<
    Prisma.TransactionClient,
    'block' | 'like' | 'marker' | 'userStrike' | 'appeal'
  >,
  signer: UrlSigner,
  covers: Pick<PlaceCoversService, 'coversOf'>,
  userId: string,
  rows: SummaryRow[],
): Promise<TripSummaryDto[]> {
  const [hidden, liked, withMySpots, mineHidden] = await Promise.all([
    BlocksService.blockedAmong(
      db,
      userId,
      rows.flatMap((row) => [
        ...row.markers.flatMap(coverPeople),
        ...row.photos.map((photo) => photo.uploaderId),
      ]),
    ),
    likedAmong(db, userId, { type: 'trip', ids: rows.map((row) => row.id) }),
    tripsWithMySpots(
      db,
      userId,
      rows.map((row) => row.id),
    ),
    myHiddenTrips(db, userId, rows),
  ]);
  // Only the places a card may still need: down to each trip's hottest stop with a cover of its own.
  const placeCovers = await covers.coversOf(
    userId,
    rows.flatMap((row) => coverCandidatePlaceIds(row.markers, signer, hidden)),
  );
  return rows.map((row) =>
    toTripSummaryDto(
      row,
      row.members[0]?.role ?? null,
      signer,
      hidden,
      liked,
      placeCovers,
      withMySpots,
      mineHidden,
    ),
  );
}

/**
 * The trips among `tripIds` with a stop at a spot `userId` made that is in their
 * Spots: deleting one says those spots stay there (Shahin, 2026-12-05). A trip
 * spot (private) is not in Spots and goes with its last stop (2026-12-13).
 */
async function tripsWithMySpots(
  db: Pick<Prisma.TransactionClient, 'marker'>,
  userId: string,
  tripIds: string[],
): Promise<ReadonlySet<string>> {
  if (tripIds.length === 0) return new Set();
  const rows = await db.marker.groupBy({
    by: ['tripId'],
    where: {
      tripId: { in: tripIds },
      // Custom spots only: an address from search goes with its last stop.
      place: {
        createdById: userId,
        source: 'user',
        osmType: null,
        mapState: { not: 'private' },
      },
    },
  });
  return new Set(rows.map((row) => row.tripId));
}
