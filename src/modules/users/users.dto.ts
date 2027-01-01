import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { PageQueryDto } from '../../common/pagination/pagination';
import { UserSummaryDto } from './user-summary';

/** People search counts matches up to this (UserSearchPageDto.total). */
export const USER_SEARCH_TOTAL_CAP = 999;
import {
  DOCUMENT_TYPES,
  LOCALE_PATTERN,
  type DocumentTypeValue,
} from '../consents/consents.dto';

export const VISIBILITIES = ['public', 'private'] as const;
export type VisibilityValue = (typeof VISIBILITIES)[number];

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class OnboardingStateDto {
  @ApiProperty({
    description: 'Profile complete and all required consents given',
  })
  completed: boolean;

  @ApiProperty({
    enum: ['username', 'displayName', 'birthDate'],
    isArray: true,
  })
  missingProfileFields: ('username' | 'displayName' | 'birthDate')[];

  @ApiProperty({ enum: DOCUMENT_TYPES, isArray: true })
  missingConsents: DocumentTypeValue[];
}

export class MeDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: String, nullable: true, example: 'jonas.k' })
  username: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Jonas' })
  displayName: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The profile photo (optional; null → letter avatar). Same fields as on every UserSummary.',
  })
  avatarPhotoId: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Signed 256 px square thumbnail of the profile photo',
  })
  avatarThumbUrl: string | null;

  @ApiProperty({
    description:
      'My trust star, as UserSummary.trusted shows it to others (Two worlds, 2026-12-13)',
  })
  trusted: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '1995-04-12',
    description: 'Only ever returned to its owner',
  })
  birthDate: string | null;

  @ApiProperty({ example: 'de-AT' })
  locale: string;

  @ApiProperty({
    enum: VISIBILITIES,
    deprecated: true,
    description:
      'No longer used: new trips start private (Shahin, 2026-12-25). Kept for older app builds',
  })
  defaultTripVisibility: VisibilityValue;

  @ApiProperty({ enum: ['user', 'admin'] })
  role: 'user' | 'admin';

  @ApiProperty({ type: OnboardingStateDto })
  onboarding: OnboardingStateDto;

  @ApiProperty({
    type: [String],
    example: ['routes'],
    description:
      'Active premium features. Show paid UI from this, never from a local flag.',
  })
  entitlements: string[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    // Always sent; not required so apps built before it keep reading /me.
    required: false,
    example: '2027-10-20T08:00:00.000Z',
    description:
      'When the entitlements end (UTC); null when they never end (lifetime) or there are none. The app ends Pro locally at this time; changes before it arrive as the pro.changed socket event.',
  })
  proExpiresAt: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 7,
    description:
      'A new account shares one spot in its first APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS days (Shahin, 2026-11-30): once that spot is on the map, the days left until the account is that old (rounded up), so the app greys out Public on a spot never on the map and says "you can share more after N days" (never a date). Null: I can share. Always null for Pro or trusted people, who skip the wait (Two worlds, 2026-12-13)',
  })
  spotShareWaitDays: number | null;

  @ApiProperty({
    description:
      "Most days in a trip I own (Two worlds, 2026-12-13): APP_TRIP_MAX_DAYS, or Pro's hidden APP_PRO_TRIP_MAX_DAYS. The date picker greys out the days past it (app-config tripMaxDays is the free number, for before sign-in)",
  })
  tripMaxDays: number;

  @ApiProperty({
    description:
      'My suspension was lifted on appeal: show "Welcome back. Your account is active again." once. True in one answer only',
  })
  welcomeBack: boolean;
}

export class UpdateMeDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 50 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 50)
  displayName?: string;

  @ApiPropertyOptional({
    example: 'jonas.k',
    description:
      'Set during onboarding; afterwards changeable once every 30 days',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  username?: string;

  @ApiPropertyOptional({
    example: '1995-04-12',
    description: 'Onboarding only. Users must be 16 or older.',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  birthDate?: string;

  @ApiPropertyOptional({ example: 'de-AT' })
  @IsOptional()
  @IsString()
  @MaxLength(35)
  @Matches(LOCALE_PATTERN)
  locale?: string;

  @ApiPropertyOptional({
    enum: VISIBILITIES,
    deprecated: true,
    description:
      'No longer used: new trips start private (Shahin, 2026-12-25). Still accepted from older app builds',
  })
  @IsOptional()
  @IsIn(VISIBILITIES)
  defaultTripVisibility?: VisibilityValue;
}

export class CheckUsernameQueryDto {
  @ApiProperty({ example: 'jonas.k' })
  @IsString()
  @MaxLength(60)
  username: string;
}

export class UsernameAvailabilityDto {
  @ApiProperty({ description: 'Normalized (trimmed, lowercase)' })
  username: string;

  @ApiProperty()
  available: boolean;

  @ApiPropertyOptional({ enum: ['invalid', 'taken'] })
  reason?: 'invalid' | 'taken';
}

export const PLATFORMS = ['ios', 'android'] as const;

export class FcmTokenParamDto {
  @ApiProperty({
    description:
      "The Firebase installation ID (body: isInstallationId true), or an older build's push token",
  })
  @IsString()
  @Length(20, 4096)
  @Matches(/^[A-Za-z0-9:_\-.]+$/)
  fcmToken: string;
}

export class RegisterDeviceDto {
  @ApiProperty({ enum: PLATFORMS })
  @IsIn(PLATFORMS)
  platform: (typeof PLATFORMS)[number];

  @ApiProperty({
    example: 'hu-HU',
    description: 'Device language, used to localize push',
  })
  @IsString()
  @MaxLength(35)
  @Matches(LOCALE_PATTERN)
  locale: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'The path holds a Firebase installation ID. Left out by older app builds, which send a push token',
  })
  @IsOptional()
  @IsBoolean()
  isInstallationId?: boolean;
}

export class SearchUsersQueryDto extends PageQueryDto {
  @ApiPropertyOptional({
    minLength: 2,
    maxLength: 50,
    example: 'jon',
    description:
      'Prefix of a username or display name. Leave it out to list everyone, ranked the same way (the people row on Nearby).',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 50)
  q?: string;

  @ApiPropertyOptional({
    example: 48.2082,
    description:
      'With lng: people with a public trip around this point rank after friends and follows. Used for this query only, never stored or logged.',
  })
  @ValidateIf(
    (o: SearchUsersQueryDto) => o.lat !== undefined || o.lng !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ example: 16.3738 })
  @ValidateIf(
    (o: SearchUsersQueryDto) => o.lat !== undefined || o.lng !== undefined,
  )
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng?: number;
}

/** A person in search results and the people row, with what they are to the viewer. */
export class PersonDto extends UserSummaryDto {
  @ApiProperty({ description: 'You follow each other' })
  isFriend: boolean;

  @ApiProperty({ description: 'You follow them' })
  isFollowing: boolean;

  @ApiProperty({
    description:
      'They follow you: with isFollowing, the app knows at once whether a follow or unfollow tap makes you friends or ends it',
  })
  followsMe: boolean;
}

export class UserSearchPageDto {
  @ApiProperty({ type: [PersonDto] })
  items: PersonDto[];

  @ApiProperty({
    maximum: USER_SEARCH_TOTAL_CAP,
    description: `How many people match, counted up to ${USER_SEARCH_TOTAL_CAP}: ${USER_SEARCH_TOTAL_CAP} means that many or more (the app shows "${USER_SEARCH_TOTAL_CAP}+")`,
  })
  total: number;

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}

export class UsernameParamDto {
  @ApiProperty({ example: 'jonas.k' })
  @IsString()
  @Length(1, 60)
  username: string;
}
