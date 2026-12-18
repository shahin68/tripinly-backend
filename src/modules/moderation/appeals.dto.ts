import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsJWT,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PageQueryDto, type Page } from '../../common/pagination/pagination';
import { ReportTargetDto, ReportUserDto } from './reports.dto';

/** What a person can appeal while signed in: their hidden spot, photo, trip or stop. */
export const APPEAL_ITEM_TYPES = [
  'place',
  'photo',
  'trip',
  'marker',
  'comment',
] as const;
export const APPEAL_TARGET_TYPES = [...APPEAL_ITEM_TYPES, 'user'] as const;
export const APPEAL_STATUSES = ['open', 'upheld', 'restored'] as const;
export const APPEAL_DECISIONS = ['restore', 'uphold'] as const;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

/** Longer than APP_APPEAL_MAX_CHARS is VALIDATION_FAILED (`fields.message: tooLong`). */
const MESSAGE_DOC = {
  maxLength: 1000,
  description:
    'Optional, at most APP_APPEAL_MAX_CHARS (app-config `appealMaxChars`); longer is VALIDATION_FAILED',
};

export class CreateAppealDto {
  @ApiProperty({ enum: APPEAL_ITEM_TYPES })
  @IsIn(APPEAL_ITEM_TYPES)
  targetType!: (typeof APPEAL_ITEM_TYPES)[number];

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  targetId!: string;

  @ApiPropertyOptional(MESSAGE_DOC)
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  message?: string;
}

export class AppealTokenDto {
  @ApiProperty({
    description:
      'The appealToken from the ACCOUNT_SUSPENDED sign-in error (valid one hour).',
  })
  @IsJWT()
  appealToken!: string;
}

export class SuspensionAppealDto extends AppealTokenDto {
  @ApiPropertyOptional(MESSAGE_DOC)
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  message?: string;
}

export class AppealDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: APPEAL_TARGET_TYPES })
  targetType!: (typeof APPEAL_TARGET_TYPES)[number];

  @ApiProperty({ format: 'uuid' })
  targetId!: string;

  @ApiProperty({ enum: APPEAL_STATUSES })
  status!: (typeof APPEAL_STATUSES)[number];

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export class AdminAppealsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: APPEAL_STATUSES, default: 'open' })
  @IsOptional()
  @IsIn(APPEAL_STATUSES)
  status?: (typeof APPEAL_STATUSES)[number];
}

export class DecideAppealDto {
  @ApiProperty({
    enum: APPEAL_DECISIONS,
    description:
      'restore: the spot or photo is back exactly as before (a new spot with a fresh APP_SPOT_TRIAL_DAYS) and its strike removed, or the account active again with all its strikes cleared. uphold: it stays as it is.',
  })
  @IsIn(APPEAL_DECISIONS)
  decision!: (typeof APPEAL_DECISIONS)[number];

  @ApiPropertyOptional({
    maxLength: 1000,
    description: 'Kept in the audit log.',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class AdminAppealDto extends AppealDto {
  @ApiProperty({ type: String, nullable: true })
  message!: string | null;

  @ApiProperty({ type: ReportUserDto })
  user!: ReportUserDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The report reason that hid the spot; null for photos and accounts.',
  })
  hiddenReason!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  decidedAt!: string | null;

  @ApiProperty({ type: ReportTargetDto })
  target!: ReportTargetDto;
}

export class AdminAppealsDto implements Page<AdminAppealDto> {
  @ApiProperty({ type: [AdminAppealDto] })
  items!: AdminAppealDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}
