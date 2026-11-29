import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PageQueryDto, type Page } from '../../common/pagination/pagination';

export const REPORT_TARGET_TYPES = [
  'user',
  'trip',
  'marker',
  'photo',
  'comment',
  'place_image',
  'place',
] as const;
export type ReportTargetTypeValue = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'nudity',
  'violence',
  'hate',
  'copyright',
  'fake_place',
  'child_safety',
  'other',
] as const;
export type ReportReasonValue = (typeof REPORT_REASONS)[number];

/** Reasons that hide at APP_MAP_SEVERE_REPORTS_TO_HIDE and suspend the maker at once (Shahin, 2026-11-28/29). */
export const SEVERE_REASONS: readonly ReportReasonValue[] = [
  'harassment',
  'hate',
  'nudity',
  'child_safety',
];

/** Reasons offered only for some targets (app-config `reportReasons[].targets`); the rest fit everything. */
export const REASON_TARGETS: Partial<
  Record<ReportReasonValue, ReportTargetTypeValue[]>
> = {
  fake_place: ['place'],
};

export const REPORT_STATUSES = ['open', 'actioned', 'dismissed'] as const;

/** What an admin can do with a report. */
export const REVIEW_ACTIONS = [
  'dismiss',
  'hide_content',
  'suspend_user',
  'delete_content',
] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

export class CreateReportDto {
  @ApiProperty({ enum: REPORT_TARGET_TYPES })
  @IsIn(REPORT_TARGET_TYPES)
  targetType!: ReportTargetTypeValue;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  targetId!: string;

  @ApiProperty({
    type: String,
    example: 'spam',
    description: 'A key from app-config `reportReasons`',
  })
  @IsIn(REPORT_REASONS)
  reason!: (typeof REPORT_REASONS)[number];

  @ApiPropertyOptional({
    maxLength: 1000,
    description:
      'At most APP_REPORT_NOTE_MAX_CHARS (app-config `reportNoteMaxChars`); longer is VALIDATION_FAILED',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  details?: string;
}

export class ReportDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: REPORT_TARGET_TYPES })
  targetType!: ReportTargetTypeValue;

  @ApiProperty({ format: 'uuid' })
  targetId!: string;

  @ApiProperty({ type: String, example: 'spam' })
  reason!: (typeof REPORT_REASONS)[number];

  @ApiProperty({ enum: REPORT_STATUSES })
  status!: (typeof REPORT_STATUSES)[number];

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export class AdminReportsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: REPORT_STATUSES, default: 'open' })
  @IsOptional()
  @IsIn(REPORT_STATUSES)
  status?: (typeof REPORT_STATUSES)[number];
}

export class ReviewReportDto {
  @ApiProperty({
    enum: REVIEW_ACTIONS,
    description:
      'hide_content and delete_content need a trip, marker, photo or comment; suspend_user suspends the reported user or the author of the reported content.',
  })
  @IsIn(REVIEW_ACTIONS)
  action!: ReviewAction;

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

export class ReportUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true })
  username!: string | null;
}

export class ReportTargetDto {
  @ApiProperty({ description: 'False once the target was deleted.' })
  exists!: boolean;

  @ApiProperty({
    type: ReportUserDto,
    nullable: true,
    description: 'The reported user, or the owner/author of the content.',
  })
  owner!: ReportUserDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Trip title, marker name, comment body or display name. Photos: null.',
  })
  text!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Photo thumbnail URL.',
  })
  thumbUrl!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  tripId!: string | null;

  @ApiProperty({
    description: 'Hidden by moderation, or the user is suspended.',
  })
  hidden!: boolean;
}

export class AdminReportDto extends ReportDto {
  @ApiProperty({ type: String, nullable: true })
  details!: string | null;

  @ApiProperty({
    enum: [
      ...REVIEW_ACTIONS,
      'target_deleted',
      'auto_hide',
      'appeal_restored',
      'appeal_upheld',
      'strike_user',
    ],
    nullable: true,
    type: String,
    description:
      'auto_hide: counted reports hid it with no admin (it stays open for review); appeal_*: an appeal answered it',
  })
  action!:
    | ReviewAction
    | 'target_deleted'
    | 'auto_hide'
    | 'appeal_restored'
    | 'appeal_upheld'
    | 'strike_user'
    | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  reviewedAt!: string | null;

  @ApiProperty({
    type: ReportUserDto,
    nullable: true,
    description: 'Null once the reporter deleted their account.',
  })
  reporter!: ReportUserDto | null;

  @ApiProperty({
    description: 'Open reports on the same target, this one included.',
  })
  openReportCount!: number;

  @ApiProperty({ type: ReportTargetDto })
  target!: ReportTargetDto;
}

export class AdminReportsDto implements Page<AdminReportDto> {
  @ApiProperty({ type: [AdminReportDto] })
  items!: AdminReportDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

/** POST /admin/users/{id}/strike: a strike given by hand, with or without a report. */
export class AdminStrikeBodyDto {
  @ApiProperty({ enum: REPORT_REASONS })
  @IsIn(REPORT_REASONS)
  reason!: (typeof REPORT_REASONS)[number];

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

/** POST /admin/users/{id}/suspend. */
export class AdminSuspendBodyDto {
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

export class AdminStrikeDto {
  @ApiProperty({
    description:
      'Strikes that count now (not removed, younger than APP_MAP_STRIKE_EXPIRY_DAYS), this one included.',
  })
  activeStrikes!: number;

  @ApiProperty({
    description:
      'Suspended now: this strike reached APP_MAP_STRIKES_TO_SUSPEND, or the account already was.',
  })
  suspended!: boolean;
}
