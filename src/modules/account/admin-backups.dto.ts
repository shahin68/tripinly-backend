import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { RESTORE_OUTCOMES, type RestoreOutcome } from './trip-restore.service';

export class DeletedAccountDto {
  @ApiProperty({ format: 'uuid' })
  userId!: string;

  @ApiProperty({ format: 'date-time' })
  deletedAt!: string;

  @ApiProperty({
    enum: ['gone', 'back', 'deleting'],
    description:
      'gone: not in the database (as it should be). back: a restored backup brought it back; POST /admin/deleted-accounts/delete-again deletes it again. deleting: being deleted now.',
  })
  state!: 'gone' | 'back' | 'deleting';
}

export class DeletedAccountsDto {
  @ApiProperty({ type: [DeletedAccountDto] })
  items!: DeletedAccountDto[];
}

export class DeleteAgainDto {
  @ApiProperty({
    description: 'Accounts that were back and are now being deleted again.',
  })
  accounts!: number;
}

export class RestoreBodyDto {
  @ApiPropertyOptional({
    default: true,
    description:
      'true (the default): only says what would be copied back, changes nothing. Send false to copy.',
  })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

export class RestoreCountsDto {
  @ApiProperty() days!: number;
  @ApiProperty() stops!: number;
  @ApiProperty({ description: 'Places the stops use that were gone too.' })
  places!: number;
  @ApiProperty() members!: number;
  @ApiProperty() photos!: number;
  @ApiProperty() comments!: number;
  @ApiProperty() likes!: number;
  @ApiProperty() saves!: number;
}

export class TripRestoreDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty({
    enum: RESTORE_OUTCOMES,
    description:
      'restored, would_restore (dry run), already_here (nothing copied), owner_gone (the owner deleted their account or is not here: never copied back).',
  })
  outcome!: RestoreOutcome;

  @ApiProperty({ type: RestoreCountsDto })
  copied!: RestoreCountsDto;

  @ApiProperty({
    description:
      'Photos left out: their files are removed at once on deletion, or the uploader is gone.',
  })
  skippedPhotos!: number;

  @ApiProperty({
    description: 'Comments left out: author gone (with their replies).',
  })
  skippedComments!: number;

  @ApiProperty({ description: 'Members left out: gone.' })
  skippedMembers!: number;
}

export class TripRestoresDto {
  @ApiProperty()
  dryRun!: boolean;

  @ApiProperty({ type: [TripRestoreDto] })
  trips!: TripRestoreDto[];
}
