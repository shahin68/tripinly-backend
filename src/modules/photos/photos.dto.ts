import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Photo, PhotoStatus } from '../../generated/prisma/client';
import { HiddenInfoDto } from '../moderation/hidden-info';
import { ImageCreditDto } from '../places/places.dto';
import {
  toUserSummary,
  USER_SUMMARY_SELECT,
  UserSummaryDto,
  type UserSummaryRow,
} from '../users/user-summary';
import { photoKeys, type UrlSigner } from './photo-keys';

/** HEIC isn't decodable by our image library; the app converts to JPEG before upload. */
export const PHOTO_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;
export type PhotoMimeType = (typeof PHOTO_MIME_TYPES)[number];
export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
/** A place's album page when none is asked for; the album itself has no cap (Shahin 2026-12-19). */
export const PLACE_ALBUM_PAGE = 100;

export class PlaceAlbumQueryDto {
  @ApiPropertyOptional({
    minimum: 0,
    default: 0,
    description: 'Photos to skip: the count already loaded',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: PLACE_ALBUM_PAGE,
    default: PLACE_ALBUM_PAGE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(PLACE_ALBUM_PAGE)
  limit?: number;
}

export const PHOTO_SOURCES = ['user', 'commons'] as const;
export type PhotoSource = (typeof PHOTO_SOURCES)[number];

export class UploadUrlRequestDto {
  @ApiProperty({
    enum: PHOTO_MIME_TYPES,
    description: 'Other types → 415 UNSUPPORTED_MEDIA_TYPE',
  })
  @IsString()
  @MaxLength(100)
  mimeType: string;

  @ApiProperty({
    example: 2_400_000,
    description: `Size of the file to upload. Over ${MAX_PHOTO_BYTES} bytes → 413 UPLOAD_TOO_LARGE`,
  })
  @IsInt()
  @Min(1)
  bytes: number;
}

export class PhotoDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The stop of a trip photo; null for a place photo or a profile photo',
  })
  markerId: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The place of a place photo; null for a trip photo or a profile photo',
  })
  placeId: string | null;

  @ApiProperty({
    enum: ['pending_upload', 'processing', 'ready', 'failed'],
    description:
      'Only ready photos are shown to viewers; editors also see processing and failed ones',
  })
  status: PhotoStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '256 px square, signed, valid ≥ 1 h; null until ready',
  })
  thumbUrl: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '≤ 1600 px long edge, signed, valid ≥ 1 h; null until ready',
  })
  displayUrl: string | null;

  @ApiProperty({ type: Number, nullable: true })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true })
  height: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Where the square thumb was cut along the long side: 0 left or top, 0.5 middle, 1 right or bottom. Line the full picture up with the thumb tile with it; null (not known yet) means the middle',
  })
  thumbCrop: number | null;

  @ApiProperty({ description: 'Gallery order, 0-based; 0 for place photos' })
  position: number;

  @ApiProperty()
  likeCount: number;

  @ApiProperty()
  likedByMe: boolean;

  @ApiProperty({ type: UserSummaryDto, nullable: true })
  uploader: UserSummaryDto | null;

  @ApiProperty()
  createdAt: string;

  @ApiProperty({
    enum: PHOTO_SOURCES,
    description:
      "`user`: uploaded by someone in the app. `commons`: one of a place's Wikimedia Commons images, only in a place's Photos list; like it with targetType place_image, and show its credit",
  })
  source: PhotoSource;

  @ApiProperty({
    type: ImageCreditDto,
    nullable: true,
    description:
      'Commons images only: show "© author · licence · Wikimedia Commons" with it. Null for photos people uploaded',
  })
  credit: ImageCreditDto | null;

  @ApiProperty({
    type: HiddenInfoDto,
    nullable: true,
    description:
      "My own photo hidden after reports (only I still see it, wherever it was): why and its appeal, so the apps mark it and offer Appeal (Shahin, 2026-12-13). Null for everything else, and always for someone else's photo",
  })
  hidden: HiddenInfoDto | null;
}

export class UploadUrlResponseDto {
  @ApiProperty({
    type: PhotoDto,
    description: 'The new photo, status pending_upload',
  })
  photo: PhotoDto;

  @ApiProperty({
    description: 'PUT the file here with exactly the headers below',
  })
  uploadUrl: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { 'Content-Type': 'image/jpeg', 'Content-Length': '2400000' },
    description: 'Send these headers with the PUT',
  })
  uploadHeaders: Record<string, string>;

  @ApiProperty({
    description: 'The upload URL stops working after this (10 minutes)',
  })
  expiresAt: string;
}

export class RemoveTripPhotoParamDto {
  @ApiProperty({ format: 'uuid', description: 'The stop' })
  @IsUUID()
  id: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  photoId: string;
}

/** A stop's Photos sheet (Two worlds, 2026-12-13): its trip album, and its place's public album, never mixed. */
export class StopPhotosDto {
  @ApiProperty({
    type: [PhotoDto],
    description:
      "The stop's trip album: members' uploads still processing or failed first (newest first), then the trip owner's photos, then members', each most liked, then first uploaded. Only members add here",
  })
  trip: PhotoDto[];

  @ApiProperty({
    type: [PhotoDto],
    description:
      "The place's public album, read only here: people's public photos most liked, then first uploaded, then its Commons images. Empty for a trip spot (a spot not on the map) and a hidden one. Public photos are added on the place outside trips (POST /places/{id}/photos/upload-url)",
  })
  public: PhotoDto[];

  @ApiProperty({
    description:
      'The place has a public album (an OSM place, or a spot on the map): the apps show it, empty too, with where to add to it. False for a trip spot (not on the map) or a hidden one',
  })
  hasPublicAlbum: boolean;
}

/** Where one of my photos shows now: a trip stop, or a place's public album. */
export class PhotoShownInDto {
  @ApiProperty({
    enum: ['stop', 'place'],
    description:
      '`stop`: in a trip album (tripId, dayId, markerId). `place`: in the public album of placeId',
  })
  kind: 'stop' | 'place';

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  tripId: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  dayId: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  markerId: string | null;

  @ApiProperty({ format: 'uuid' })
  placeId: string;

  @ApiProperty({ description: "The stop's or place's name" })
  name: string;
}

/** A photo in a profile's Photos tab. */
export class ProfilePhotoDto extends PhotoDto {
  @ApiProperty({
    type: PhotoShownInDto,
    nullable: true,
    description:
      'Where it shows now; null when it shows nowhere (its stop, day, trip or place is gone, its uploader left the trip or the owner removed it, or its spot is off the map). Only the uploader ever sees those',
  })
  shownIn: PhotoShownInDto | null;
}

export class ProfilePhotoPageDto {
  @ApiProperty({ type: [ProfilePhotoDto] })
  items: ProfilePhotoDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}

export type PhotoWithUploader = Photo & {
  uploader: UserSummaryRow;
};

export const PHOTO_INCLUDE = {
  uploader: { select: USER_SUMMARY_SELECT },
} as const;

export function toPhotoDto(
  photo: PhotoWithUploader,
  signer: UrlSigner,
  hiddenUserIds: ReadonlySet<string> = new Set(),
  likedIds: ReadonlySet<string> = new Set(),
  hiddenInfo: ReadonlyMap<string, HiddenInfoDto> = new Map(),
): PhotoDto {
  const keys = photoKeys(photo.id);
  const ready = photo.status === 'ready';
  return {
    id: photo.id,
    markerId: photo.markerId,
    placeId: photo.placeId,
    status: photo.status,
    thumbUrl: ready ? signer.signedGetUrl(keys.thumb) : null,
    displayUrl: ready ? signer.signedGetUrl(keys.display) : null,
    width: photo.width,
    height: photo.height,
    thumbCrop: photo.thumbCrop,
    position: photo.position,
    likeCount: photo.likeCount,
    likedByMe: likedIds.has(photo.id),
    uploader: hiddenUserIds.has(photo.uploaderId)
      ? null
      : toUserSummary(photo.uploader, signer),
    createdAt: photo.createdAt.toISOString(),
    source: 'user',
    credit: null,
    hidden: hiddenInfo.get(photo.id) ?? null,
  };
}
