import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { AppException } from '../../common/errors/app.exception';
import {
  type CursorPosition,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  type Page,
  toPage,
} from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { CommentDeletion, Prisma } from '../../generated/prisma/client';
import { BlocksService } from '../moderation/blocks.service';
import { hiddenInfoOf, type HiddenInfoDto } from '../moderation/hidden-info';
import { TripAccessService } from '../trips/trip-access.service';
import { toUserSummary, USER_SUMMARY_SELECT } from '../users/user-summary';
import type { UrlSigner } from '../photos/photo-keys';
import { commentCountOf, countOff, takeDownComments } from './comment-deletion';
import { likedAmong } from './liked';
import { mentionedUsernames } from './mentions';
import type { CommentDto } from './social.dto';
import { StorageService } from '../../common/storage/storage.service';
import { PlaceMatchingService } from '../places/place-matching.service';
import { hasPlaceComments } from '../places/spot-rules';

const COMMENT_INCLUDE = {
  author: { select: USER_SUMMARY_SELECT },
  mentions: { select: { user: { select: { id: true, username: true } } } },
} satisfies Prisma.CommentInclude;

type CommentWithAuthor = Prisma.CommentGetPayload<{
  include: typeof COMMENT_INCLUDE;
}>;

/** A comment and where it is: a stop (markerId, tripId) or a spot. */
type CommentRef = {
  id: string;
  markerId: string | null;
  tripId: string | null;
  /** A spot comment's place, for its room (place.changed); absent where unknown. */
  placeId?: string | null;
};

/** Where a comment list is: a stop, or a spot on Spotlight (Two worlds, 2026-12-13). */
type Target = { markerId: string } | { placeId: string };

/**
 * Plain-text comments on markers and on spots on Spotlight: main comments and
 * one level of replies. Anyone who can see a public trip, or a spot on
 * Spotlight, may comment; comments from people with a block with the viewer
 * are left out, and nobody can comment on the markers or spots of someone they
 * have a block with. A stop comment may @mention the trip's people, a spot
 * comment my friends.
 */
@Injectable()
export class CommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TripAccessService,
    private readonly blocks: BlocksService,
    private readonly events: EventEmitter2,
    private readonly storage: StorageService,
    private readonly places: PlaceMatchingService,
  ) {}

  /** Main comments on a stop, most liked first, then newest first. */
  async list(
    userId: string,
    markerId: string,
    cursor?: string,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<CommentDto>> {
    const { role } = await this.access.assertForMarker(
      userId,
      markerId,
      'view',
    );
    return this.mains(userId, { markerId }, role === 'owner', cursor, limit);
  }

  /** Main comments on an OSM place or a spot on Spotlight, most liked first, then newest first. */
  async listOnSpot(
    userId: string,
    placeId: string,
    cursor?: string,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<CommentDto>> {
    const spot = await this.spot(userId, placeId);
    return this.mains(
      userId,
      { placeId },
      spot.makerId === userId,
      cursor,
      limit,
    );
  }

  private async mains(
    userId: string,
    target: Target,
    canModerate: boolean,
    cursor: string | undefined,
    limit: number,
  ): Promise<Page<CommentDto>> {
    const position = cursor ? decodeCursor(cursor) : undefined;
    const rank = position?.rank ?? 0;
    const at = position && new Date(position.at);
    const rows = await this.prisma.comment.findMany({
      where: {
        ...target,
        parentId: null,
        ...this.shownTo(userId),
        ...(position &&
          at && {
            AND: {
              OR: [
                { likeCount: { lt: rank } },
                { likeCount: rank, createdAt: { lt: at } },
                { likeCount: rank, createdAt: at, id: { lt: position.id } },
              ],
            },
          }),
      },
      orderBy: [{ likeCount: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: COMMENT_INCLUDE,
    });
    return this.page(userId, canModerate, rows, limit, (row) => ({
      at: row.createdAt.toISOString(),
      id: row.id,
      rank: row.likeCount,
    }));
  }

  /**
   * A spot whose comments the viewer may read and write: a custom spot on Spotlight they can see (not one made by
   * someone with a block with them). Comments hide with the spot when it leaves Spotlight or is hidden.
   */
  private async spot(
    userId: string,
    placeId: string,
  ): Promise<{ makerId: string | null; name: string }> {
    const place = await this.prisma.place.findFirst({
      where: { id: placeId, isActive: true },
      select: {
        id: true,
        name: true,
        source: true,
        osmType: true,
        mapState: true,
        createdById: true,
      },
    });
    if (
      !place ||
      !hasPlaceComments(place) ||
      !(await this.places.isVisible(this.prisma, userId, place))
    ) {
      throw AppException.notFound();
    }
    return { makerId: place.createdById, name: place.name };
  }

  /** Whether the viewer may take others' comments down where [comment] is: the trip owner, or the spot's maker. */
  private async canModerate(
    userId: string,
    comment: { markerId: string | null; placeId: string | null },
  ): Promise<boolean> {
    if (comment.placeId) {
      return (await this.spot(userId, comment.placeId)).makerId === userId;
    }
    const { role } = await this.access.assertForMarker(
      userId,
      comment.markerId!,
      'view',
    );
    return role === 'owner';
  }

  /** A main comment's replies, oldest first. */
  async replies(
    userId: string,
    commentId: string,
    cursor?: string,
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<CommentDto>> {
    const parent = await this.shownComment(userId, commentId);
    const canModerate = await this.canModerate(userId, parent);
    const position = cursor ? decodeCursor(cursor) : undefined;
    const rows = await this.prisma.comment.findMany({
      where: {
        parentId: parent.id,
        ...this.shownTo(userId),
        ...(position && {
          AND: {
            OR: [
              { createdAt: { gt: new Date(position.at) } },
              { createdAt: new Date(position.at), id: { gt: position.id } },
            ],
          },
        }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      include: COMMENT_INCLUDE,
    });
    return this.page(userId, canModerate, rows, limit, (row) => ({
      at: row.createdAt.toISOString(),
      id: row.id,
    }));
  }

  /**
   * A comment on a spot on Spotlight (Two worlds, 2026-12-13) or an OSM place (Shahin, 2026-12-13): anyone who sees it,
   * not with a block with its maker. Its maker (an OSM place has none) and the people who commented hear about it
   * (comments grouped per place); no trip room, no red dot.
   */
  async createOnSpot(
    userId: string,
    placeId: string,
    body: string,
    parentId?: string,
  ): Promise<CommentDto> {
    const spot = await this.spot(userId, placeId);
    const parent = parentId
      ? await this.shownComment(userId, parentId)
      : undefined;
    if (parent && parent.placeId !== placeId) throw AppException.notFound();
    const mainId = parent ? (parent.parentId ?? parent.id) : null;
    const mentionIds = await this.mentionable(userId, null, body);

    const comment = await this.prisma.$transaction(async (tx) => {
      // Holds off a concurrent spot delete until the comment is in.
      const rows = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (rows.length === 0) throw AppException.notFound();
      if (mainId) {
        const main = await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM comments WHERE id = ${mainId}::uuid FOR UPDATE`;
        if (main.length === 0) throw AppException.notFound();
      }
      return tx.comment.create({
        data: {
          placeId,
          authorId: userId,
          parentId: mainId,
          body,
          mentions: { create: mentionIds.map((id) => ({ userId: id })) },
        },
        include: COMMENT_INCLUDE,
      });
    });
    this.events.emit(
      DomainEvents.SPOT_COMMENT_CREATED,
      domainEvent(DomainEvents.SPOT_COMMENT_CREATED, userId, {
        commentId: comment.id,
        placeId,
        makerId: spot.makerId,
        body,
        parentId: mainId,
        mentionIds,
      }),
    );
    return toCommentDto(
      comment,
      userId,
      spot.makerId === userId,
      new Set(),
      new Map(),
      this.storage,
    );
  }

  async create(
    userId: string,
    markerId: string,
    body: string,
    parentId?: string,
  ): Promise<CommentDto> {
    const { trip, role } = await this.access.assertForMarker(
      userId,
      markerId,
      'comment',
    );
    const marker = await this.prisma.marker.findUniqueOrThrow({
      where: { id: markerId },
      select: { createdById: true },
    });
    if (
      marker.createdById &&
      (await this.blocks.isBlockedEither(userId, marker.createdById))
    ) {
      throw AppException.forbidden();
    }
    // A reply to a reply goes under the same main comment. A thread under a
    // grey line stays open (the apps send the main comment's id).
    const parent = parentId
      ? await this.shownComment(userId, parentId)
      : undefined;
    if (parent && parent.markerId !== markerId) throw AppException.notFound();
    const mainId = parent ? (parent.parentId ?? parent.id) : null;
    const mentionIds = await this.mentionable(userId, trip, body);

    const comment = await this.prisma.$transaction(async (tx) => {
      // Holds off a concurrent marker delete until the comment and count are in.
      const rows = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM markers WHERE id = ${markerId}::uuid FOR UPDATE`;
      if (rows.length === 0) throw AppException.notFound();
      if (mainId) {
        const main = await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM comments WHERE id = ${mainId}::uuid FOR UPDATE`;
        if (main.length === 0) throw AppException.notFound();
      }
      const created = await tx.comment.create({
        data: {
          markerId,
          tripId: trip.id,
          authorId: userId,
          parentId: mainId,
          body,
          mentions: {
            create: mentionIds.map((id) => ({ userId: id })),
          },
        },
        include: COMMENT_INCLUDE,
      });
      await tx.$executeRaw`
        UPDATE markers SET "commentCount" = "commentCount" + 1 WHERE id = ${markerId}::uuid`;
      return created;
    });

    const dto = toCommentDto(
      comment,
      userId,
      role === 'owner',
      new Set(),
      new Map(),
      this.storage,
    );
    // Viewer-neutral for the trip room: likedByMe and canDelete are per viewer.
    const shared = toCommentDto(
      comment,
      '',
      false,
      new Set(),
      new Map(),
      this.storage,
    );
    this.events.emit(
      DomainEvents.COMMENT_CREATED,
      domainEvent(
        DomainEvents.COMMENT_CREATED,
        userId,
        {
          comment: shared,
          markerCreatorId: marker.createdById,
          tripOwnerId: trip.ownerId,
        },
        trip.id,
      ),
    );
    return dto;
  }

  /**
   * The author (even after leaving the trip) or the trip owner, on a spot its
   * maker. It stays as a grey line (Shahin, 2026-12-01): `deleted` by its
   * writer, `removed` by the owner or maker. A comment already down is not found.
   */
  async delete(userId: string, commentId: string): Promise<void> {
    const comment = await this.prisma.comment.findFirst({
      where: { id: commentId, deletion: null },
      select: {
        id: true,
        markerId: true,
        tripId: true,
        placeId: true,
        authorId: true,
      },
    });
    if (!comment) throw AppException.notFound();
    // The trip owner, or the spot's maker while they own it (Two worlds, 2026-12-13).
    if (
      comment.authorId !== userId &&
      !(await this.canModerate(userId, comment))
    ) {
      throw AppException.forbidden();
    }
    const deletion = comment.authorId === userId ? 'deleted' : 'removed';
    if (!(await this.takeDown(userId, comment, deletion))) {
      throw AppException.notFound();
    }
  }

  /**
   * Moderation takes a comment down without an access check; it stays as a
   * grey line marked removed. Returns false when it was already gone or down.
   */
  async remove(actorId: string, commentId: string): Promise<boolean> {
    const comment = await this.prisma.comment.findUnique({
      where: { id: commentId },
      select: { id: true, markerId: true, tripId: true, placeId: true },
    });
    return !!comment && this.takeDown(actorId, comment, 'removed');
  }

  /**
   * Account deletion: their comment goes for good with its replies, unless it
   * is a main comment someone else replied to. That one stays as a grey line
   * without its writer, so the replies keep their place (Shahin, 2026-12-01).
   */
  async erase(
    userId: string,
    comment: CommentRef & { parentId: string | null },
  ): Promise<void> {
    const repliedByOthers =
      comment.parentId === null &&
      (await this.prisma.comment.count({
        where: { parentId: comment.id, authorId: { not: userId } },
      })) > 0;
    const result = await this.prisma.$transaction(async (tx) => {
      if (repliedByOthers) {
        const down = await takeDownComments(tx, [comment.id], 'deleted');
        await tx.comment.update({
          where: { id: comment.id },
          data: { authorId: null },
        });
        return {
          events: down.map((id) => ({ id, deletion: 'deleted' as const })),
          commentCount: await commentCountOf(tx, comment.markerId),
        };
      }
      const rows = await tx.comment.findMany({
        where: { OR: [{ id: comment.id }, { parentId: comment.id }] },
        select: { id: true, deletion: true },
      });
      // Its replies go with it (the foreign key cascades).
      await tx.comment.deleteMany({ where: { id: comment.id } });
      if (comment.markerId) {
        await countOff(
          tx,
          rows
            .filter((row) => row.deletion === null)
            .map(() => comment.markerId!),
        );
      }
      return {
        events: rows.map((row) => ({ id: row.id, deletion: null })),
        commentCount: await commentCountOf(tx, comment.markerId),
      };
    });
    for (const { id, deletion } of result.events) {
      this.emitDeleted(
        userId,
        { ...comment, id },
        deletion,
        result.commentCount,
      );
    }
  }

  private async takeDown(
    actorId: string,
    comment: CommentRef,
    deletion: CommentDeletion,
  ): Promise<boolean> {
    const commentCount = await this.prisma.$transaction(async (tx) =>
      (await takeDownComments(tx, [comment.id], deletion)).length
        ? commentCountOf(tx, comment.markerId)
        : null,
    );
    if (commentCount === null) return false;
    this.emitDeleted(actorId, comment, deletion, commentCount);
    return true;
  }

  /** Per comment: [deletion] null when it is gone for good, and the stop's comment count now (0 on a spot). */
  private emitDeleted(
    actorId: string,
    comment: CommentRef,
    deletion: CommentDeletion | null,
    commentCount: number,
  ): void {
    this.events.emit(
      DomainEvents.COMMENT_DELETED,
      domainEvent(
        DomainEvents.COMMENT_DELETED,
        actorId,
        {
          commentId: comment.id,
          markerId: comment.markerId,
          placeId: comment.placeId ?? null,
          deletion,
          commentCount,
        },
        comment.tripId ?? undefined,
      ),
    );
  }

  /**
   * Comments the viewer sees: no block either way. A deleted account's grey line has no writer to block. Someone
   * else's comment hidden after reports stays in its place as a grey line, so its replies keep their place (Shahin,
   * 2026-12-18); toCommentDto empties it.
   */
  private shownTo(userId: string): Prisma.CommentWhereInput {
    return {
      OR: [
        { authorId: null },
        { author: BlocksService.notBlockedWith(userId) },
      ],
    };
  }

  /** A comment the viewer sees, else not found (access is checked by the caller). */
  private async shownComment(
    userId: string,
    commentId: string,
  ): Promise<{
    id: string;
    markerId: string | null;
    placeId: string | null;
    parentId: string | null;
  }> {
    const comment = await this.prisma.comment.findFirst({
      where: { id: commentId, ...this.shownTo(userId) },
      select: { id: true, markerId: true, placeId: true, parentId: true },
    });
    if (!comment) throw AppException.notFound();
    return comment;
  }

  /**
   * The people the body @mentions who may be: the trip's people (owner and
   * members) and, on a public trip, my friends too (Shahin, 2026-12-01: "members
   * and friends even if they're not in the trip"); a private trip's mention
   * never reaches someone who can't see it. On a spot ([trip] null) my friends.
   * Never me, nor anyone with a block with me.
   */
  private async mentionable(
    userId: string,
    trip: { id: string; visibility: string } | null,
    body: string,
  ): Promise<string[]> {
    const usernames = mentionedUsernames(body);
    if (usernames.length === 0) return [];
    const friend = {
      followers: { some: { followerId: userId } },
      following: { some: { followeeId: userId } },
    };
    const users = await this.prisma.user.findMany({
      where: {
        id: { not: userId },
        username: { in: usernames },
        status: 'active',
        ...BlocksService.notBlockedWith(userId),
        OR: trip
          ? [
              { memberships: { some: { tripId: trip.id } } },
              ...(trip.visibility === 'public' ? [friend] : []),
            ]
          : [friend],
      },
      select: { id: true },
    });
    return users.map((user) => user.id);
  }

  private async page(
    userId: string,
    canModerate: boolean,
    rows: CommentWithAuthor[],
    limit: number,
    position: (row: CommentWithAuthor) => CursorPosition,
  ): Promise<Page<CommentDto>> {
    const kept = rows.slice(0, limit);
    const mains = kept.filter((row) => row.parentId === null);
    const [liked, replyCounts] = await Promise.all([
      likedAmong(this.prisma, userId, {
        type: 'comment',
        ids: kept.map((row) => row.id),
      }),
      mains.length
        ? this.prisma.comment.groupBy({
            by: ['parentId'],
            where: {
              parentId: { in: mains.map((row) => row.id) },
              ...this.shownTo(userId),
            },
            _count: { _all: true },
          })
        : [],
    ]);
    const counts = new Map(
      replyCounts.map((group) => [group.parentId!, group._count._all]),
    );
    // My own comments hidden after reports carry their appeal (the one check every list uses).
    const hidden = await hiddenInfoOf(
      this.prisma,
      'comment',
      kept
        .filter((row) => row.hiddenAt && row.authorId === userId)
        .map((row) => row.id),
    );
    return toPage(rows, limit, position, (row) =>
      toCommentDto(
        row,
        userId,
        canModerate,
        liked,
        counts,
        this.storage,
        hidden,
      ),
    );
  }
}

/**
 * A deleted comment shows only where it was: no text, writer, likes or mentions. So does someone else's comment hidden
 * after reports, as "removed" (Shahin, 2026-12-18); its writer sees it as it is, marked [hidden] with its appeal.
 */
function toCommentDto(
  comment: CommentWithAuthor,
  viewerId: string,
  canModerate: boolean,
  likedIds: ReadonlySet<string>,
  replyCounts: ReadonlyMap<string, number>,
  signer: UrlSigner,
  hidden: ReadonlyMap<string, HiddenInfoDto> = new Map(),
): CommentDto {
  const mine = comment.authorId !== null && comment.authorId === viewerId;
  const removedForMe = comment.hiddenAt !== null && !mine;
  const up = comment.deletion === null && !removedForMe;
  return {
    id: comment.id,
    markerId: comment.markerId,
    placeId: comment.placeId,
    body: up ? comment.body : '',
    author: up && comment.author ? toUserSummary(comment.author, signer) : null,
    deletion: comment.deletion ?? (removedForMe ? 'removed' : null),
    hidden:
      up && mine && comment.hiddenAt
        ? (hidden.get(comment.id) ?? { reason: null, appealStatus: null })
        : null,
    likeCount: up ? comment.likeCount : 0,
    likedByMe: up && likedIds.has(comment.id),
    canDelete: up && (canModerate || comment.authorId === viewerId),
    parentId: comment.parentId,
    replyCount: replyCounts.get(comment.id) ?? 0,
    mentions: up
      ? comment.mentions.map(({ user }) => ({
          userId: user.id,
          username: user.username ?? '',
        }))
      : [],
    createdAt: comment.createdAt.toISOString(),
  };
}
