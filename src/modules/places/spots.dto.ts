import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PageQueryDto } from '../../common/pagination/pagination';
import { LocationDto, PLACE_CATEGORIES } from '../markers/markers.dto';
import { UserSummaryDto } from '../users/user-summary';
import { MySpotDto, PlaceItemDto } from './places.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** The longest description the DTO lets through; APP_SPOT_DESCRIPTION_MAX_CHARS (50–1000) applies in the service. */
export const DESCRIPTION_MAX = 1000;

export class SimilarSpotsBodyDto {
  @ApiProperty({ minLength: 1, maxLength: 120, example: 'Benchie' })
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name: string;

  @ApiProperty({
    type: LocationDto,
    description: 'Where the new spot would be; used for this check only',
  })
  @ValidateNested()
  @Type(() => LocationDto)
  location: LocationDto;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'A spot being renamed: left out of its own matches',
  })
  @IsOptional()
  @IsUUID()
  excludePlaceId?: string;
}

export class SimilarSpotDto extends PlaceItemDto {
  @ApiProperty({ type: String, nullable: true })
  description: string | null;

  @ApiProperty({
    description:
      'A custom spot someone made; false: an OpenStreetMap place ("Map place", credit OpenStreetMap)',
  })
  isSpot: boolean;

  @ApiProperty({
    type: UserSummaryDto,
    nullable: true,
    description:
      "Who made this spot, credited as 'Spot by': set for a spot on the map (new, hot or public) while the maker's account is active; null for OSM places and for a private one",
  })
  addedBy: UserSummaryDto | null;

  @ApiProperty({
    type: [String],
    description:
      'Up to 3 of its photos, best first (the same rule as coverThumbUrl); signed, valid ≥ 1 h',
  })
  photoThumbUrls: string[];

  @ApiProperty({
    description:
      'Public, visible trips with a visible stop here that you are not part of (neither owner nor member), not counting trips of people with a block with you',
  })
  tripCount: number;
}

export class SimilarSpotsDto {
  @ApiProperty({
    type: [SimilarSpotDto],
    description:
      "Within APP_SPOT_NEARBY_CHECK_METERS, at most APP_SPOT_NEARBY_CHECK_MAX (default 15): your own spots in any state and with any name first (isMine), then OSM places and spots on the map with a similar name, nearest first. Never someone else's private spot, nor one by someone with a block with you. Empty: no sheet, make the spot",
  })
  matches: SimilarSpotDto[];

  @ApiProperty({ example: '© OpenStreetMap contributors' })
  attribution: string;
}

export class PublishSpotDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Mine is new: skip the similar-spot check (the person saw the matches)',
  })
  @IsOptional()
  @IsBoolean()
  confirmed?: boolean;
}

/** A spot made on Spotlight (POST /spots, Two worlds 2026-12-13): public at once, outside any trip. */
export class CreateSpotDto {
  @ApiProperty({ minLength: 1, maxLength: 120, example: 'Benchie' })
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name: string;

  @ApiProperty({
    type: String,
    example: 'viewpoint',
    description: 'A key from app-config `placeKinds`',
  })
  @IsIn(PLACE_CATEGORIES)
  category: (typeof PLACE_CATEGORIES)[number];

  @ApiProperty({ type: LocationDto })
  @ValidateNested()
  @Type(() => LocationDto)
  location: LocationDto;

  @ApiPropertyOptional({
    maxLength: DESCRIPTION_MAX,
    description:
      'At most APP_SPOT_DESCRIPTION_MAX_CHARS (app-config spotDescriptionMaxChars), else VALIDATION_FAILED',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(DESCRIPTION_MAX)
  description?: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'Mine is new: skip the similar-spot check (the person saw the matches)',
  })
  @IsOptional()
  @IsBoolean()
  confirmed?: boolean;
}

/** Put on Spotlight on a quick-tap or address stop (POST /markers/{id}/spot): the spot at the stop's point. */
export class StopSpotDto extends OmitType(CreateSpotDto, [
  'location',
] as const) {}

/** One answer to "Is this spot real?". */
export class VoteSpotDto {
  @ApiProperty({ description: 'true: Yes, it is real. false: No' })
  @IsBoolean()
  real: boolean;
}

export class UpdateSpotDto {
  @ApiPropertyOptional({
    minLength: 1,
    maxLength: 120,
    description:
      'Anytime but hidden. A rename runs the similar-spot check (409 SIMILAR_SPOTS_FOUND) unless confirmed; my own stops with the old name follow it. On Spotlight a new name or kind asks "Is this spot real?" again: approval, scores and votes go',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'viewpoint',
    description: 'A key from app-config `placeKinds`; anytime but hidden',
  })
  @IsOptional()
  @IsIn(PLACE_CATEGORIES)
  category?: (typeof PLACE_CATEGORIES)[number];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: DESCRIPTION_MAX,
    description:
      'Any time but hidden; null or empty removes it. At most APP_SPOT_DESCRIPTION_MAX_CHARS (app-config spotDescriptionMaxChars), else VALIDATION_FAILED',
  })
  @ValidateIf((o: UpdateSpotDto) => o.description !== null)
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(DESCRIPTION_MAX)
  description?: string | null;

  @ApiPropertyOptional({
    default: false,
    description: 'Mine is new: skip the similar-spot check',
  })
  @IsOptional()
  @IsBoolean()
  confirmed?: boolean;
}

export class ProfileSpotDto extends PlaceItemDto {
  @ApiProperty({
    type: () => MySpotDto,
    nullable: true,
    description: 'My own spots only (GET /me/spots): its state word and Appeal',
  })
  mySpot: MySpotDto | null;

  @ApiProperty({
    format: 'date-time',
    description: 'When the spot was made ("Made 5 days ago")',
  })
  madeAt: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The first of the maker\'s own trips it was added to ("in Bb"): someone else\'s spots count only public trips not hidden by moderation, mine every trip I own; null when none',
  })
  tripTitle: string | null;

  @ApiProperty({
    description:
      'More of those trips hold it ("in Bb and more"); false when tripTitle is null',
  })
  moreTrips: boolean;

  @ApiProperty({
    description:
      'A hot spot (at its bar): the line on anyone\'s profile says "Hot spot"; false for new and public ones (isNew tells new apart)',
  })
  isHot: boolean;
}

export class ProfileSpotPageDto {
  @ApiProperty({ type: [ProfileSpotDto] })
  items: ProfileSpotDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;

  @ApiProperty({ example: '© OpenStreetMap contributors' })
  attribution: string;
}

export class SpotListQueryDto extends PageQueryDto {}

/** A place's trips, seen from a trip: that trip is left out. */
export class SpotTripsQueryDto extends SpotListQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The trip on screen, left out of the list',
  })
  @IsOptional()
  @IsUUID()
  tripId?: string;
}

/** My spots in the map view (My spots on): every state, private ones too, only ever to me. */
export class MySpotPinsDto {
  @ApiProperty({
    type: [PlaceItemDto],
    description:
      'My spots in the view, most flames first, at most APP_MAP_MAX_PINS. hotCount counts flames from others, also on a private spot.',
  })
  places: PlaceItemDto[];
}
