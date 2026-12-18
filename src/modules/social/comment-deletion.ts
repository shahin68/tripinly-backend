import type { CommentDeletion, Prisma } from '../../generated/prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Turns comments into grey lines (Shahin, 2026-12-01): their text, likes and
 * mentions go, while their replies and the notifications about them stay.
 * Comments already down are left as they are. Returns the ones taken down,
 * already counted off their stops' comment counts.
 */
export async function takeDownComments(
  tx: Tx,
  ids: string[],
  deletion: CommentDeletion,
): Promise<string[]> {
  if (ids.length === 0) return [];
  const down = await tx.$queryRaw<
    { id: string; markerId: string | null; hidden: boolean }[]
  >`
    UPDATE comments
    SET deletion = ${deletion}::"CommentDeletion", body = '', "likeCount" = 0, "updatedAt" = now()
    WHERE id = ANY(${ids}::uuid[]) AND deletion IS NULL
    RETURNING id, "markerId", "hiddenAt" IS NOT NULL AS hidden`;
  if (down.length === 0) return [];
  const downIds = down.map((row) => row.id);
  await tx.commentMention.deleteMany({ where: { commentId: { in: downIds } } });
  await tx.like.deleteMany({
    where: { targetType: 'comment', targetId: { in: downIds } },
  });
  // Spot comments have no count to keep (Two worlds, 2026-12-13); a hidden one is already off it.
  await countOff(
    tx,
    down.flatMap((row) => (row.hidden ? [] : (row.markerId ?? []))),
  );
  return downIds;
}

/** Takes one comment per entry off its stop's comment count ([by] -1 puts them back: a comment no longer hidden). */
export async function countOff(
  tx: Tx,
  markerIds: string[],
  by = 1,
): Promise<void> {
  const perMarker = new Map<string, number>();
  for (const id of markerIds) perMarker.set(id, (perMarker.get(id) ?? 0) + by);
  for (const [markerId, count] of perMarker) {
    await tx.$executeRaw`
      UPDATE markers SET "commentCount" = greatest(0, "commentCount" - ${count})
      WHERE id = ${markerId}::uuid`;
  }
}

/** A stop's comment count now, for the `comment.deleted` event; 0 once the stop is gone, and on a spot. */
export async function commentCountOf(
  tx: Pick<Tx, 'marker'>,
  markerId: string | null,
): Promise<number> {
  if (!markerId) return 0;
  const marker = await tx.marker.findUnique({
    where: { id: markerId },
    select: { commentCount: true },
  });
  return marker?.commentCount ?? 0;
}
