import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { MAX_PAGE_SIZE } from '../../common/pagination/pagination';
import { OSM_ATTRIBUTION, SpotDto } from '../places/places.dto';
import { TripSummaryDto } from '../trips/trips.dto';

export const EXPLORE_PERIODS = [
  'all',
  'year',
  'month',
  'week',
  'upcoming',
] as const;
export type ExplorePeriod = (typeof EXPLORE_PERIODS)[number];

export const EXPLORE_KINDS = ['all', 'trips', 'spots'] as const;
export type ExploreKindFilter = (typeof EXPLORE_KINDS)[number];

/** Explore's page: 30 items, at least APP_EXPLORE_MIN_PER_KIND of each kind under All. */
export const EXPLORE_PAGE_SIZE = 30;

const NUMBER = '-?\\d{1,3}(\\.\\d+)?';
const BBOX_PATTERN = new RegExp(`^${NUMBER},${NUMBER},${NUMBER},${NUMBER}$`);

export class ExploreQueryDto {
  @ApiPropertyOptional({
    enum: EXPLORE_KINDS,
    default: 'all',
    description:
      'all: trips and spots mixed (each page holds at least APP_EXPLORE_MIN_PER_KIND of each while there are, the rest by score), trips, or spots',
  })
  @IsOptional()
  @IsIn(EXPLORE_KINDS)
  kind?: ExploreKindFilter;

  @ApiPropertyOptional({
    enum: EXPLORE_PERIODS,
    default: 'all',
    description:
      'Trips only, used while kind=trips (ignored otherwise). all: finished and upcoming trips, most liked first. year/month/week: trips that ended in the last 365/30/7 days, most liked first. upcoming: not started yet, soonest first, then most liked. A trip from a day before its start to a day after its end is running and never shows. The apps take the list with labels and icons from app-config `explorePeriods`',
  })
  @IsOptional()
  @IsIn(EXPLORE_PERIODS)
  period?: ExplorePeriod;

  /** Near me, with lng: within APP_EXPLORE_NEARBY_RADIUS_KM. Used for this query only: never stored, logged or echoed in errors. */
  @ApiPropertyOptional({
    example: 48.2082,
    description:
      'Near me, with lng: trips with a stop and spots within APP_EXPLORE_NEARBY_RADIUS_KM (default 50); spots come with distanceMeters. Not stored. Not with bbox',
  })
  @ValidateIf(
    (query: ExploreQueryDto) =>
      query.lng !== undefined || query.lat !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ example: 16.3738, description: 'Near me, with lat' })
  @ValidateIf(
    (query: ExploreQueryDto) =>
      query.lat !== undefined || query.lng !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng?: number;

  @ApiPropertyOptional({
    example: '16.18,48.12,16.58,48.32',
    description:
      'A picked place, minLng,minLat,maxLng,maxLat (the `bounds` of a city, region or country from GET /places/search): trips with a stop and spots inside it. Not with lat/lng',
  })
  @IsOptional()
  @Matches(BBOX_PATTERN, { message: 'invalidBbox' })
  bbox?: string;

  @ApiPropertyOptional({
    minLength: 2,
    maxLength: 100,
    example: 'sperl',
    description:
      'Search phrase, inside the filters as set: trip titles and spot names, the best name match first (exact, starts with, contains), then most liked. Debounce on the client (300 ms). People are searched with GET /users/search',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @Length(2, 100)
  q?: string;

  @ApiPropertyOptional({
    description:
      'nextCursor of the previous page, sent with the same filters (another filter gives 400 fields.cursor = ["invalidCursor"])',
  })
  @IsOptional()
  @IsString()
  @Length(1, 2000)
  cursor?: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_PAGE_SIZE,
    default: EXPLORE_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

export const EXPLORE_ITEM_TYPES = ['trip', 'spot'] as const;

export class ExploreItemDto {
  @ApiProperty({
    enum: EXPLORE_ITEM_TYPES,
    description:
      'Which field is set. Apps skip a type they do not know, so later kinds can be added',
  })
  type!: (typeof EXPLORE_ITEM_TYPES)[number];

  @ApiProperty({ type: () => TripSummaryDto, nullable: true })
  trip!: TripSummaryDto | null;

  @ApiProperty({ type: () => SpotDto, nullable: true })
  spot!: SpotDto | null;
}

export class ExplorePageDto {
  @ApiProperty({
    type: [ExploreItemDto],
    description:
      'Best first. When one kind is down, the page holds the other and that kind joins again on a later page; only when every kind asked for fails is the answer an error',
  })
  items!: ExploreItemDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Continues this list with the ranking frozen at the first page, so nothing shows twice or is skipped (apps still drop ids they already show)',
  })
  nextCursor!: string | null;

  @ApiProperty({ example: OSM_ATTRIBUTION })
  attribution!: string;
}
