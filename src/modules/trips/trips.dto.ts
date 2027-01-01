import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { Page } from '../../common/pagination/pagination';
import { LocationDto, MarkerDto } from '../markers/markers.dto';
import { HiddenInfoDto } from '../moderation/hidden-info';
import { SearchCityDto } from '../places/places.dto';
import { UserSummaryDto } from '../users/user-summary';
import { VISIBILITIES, type VisibilityValue } from '../users/users.dto';
import { MAX_USERNAMES_PER_REQUEST } from './trip-limits';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const TRIP_ROLES = ['owner', 'editor'] as const;
export const MY_ROLES = ['owner', 'editor', 'viewer'] as const;
export const JOIN_REQUEST_STATUSES = ['pending', 'declined'] as const;
export type JoinRequestStatusValue = (typeof JOIN_REQUEST_STATUSES)[number];

export class DestinationDto {
  @ApiProperty({ minLength: 1, maxLength: 200, example: 'Paris' })
  @Transform(trim)
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiProperty({ type: LocationDto })
  @IsObject()
  @ValidateNested()
  @Type(() => LocationDto)
  location: LocationDto;
}

/** The destination as a trip answers it. */
export class TripDestinationDto extends DestinationDto {
  @ApiProperty({
    type: () => SearchCityDto,
    nullable: true,
    description:
      'What the map shows while the trip has no stops: a city around its centre, wider the more people live there, a country or region whole. Null for a trip with stops and when unknown: the app then opens on `location` (Shahin, 2027-01-01)',
  })
  view: SearchCityDto | null;
}

export class CreateTripDto {
  @ApiProperty({ minLength: 1, maxLength: 100, example: 'Vienna weekend' })
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  title: string;

  @ApiProperty({
    example: '2026-10-09',
    description:
      'Required (Shahin 2026-12-03: Explore places every trip by its dates)',
  })
  @Matches(DATE)
  startDate: string;

  @ApiPropertyOptional({
    example: '2026-10-11',
    description:
      'One day is created per date (at most APP_TRIP_MAX_DAYS); without it the trip has one day',
  })
  @IsOptional()
  @Matches(DATE)
  endDate?: string;

  @ApiPropertyOptional({
    enum: VISIBILITIES,
    description:
      'Defaults to private: new trips start private, going public is a choice per trip (Shahin, 2026-12-25)',
  })
  @IsOptional()
  @IsIn(VISIBILITIES)
  visibility?: VisibilityValue;

  @ApiPropertyOptional({
    type: DestinationDto,
    description:
      'Where the trip goes, e.g. a city from GET /places/search. The map opens there while the trip has no markers',
  })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => DestinationDto)
  destination?: DestinationDto;

  @ApiPropertyOptional({
    type: [String],
    maxItems: MAX_USERNAMES_PER_REQUEST,
    description:
      'Added as editors. The trip holds at most APP_TRIP_MAX_MEMBERS people (default 50), owner included',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_USERNAMES_PER_REQUEST)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  memberUsernames?: string[];
}

export class UpdateTripDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  title?: string;

  @ApiPropertyOptional({
    example: '2026-10-09',
    description:
      'Moves the trip. Dates can no longer be removed (null gives 400, Shahin 2026-12-03)',
  })
  @ValidateIf((o: UpdateTripDto) => o.startDate !== undefined)
  @Matches(DATE)
  startDate?: string;

  @ApiPropertyOptional({
    type: String,
    example: '2026-10-11',
    description:
      'Resizes the trip: adds empty days, or removes trailing days if they have no markers (else 400 fields.endDate = ["daysNotEmpty"])',
  })
  @IsOptional()
  @Matches(DATE)
  endDate?: string;

  @ApiPropertyOptional({ enum: VISIBILITIES })
  @IsOptional()
  @IsIn(VISIBILITIES)
  visibility?: VisibilityValue;

  @ApiPropertyOptional({
    type: DestinationDto,
    nullable: true,
    description: 'null removes the destination',
  })
  @ValidateIf(
    (o: UpdateTripDto) => o.destination !== null && o.destination !== undefined,
  )
  @IsObject()
  @ValidateNested()
  @Type(() => DestinationDto)
  destination?: DestinationDto | null;
}

export class TripMemberDto {
  @ApiProperty({ type: UserSummaryDto })
  user: UserSummaryDto;

  @ApiProperty({ enum: TRIP_ROLES })
  role: (typeof TRIP_ROLES)[number];
}

export class TripDayDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    description: '0-based; the client shows "Day n" as position + 1',
  })
  position: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-10-09',
    description: 'startDate + position, or null',
  })
  date: string | null;

  @ApiProperty({ type: [MarkerDto] })
  markers: MarkerDto[];
}

export class TripDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ type: String, nullable: true, example: '2026-10-09' })
  startDate: string | null;

  @ApiProperty({ type: String, nullable: true, example: '2026-10-11' })
  endDate: string | null;

  @ApiProperty({
    description:
      "The trip has ended (from two days after its last day, as Explore counts finished trips): its dates can't change and days can't be added or deleted (409 TRIP_DAYS_LOCKED). Stops, photos, comments, title and privacy stay open. Never true for a trip without dates (Shahin, 2026-12-25)",
  })
  daysLocked: boolean;

  @ApiProperty({ type: TripDestinationDto, nullable: true })
  destination: TripDestinationDto | null;

  @ApiProperty({ enum: VISIBILITIES })
  visibility: VisibilityValue;

  @ApiProperty({ type: UserSummaryDto })
  owner: UserSummaryDto;

  @ApiProperty({ enum: MY_ROLES })
  myRole: (typeof MY_ROLES)[number];

  @ApiProperty({ type: [TripMemberDto] })
  members: TripMemberDto[];

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      "The trip card's image, as on trip summaries: the first stop's picked cover, else the trip's first photo",
  })
  coverPhotoId: string | null;

  @ApiProperty({ type: String, nullable: true })
  coverThumbUrl: string | null;

  @ApiProperty()
  likeCount: number;

  @ApiProperty()
  likedByMe: boolean;

  @ApiProperty({ description: 'People who saved the trip' })
  saveCount: number;

  @ApiProperty({ description: 'The trip is in my trips as a saved trip' })
  savedByMe: boolean;

  @ApiProperty({
    enum: JOIN_REQUEST_STATUSES,
    nullable: true,
    description:
      'My request to join: pending until the owner decides; declined stays declined. Null when I have none (also once accepted: I am a member then).',
  })
  myJoinRequest: JoinRequestStatusValue | null;

  @ApiProperty({
    description: 'Requests waiting for the owner; 0 for everyone else',
  })
  pendingJoinRequestCount: number;

  @ApiProperty({
    type: HiddenInfoDto,
    nullable: true,
    description:
      'My own trip hidden after reports (only I still see it): why and its appeal, so the app marks it and offers Appeal in its menu (Shahin, 2026-12-13). Null otherwise, and always for everyone else',
  })
  hidden: HiddenInfoDto | null;

  @ApiProperty({ type: [TripDayDto] })
  days: TripDayDto[];

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

export class TripSummaryDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ type: String, nullable: true })
  startDate: string | null;

  @ApiProperty({ type: String, nullable: true })
  endDate: string | null;

  @ApiProperty({
    description:
      "The trip has ended (from two days after its last day, as Explore counts finished trips): its dates can't change and days can't be added or deleted (409 TRIP_DAYS_LOCKED). Stops, photos, comments, title and privacy stay open. Never true for a trip without dates (Shahin, 2026-12-25)",
  })
  daysLocked: boolean;

  @ApiProperty({ enum: VISIBILITIES })
  visibility: VisibilityValue;

  @ApiProperty({ type: UserSummaryDto })
  owner: UserSummaryDto;

  @ApiProperty({ enum: MY_ROLES })
  role: (typeof MY_ROLES)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The image shown as coverThumbUrl, cached by this id since the URL is re-signed: the first stop's picked cover (a photo or Commons image), else the trip's first photo",
    format: 'uuid',
  })
  coverPhotoId: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'First cover photo in the trip (from stage 5)',
  })
  coverThumbUrl: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The cover at up to 640 px square, the thumbnail's cut, for Explore's cards; signed, valid ≥ 1 h. Null without a cover, and while the worker hasn't made this copy yet: show coverThumbUrl then, cached as a thumbnail",
  })
  coverCardUrl: string | null;

  @ApiProperty()
  dayCount: number;

  @ApiProperty()
  markerCount: number;

  @ApiProperty({
    description:
      'People the trip is shared with as editors (the owner not counted)',
  })
  editorCount: number;

  @ApiProperty({
    description:
      "The trip has a stop at a spot the viewer made that is in their Spots (ever on Spotlight; a private trip spot goes with its last stop, 2026-12-13): deleting the trip says those spots stay in the viewer's Spots (2026-12-05)",
  })
  hasMySpots: boolean;

  @ApiProperty()
  likeCount: number;

  @ApiProperty()
  likedByMe: boolean;

  @ApiProperty({ description: 'People who saved the trip' })
  saveCount: number;

  @ApiProperty({
    description:
      'In my trips because I saved it (role is viewer then, unless I am also a member)',
  })
  savedByMe: boolean;

  @ApiProperty({
    type: HiddenInfoDto,
    nullable: true,
    description:
      'My own trip hidden after reports (only I still see it, in my trips and my profile): why and its appeal, shown as a crossed-out eye (Shahin, 2026-12-13). Null otherwise, and always for everyone else',
  })
  hidden: HiddenInfoDto | null;

  @ApiProperty({
    description: 'When the trip was created (apps show "3 days ago")',
  })
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

export class TripSummaryPageDto implements Page<TripSummaryDto> {
  @ApiProperty({ type: [TripSummaryDto] })
  items: TripSummaryDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}

export class MeStatsDto {
  @ApiProperty({ description: 'Trips I own or collaborate on' })
  tripCount: number;

  @ApiProperty({ description: 'Markers I created' })
  markerCount: number;

  @ApiProperty({ description: 'Photos I uploaded (from stage 5)' })
  photoCount: number;
}

export class AddMemberDto {
  @ApiProperty({ example: 'anna.n' })
  @IsString()
  @MaxLength(60)
  username: string;
}

export class AddMembersDto {
  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: MAX_USERNAMES_PER_REQUEST,
    example: ['anna.n', 'jonas.k'],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_USERNAMES_PER_REQUEST)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  usernames: string[];
}

export class TripMembersDto {
  @ApiProperty({ type: [TripMemberDto] })
  items: TripMemberDto[];
}

export class MemberParamsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  userId: string;
}

export class JoinRequestDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  tripId: string;

  @ApiProperty({ type: UserSummaryDto, description: 'Who asked to join' })
  user: UserSummaryDto;

  @ApiProperty({ enum: JOIN_REQUEST_STATUSES })
  status: JoinRequestStatusValue;

  @ApiProperty()
  createdAt: string;
}

export class JoinRequestPageDto implements Page<JoinRequestDto> {
  @ApiProperty({ type: [JoinRequestDto] })
  items: JoinRequestDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}
