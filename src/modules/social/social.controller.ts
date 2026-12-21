import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { type AuthUser, CurrentUser } from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { PageQueryDto } from '../../common/pagination/pagination';
import { COMMENT_RATE_LIMIT } from '../../common/throttling/throttling.module';
import { CommentsService } from './comments.service';
import { LikesService } from './likes.service';
import {
  CommentDto,
  CommentPageDto,
  CreateCommentDto,
  HotStateDto,
  LikeParamsDto,
  LikeStateDto,
} from './social.dto';
import { Idempotent } from '../../common/idempotency/idempotent.decorator';

@ApiTags('social')
@ApiBearerAuth()
@Controller()
export class SocialController {
  constructor(
    private readonly comments: CommentsService,
    private readonly likes: LikesService,
  ) {}

  @Get('markers/:id/comments')
  @ApiOperation({
    summary: "A marker's main comments, most liked first, then newest first",
    description:
      'Replies are not in this list: each main comment carries its replyCount, and GET /comments/{id}/replies lists them.',
  })
  @ApiOkResponse({ type: CommentPageDto })
  listComments(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() query: PageQueryDto,
  ): Promise<CommentPageDto> {
    return this.comments.list(user.id, id, query.cursor, query.limit);
  }

  @Get('comments/:id/replies')
  @ApiOperation({ summary: "A main comment's replies, oldest first" })
  @ApiOkResponse({ type: CommentPageDto })
  listReplies(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() query: PageQueryDto,
  ): Promise<CommentPageDto> {
    return this.comments.replies(user.id, id, query.cursor, query.limit);
  }

  @Post('markers/:id/comments')
  @Idempotent()
  @Throttle({ default: COMMENT_RATE_LIMIT })
  @ApiOperation({
    summary: 'Comment on a marker',
    description:
      "Plain text, 1–1000 characters. Members, or anyone for a public trip. Not on markers of someone I have a block with (403). 30 per minute. With parentId it's a reply (to a reply: under the same main comment; 404 when that comment is gone or hidden from me). @username mentions of the trip's owner and members, and on a public trip of my friends too, are kept in mentions; other handles stay plain text. Deleting a main comment deletes its replies.",
  })
  @ApiCreatedResponse({ type: CommentDto })
  createComment(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: CreateCommentDto,
  ): Promise<CommentDto> {
    return this.comments.create(user.id, id, body.body, body.parentId);
  }

  @Get('places/:id/comments')
  @ApiTags('places')
  @ApiOperation({
    summary: "A place's main comments, most liked first, then newest first",
    description:
      'An OpenStreetMap place, or a custom spot on Spotlight I can see (Two worlds and Shahin, 2026-12-13); 404 for any other place, also once the spot leaves Spotlight or is hidden (its comments hide with it). Replies: GET /comments/{id}/replies. A stop on the place keeps its own comments.',
  })
  @ApiOkResponse({ type: CommentPageDto })
  listSpotComments(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() query: PageQueryDto,
  ): Promise<CommentPageDto> {
    return this.comments.listOnSpot(user.id, id, query.cursor, query.limit);
  }

  @Post('places/:id/comments')
  @ApiTags('places')
  @Idempotent()
  @Throttle({ default: COMMENT_RATE_LIMIT })
  @ApiOperation({
    summary: 'Comment on an OSM place or a spot on Spotlight',
    description:
      "Plain text, 1–1000 characters, like a stop comment (Two worlds and Shahin, 2026-12-13). Anyone who sees the place; 404 for a place that is neither an OpenStreetMap place nor a custom spot on Spotlight, or a spot by someone I have a block with. An OSM place has no maker: only the people who commented hear about it, and only reports take others' comments down. With parentId it's a reply. @username mentions of my friends are kept in mentions. Its maker (while they own it) and everyone who commented hear about it in the notification center and by push, grouped per spot; no red dot, no live event.",
  })
  @ApiCreatedResponse({ type: CommentDto })
  createSpotComment(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: CreateCommentDto,
  ): Promise<CommentDto> {
    return this.comments.createOnSpot(user.id, id, body.body, body.parentId);
  }

  @Delete('comments/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a comment',
    description:
      'The author, the trip owner, or on a spot comment the spot maker while they own it. Idempotent.',
  })
  @ApiNoContentResponse()
  deleteComment(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<void> {
    return this.comments.delete(user.id, id);
  }

  @Put('likes/:targetType/:targetId')
  @ApiOperation({
    summary: "Like a trip, photo, comment or a place's Commons image",
    description: 'Idempotent. Returns the new like state and count.',
  })
  @ApiOkResponse({ type: LikeStateDto })
  like(
    @CurrentUser() user: AuthUser,
    @Param() { targetType, targetId }: LikeParamsDto,
  ): Promise<LikeStateDto> {
    return this.likes.like(user.id, targetType, targetId);
  }

  @Delete('likes/:targetType/:targetId')
  @ApiOperation({ summary: 'Remove my like', description: 'Idempotent.' })
  @ApiOkResponse({ type: LikeStateDto })
  unlike(
    @CurrentUser() user: AuthUser,
    @Param() { targetType, targetId }: LikeParamsDto,
  ): Promise<LikeStateDto> {
    return this.likes.unlike(user.id, targetType, targetId);
  }

  @Put('places/:id/hot')
  @ApiOperation({
    summary: 'Mark a place hot',
    description:
      "Idempotent. A stop's flame marks its place. Not for a custom spot that is only in private trips (404). Returns the new state and hotCount.",
  })
  @ApiOkResponse({ type: HotStateDto })
  markHot(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<HotStateDto> {
    return this.likes.markHot(user.id, id, true);
  }

  @Delete('places/:id/hot')
  @ApiOperation({ summary: 'Remove my hot mark', description: 'Idempotent.' })
  @ApiOkResponse({ type: HotStateDto })
  unmarkHot(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<HotStateDto> {
    return this.likes.markHot(user.id, id, false);
  }
}
