import type {
  Notification,
  PrismaClient,
  ReportTargetType,
} from '../../generated/prisma/client';
import type { ContentHiddenPayload } from './notification-types';

type Row = Pick<Notification, 'id' | 'type' | 'placeId' | 'payload'>;

/**
 * The "hidden after reports" notices that can't be removed yet (Shahin, 2026-12-18: "you can miss where and what got
 * reported"): a spot_hidden or content_hidden row whose spot, photo, trip, stop or comment is still hidden and has no
 * appeal sent. Once the appeal is sent, or the item is back or gone, the row is like any other. The one check behind
 * `canRemove`, DELETE /notifications/{id} and Clear all.
 */
export async function keptNoticeIds(
  prisma: Pick<
    PrismaClient,
    'place' | 'photo' | 'trip' | 'marker' | 'comment' | 'appeal'
  >,
  rows: readonly Row[],
): Promise<Set<string>> {
  const items = rows.flatMap(
    (row): { rowId: string; type: string; id: string }[] => {
      if (row.type === 'spot_hidden' && row.placeId) {
        return [{ rowId: row.id, type: 'place', id: row.placeId }];
      }
      if (row.type === 'content_hidden') {
        const payload = row.payload as unknown as ContentHiddenPayload;
        return [
          { rowId: row.id, type: payload.targetType, id: payload.targetId },
        ];
      }
      return [];
    },
  );
  if (!items.length) return new Set();
  const ids = (type: ReportTargetType): string[] =>
    items.filter((item) => item.type === type).map((item) => item.id);
  const hiddenWhere = (type: ReportTargetType) => ({
    id: { in: ids(type) },
    hiddenAt: { not: null },
  });
  const [places, photos, trips, markers, comments, appeals] = await Promise.all(
    [
      prisma.place.findMany({
        where: { id: { in: ids('place') }, mapState: 'hidden' },
        select: { id: true },
      }),
      prisma.photo.findMany({
        where: hiddenWhere('photo'),
        select: { id: true },
      }),
      prisma.trip.findMany({
        where: hiddenWhere('trip'),
        select: { id: true },
      }),
      prisma.marker.findMany({
        where: hiddenWhere('marker'),
        select: { id: true },
      }),
      prisma.comment.findMany({
        where: { ...hiddenWhere('comment'), deletion: null },
        select: { id: true },
      }),
      prisma.appeal.findMany({
        where: { targetId: { in: items.map((item) => item.id) } },
        select: { targetType: true, targetId: true },
      }),
    ],
  );
  const hidden = new Set([
    ...places.map((r) => `place:${r.id}`),
    ...photos.map((r) => `photo:${r.id}`),
    ...trips.map((r) => `trip:${r.id}`),
    ...markers.map((r) => `marker:${r.id}`),
    ...comments.map((r) => `comment:${r.id}`),
  ]);
  const appealed = new Set(appeals.map((a) => `${a.targetType}:${a.targetId}`));
  return new Set(
    items
      .filter(
        (item) =>
          hidden.has(`${item.type}:${item.id}`) &&
          !appealed.has(`${item.type}:${item.id}`),
      )
      .map((item) => item.rowId),
  );
}
