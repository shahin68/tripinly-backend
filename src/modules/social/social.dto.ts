import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import type { Page } from '../../common/pagination/pagination';
import { UserSummaryDto } from '../users/user-summary';
import { HiddenInfoDto } from '../moderation/hidden-info';

/**
 * What `/likes/{targetType}/…` likes. `place_image` is a place's Commons image
 * in its Photos list. Places aren't liked but marked hot (PUT /places/{id}/hot),
 * and a stop's flame marks its place (E1).
 */
export const LIKE_TARGET_TYPES = [
  'trip',
  'photo',
  'comment',
  'place_image',
] as const;
export type LikeTargetTypeValue = (typeof LIKE_TARGET_TYPES)[number];
/** Every kind of stored like: a hot mark on a place is stored as a like of type `place`. */
export type StoredLikeType = LikeTargetTypeValue | 'place';

export class LikeParamsDto {
  @ApiProperty({ enum: LIKE_TARGET_TYPES })
  @IsIn(LIKE_TARGET_TYPES)
  targetType: LikeTargetTypeValue;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  targetId: string;
}

export class LikeStateDto {
  @ApiProperty({ enum: LIKE_TARGET_TYPES })
  targetType: LikeTargetTypeValue;

  @ApiProperty({ format: 'uuid' })
  targetId: string;

  @ApiProperty()
  liked: boolean;

  @ApiProperty({ description: "The target's like count after the change" })
  likeCount: number;
}

export class HotStateDto {
  @ApiProperty({ format: 'uuid' })
  placeId: string;

  @ApiProperty({ description: 'I marked the place hot' })
  hot: boolean;

  @ApiProperty({ description: "The place's hotCount after the change" })
  hotCount: number;
}

export const COMMENT_MAX_LENGTH = 1000;

export class CreateCommentDto {
  @ApiProperty({ minLength: 1, maxLength: COMMENT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, COMMENT_MAX_LENGTH)
  body: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Reply to this comment. A reply to a reply goes under the same main comment.',
  })
  @IsOptional()
  @IsUUID()
  parentId?: string;
}

export class MentionDto {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ example: 'jonas.k', description: 'Their username now' })
  username: string;
}

export class CommentDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The stop it is on; null on a spot comment',
  })
  markerId: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The spot on Spotlight it is on (Two worlds, 2026-12-13); null on a stop comment',
  })
  placeId: string | null;

  @ApiProperty({ description: 'Empty on a deleted comment' })
  body: string;

  @ApiProperty({
    type: UserSummaryDto,
    nullable: true,
    description: 'Null on a deleted comment',
  })
  author: UserSummaryDto | null;

  @ApiProperty({
    enum: ['deleted', 'removed'],
    nullable: true,
    description:
      "Set on a deleted comment, shown as a grey line so its replies keep their place: `deleted` by its writer, `removed` by the trip owner, the maker of the spot or moderation. It has no text, writer, likes or mentions and takes no likes or reports; its thread stays open for replies. Someone else's comment hidden after reports is `removed` too (only its writer still sees it, with `hidden`).",
  })
  deletion: 'deleted' | 'removed' | null;

  @ApiProperty({
    type: HiddenInfoDto,
    nullable: true,
    description:
      'Only on my own comment hidden after reports (Shahin, 2026-12-18): show it marked with Appeal (`appealStatus`); everyone else sees a `removed` grey line. The app never shows a reason.',
  })
  hidden: HiddenInfoDto | null;

  @ApiProperty()
  likeCount: number;

  @ApiProperty()
  likedByMe: boolean;

  @ApiProperty({
    description: "I wrote it, or I own the trip (on a spot: it's my spot)",
  })
  canDelete: boolean;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The main comment this replies to; null for a main comment',
  })
  parentId: string | null;

  @ApiProperty({
    description: 'Replies I can see (0 on replies)',
  })
  replyCount: number;

  @ApiProperty({
    type: [MentionDto],
    description:
      'Trip people the body @mentions; other @handles in the body are plain text',
  })
  mentions: MentionDto[];

  @ApiProperty()
  createdAt: string;
}

export class CommentPageDto implements Page<CommentDto> {
  @ApiProperty({ type: [CommentDto] })
  items: CommentDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}
