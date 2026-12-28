import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { PlaceCategory, Prisma } from '../../generated/prisma/client';
import { HiddenInfoDto } from '../moderation/hidden-info';
import { cardUrl, thumbUrl, type UrlSigner } from '../photos/photo-keys';
import type { PlaceCover } from '../places/place-covers.service';
import { PUBLIC_STOP_WHERE } from '../places/popularity';
import {
  toUserSummary,
  USER_SUMMARY_SELECT,
  UserSummaryDto,
} from '../users/user-summary';
import { isListed } from '../places/spot-rules';
import { canTurnIntoSpot, isCustomSpot } from '../places/spot-sql';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export const OSM_TYPES = ['node', 'way', 'relation'] as const;
export const PLACE_CATEGORIES = [
  'cafe',
  'restaurant',
  'bar',
  'attraction',
  'museum',
  'historic',
  'park',
  'nature',
  'landmark',
  'other',
  'bakery',
  'fast_food',
  'viewpoint',
  'beach',
  'entertainment',
  'shopping',
  'stay',
  'transport',
  'cinema',
  'nightlife',
  'health',
  'pharmacy',
  'groceries',
  'market',
  'sports',
  'spa',
  'zoo',
  'kids',
  'library',
  'camping',
  'winery',
  'parking',
  'fuel',
  'money',
  'toilets',
  'rental',
  'photo_spot',
  'romantic',
  'education',
  'public_office',
] as const;

export class LocationDto {
  @ApiProperty({ example: 48.2082, minimum: -90, maximum: 90 })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 16.3738, minimum: -180, maximum: 180 })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng: number;
}

export class CreateMarkerDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Client-chosen ID, so the app can show the marker before the response; 409 ID_CONFLICT if taken',
  })
  @IsOptional()
  @IsUUID('all')
  id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'A place from our in-view, search or along-the-way results. Omit when sending location.',
  })
  @ValidateIf(
    (o: CreateMarkerDto) => o.placeId !== undefined || o.location === undefined,
  )
  @IsUUID()
  placeId?: string;

  @ApiPropertyOptional({
    minLength: 1,
    maxLength: 120,
    description:
      'With location: the custom pin or Photon result name; leave it out for a tap on the map and the server names the stop. With placeId, overrides the place name.',
  })
  @ValidateIf((o: CreateMarkerDto) => o.name !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @ApiPropertyOptional({
    type: LocationDto,
    description: 'Custom pin or Photon result. Omit when sending placeId.',
  })
  @ValidateIf(
    (o: CreateMarkerDto) => o.location !== undefined || o.placeId === undefined,
  )
  @ValidateNested()
  @Type(() => LocationDto)
  location?: LocationDto;

  @ApiPropertyOptional({
    enum: OSM_TYPES,
    description: 'From a Photon result, with osmId',
  })
  @ValidateIf(
    (o: CreateMarkerDto) => o.osmType !== undefined || o.osmId !== undefined,
  )
  @IsIn(OSM_TYPES)
  osmType?: (typeof OSM_TYPES)[number];

  @ApiPropertyOptional({
    type: String,
    example: '240109189',
    description: 'From a Photon result, with osmType',
  })
  @ValidateIf(
    (o: CreateMarkerDto) => o.osmType !== undefined || o.osmId !== undefined,
  )
  @Matches(/^[1-9]\d{0,18}$/)
  osmId?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'cafe',
    description:
      'Category for a new place, a key from app-config `placeKinds`; defaults to other',
  })
  @IsOptional()
  @IsIn(PLACE_CATEGORIES)
  category?: (typeof PLACE_CATEGORIES)[number];

  @ApiPropertyOptional({
    format: 'uuid',
    deprecated: true,
    description:
      'Ignored: people cannot tie a spot to a brand; brand stores come only from the OpenStreetMap import (decision 2026-11-23). Still accepted so older app builds that send it are not refused; to be removed before release.',
  })
  @IsOptional()
  @IsUUID()
  brandId?: string;

  @ApiPropertyOptional({ example: '14:30', description: 'Local time HH:mm' })
  @IsOptional()
  @Matches(TIME_PATTERN)
  time?: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: 1000,
    description:
      'A new custom spot only: its description, at most APP_SPOT_DESCRIPTION_MAX_CHARS (app-config spotDescriptionMaxChars), else VALIDATION_FAILED. Ignored when the stop joins an existing place',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'Ignored (Two worlds, 2026-12-13): a spot made in a trip is a trip spot, only in its trips; Put on Spotlight is POST /places/{id}/publish, and POST /spots makes a spot on Spotlight. Still accepted so older app builds that send it are not refused',
  })
  @IsOptional()
  @IsBoolean()
  putOnMap?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'Ignored with putOnMap (Two worlds, 2026-12-13): a trip spot runs no similar-spot check. Still accepted for older app builds',
  })
  @IsOptional()
  @IsBoolean()
  newSpotConfirmed?: boolean;

  @ApiPropertyOptional({
    minimum: 0,
    description: 'Insert position in the day; appended when omitted',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  position?: number;
}

export class UpdateMarkerDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 120 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: '09:15' })
  @ValidateIf((o: UpdateMarkerDto) => o.time !== null && o.time !== undefined)
  @Matches(TIME_PATTERN)
  time?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Link to another existing place',
  })
  @IsOptional()
  @IsUUID()
  placeId?: string;

  @ApiPropertyOptional({
    type: LocationDto,
    description: 'Move the pin; the place is matched again',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => LocationDto)
  location?: LocationDto;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Move to another day of the same trip',
  })
  @IsOptional()
  @IsUUID()
  dayId?: string;

  @ApiPropertyOptional({
    minimum: 0,
    description: 'Position in the (target) day',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  position?: number;
}

export class CopyMarkerDto {
  @ApiProperty({
    format: 'uuid',
    description: 'A day of a trip I own or edit',
  })
  @IsUUID()
  dayId: string;

  @ApiPropertyOptional({
    minimum: 0,
    description: 'Insert position in the day; appended when omitted',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  position?: number;
}

export class MarkerOrderDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    description: "All of the day's marker IDs in the new order",
  })
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  markerIds: string[];
}

export class MarkerDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  tripId: string;

  @ApiProperty({ format: 'uuid' })
  dayId: string;

  @ApiProperty({ format: 'uuid' })
  placeId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({
    type: String,
    example: 'cafe',
    description:
      "The stop's place's kind, so the apps show its icon without loading the place. A place kind key from app-config `placeKinds`; can be one the app does not know yet (shown as Spot)",
  })
  category: PlaceCategory;

  @ApiProperty({ type: LocationDto })
  location: LocationDto;

  @ApiProperty({ type: String, nullable: true, example: '14:30' })
  time: string | null;

  @ApiProperty()
  position: number;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      "The image the stop's pin shows, cached by this id: the cover picked from the stop's photo grid (a photo or a Commons image), else the place's image. Null when there is neither",
  })
  coverPhotoId: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Its thumbnail; signed URL, expires after ~1 h',
  })
  coverThumbUrl: string | null;

  @ApiProperty()
  photoCount: number;

  @ApiProperty({
    description:
      "How many people marked the place hot: a stop's flame marks its place, so every stop at a place shows the same count",
  })
  hotCount: number;

  @ApiProperty({ description: 'I marked the place hot' })
  hotByMe: boolean;

  @ApiProperty({
    description:
      'Anyone may flame the place: false only for a custom spot that is only in private trips and a hidden one. The app shows the flame and its count (0 too) whenever this is true',
  })
  showsHot: boolean;

  @ApiProperty({
    description:
      "showsHot, and I'm not the spot's maker (their flame never counts): the flame is a button. False with showsHot true: the count shows, greyed or plain",
  })
  canMarkHot: boolean;

  @ApiProperty({
    description:
      "The stop's custom spot is on the public map (new, hot or public) and its maker is on this trip: the globe marks on the stop card, plan chip, Photos sheet and pin, which the app shows to the trip's people only. False for OSM places and on other people's trips with the spot (Shahin, 2026-11-30)",
  })
  spotOnMap: boolean;

  @ApiProperty({
    description:
      "Only to the spot's maker: reports hid the stop's spot (the small hidden mark after its name). Everyone else sees a normal stop",
  })
  spotHidden: boolean;

  @ApiProperty({
    description:
      "Only to the spot's maker: the stop's spot is a trip spot, never put on Spotlight. It goes with its last stop, with the photos of whoever deletes that stop (2026-12-13), so the app's delete dialog says so. False for everyone else",
  })
  spotPrivate: boolean;

  @ApiProperty({
    description:
      'Only to whoever added the stop, while they can still edit the trip: its place is a quick tap or an address, no spot yet, so the app offers Put on Spotlight (POST /markers/{id}/spot turns it into their spot, Shahin 2026-12-17). False for everyone else and in live events',
  })
  canBecomeSpot: boolean;

  @ApiProperty({
    type: HiddenInfoDto,
    nullable: true,
    description:
      'The stop itself hidden after reports, only to whoever added it (only they still see it): why and its appeal, so the app marks it and offers Appeal (Shahin, 2026-12-13). Null otherwise, and always for everyone else',
  })
  hidden: HiddenInfoDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "Who made the stop's custom spot (null for OSM places, a deleted spot's copy, or a maker with a block either way): the app's delete dialogs say what happens to the viewer's own spots (2026-12-05)",
  })
  spotMadeById: string | null;

  @ApiProperty({
    description:
      "Photos in the custom spot's public album (anyone's, added from the spot on the map). 0 for OSM places",
  })
  spotPhotoCount: number;

  @ApiProperty()
  commentCount: number;

  @ApiProperty({
    type: UserSummaryDto,
    nullable: true,
    description: 'Null after the creator deleted their account',
  })
  createdBy: UserSummaryDto | null;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

export const MARKER_INCLUDE = {
  createdBy: { select: USER_SUMMARY_SELECT },
  coverPhoto: {
    select: {
      uploaderId: true,
      hiddenAt: true,
      hasCard: true,
      uploader: { select: { status: true } },
    },
  },
  // Its kind, and whether the place is public, for canMarkHot (see PlaceMatchingService.isLikeable).
  place: {
    select: {
      source: true,
      osmType: true,
      category: true,
      popularity: true,
      flameCount: true,
      prominence: true,
      mapState: true,
      createdById: true,
      communityAt: true,
      spotDeletedAt: true,
      markers: { where: PUBLIC_STOP_WHERE, select: { id: true }, take: 1 },
      // The spot's own photos (a maker's uploads once it's public), for the delete dialog.
      _count: {
        select: { photos: { where: { status: 'ready', hiddenAt: null } } },
      },
    },
  },
  // Its people, for spotOnMap: the globe only on a trip its spot's maker is on.
  trip: { select: { members: { select: { userId: true } } } },
  _count: {
    select: { photos: { where: { status: 'ready', hiddenAt: null } } },
  },
} satisfies Prisma.MarkerInclude;

export type MarkerWithCreator = Prisma.MarkerGetPayload<{
  include: typeof MARKER_INCLUDE;
}>;

/** What a stop's cover needs, also for the trip's card. */
type CoverFields = Pick<
  MarkerWithCreator,
  'id' | 'coverPhotoId' | 'coverPhoto'
>;

/** The person whose block with the viewer hides the stop's cover: its uploader. */
export function coverPeople(marker: Pick<CoverFields, 'coverPhoto'>): string[] {
  return marker.coverPhoto ? [marker.coverPhoto.uploaderId] : [];
}

/**
 * The stop's own cover (Two worlds, 2026-12-13): its best trip photo, kept by
 * the server (`refreshStopCovers`), while it may show: not hidden, by an
 * active account, and not across a block (`hiddenUserIds`, see
 * `coverPeople`). Otherwise the pin shows the place's image.
 */
export function stopCover(
  marker: CoverFields,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string>,
): Pick<PlaceCover, 'id' | 'thumbUrl' | 'cardUrl'> | null {
  const photo = marker.coverPhoto;
  if (!marker.coverPhotoId || !photo) return null;
  const visible =
    photo.hiddenAt === null &&
    photo.uploader.status === 'active' &&
    !hiddenUserIds.has(photo.uploaderId);
  return visible
    ? {
        id: marker.coverPhotoId,
        thumbUrl: thumbUrl(signer, marker.coverPhotoId),
        cardUrl: cardUrl(signer, {
          id: marker.coverPhotoId,
          hasCard: photo.hasCard,
        }),
      }
    : null;
}

/**
 * `hiddenUserIds`: people with a block with the viewer. They show as no
 * creator, and their cover isn't shown (see `stopCover`). `likedIds`:
 * targets the viewer liked (see `likedAmong`), here places. `placeCovers`:
 * the places' images for this viewer (`PlacesService.coversOf`), shown by a
 * stop without a cover of its own; left out in live events, which reach many
 * viewers. `viewerId`: who reads it (null in live events): the spot's maker
 * gets no flame button and sees its hidden mark.
 */
export function toMarkerDto(
  marker: MarkerWithCreator,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string> = new Set(),
  likedIds: ReadonlySet<string> = new Set(),
  placeCovers: ReadonlyMap<string, PlaceCover> = new Map(),
  viewerId: string | null = null,
  hiddenStops: ReadonlyMap<string, HiddenInfoDto> = new Map(),
): MarkerDto {
  const place = marker.place;
  const mine = place.createdById !== null && place.createdById === viewerId;
  const flammable =
    place.mapState !== 'hidden' &&
    (place.source === 'osm' ||
      place.mapState !== 'private' ||
      place.markers.length > 0);
  const creatorHidden =
    marker.createdById !== null && hiddenUserIds.has(marker.createdById);
  const cover =
    stopCover(marker, signer, hiddenUserIds) ??
    placeCovers.get(marker.placeId) ??
    null;
  return {
    id: marker.id,
    tripId: marker.tripId,
    dayId: marker.dayId,
    placeId: marker.placeId,
    name: marker.name,
    category: marker.place.category,
    location: { lat: marker.lat, lng: marker.lng },
    time: marker.time,
    position: marker.position,
    coverPhotoId: cover?.id ?? null,
    coverThumbUrl: cover?.thumbUrl ?? null,
    photoCount: marker._count.photos,
    hotCount: marker.place.flameCount,
    hotByMe: likedIds.has(marker.placeId),
    showsHot: flammable,
    canMarkHot: flammable && !mine,
    spotOnMap:
      isListed(place.mapState) &&
      marker.trip.members.some((member) => member.userId === place.createdById),
    spotHidden: mine && place.mapState === 'hidden',
    spotPrivate: mine && place.mapState === 'private',
    canBecomeSpot:
      viewerId !== null &&
      marker.createdById === viewerId &&
      marker.hiddenAt === null &&
      marker.trip.members.some((member) => member.userId === viewerId) &&
      canTurnIntoSpot(place),
    hidden: hiddenStops.get(marker.id) ?? null,
    spotMadeById:
      isCustomSpot(place) &&
      place.createdById !== null &&
      !hiddenUserIds.has(place.createdById)
        ? place.createdById
        : null,
    spotPhotoCount: place.source === 'user' ? place._count.photos : 0,
    commentCount: marker.commentCount,
    createdBy:
      marker.createdBy && !creatorHidden
        ? toUserSummary(marker.createdBy, signer)
        : null,
    createdAt: marker.createdAt.toISOString(),
    updatedAt: marker.updatedAt.toISOString(),
  };
}
