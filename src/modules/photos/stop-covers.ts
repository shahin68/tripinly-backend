import type { EventEmitter2 } from '@nestjs/event-emitter';
import { domainEvent, DomainEvents } from '../../common/events/domain-events';
import { Prisma } from '../../generated/prisma/client';

/** The order of a stop's trip album (Two worlds, 2026-12-13): the trip owner's photos, then members', each most liked, then first uploaded. */
export const TRIP_ALBUM_ORDER = Prisma.sql`(ph."uploaderId" = t."ownerId") DESC, ph."likeCount" DESC, ph."createdAt" ASC, ph.id`;

/**
 * Sets each stop's cover to the first ready, shown photo of its trip album
 * (`TRIP_ALBUM_ORDER`), or none. Nobody picks a cover (Make cover is gone):
 * call this whenever a stop's photos change (ready, deleted, taken off,
 * hidden, liked). Returns the stops whose cover changed, for
 * `announceCovers` once the transaction has committed.
 */
export async function refreshStopCovers(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  markerIds: readonly (string | null)[],
): Promise<CoverChange[]> {
  const ids = [...new Set(markerIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return [];
  return tx.$queryRaw<CoverChange[]>`
    WITH best AS (
      SELECT m.id, (
        SELECT ph.id FROM photos ph
        WHERE ph."markerId" = m.id AND ph.status = 'ready' AND ph."hiddenAt" IS NULL
        ORDER BY ${TRIP_ALBUM_ORDER}
        LIMIT 1
      ) AS cover
      FROM markers m JOIN trips t ON t.id = m."tripId"
      WHERE m.id = ANY(${ids}::uuid[])
    )
    UPDATE markers m SET "coverPhotoId" = best.cover
    FROM best
    WHERE m.id = best.id AND m."coverPhotoId" IS DISTINCT FROM best.cover
    RETURNING m.id AS "markerId", m."tripId", m."coverPhotoId" AS "photoId"`;
}

/** A stop whose cover changed: its new cover, or null (the pin shows its place's image). */
export interface CoverChange {
  markerId: string;
  tripId: string;
  photoId: string | null;
}

/** Tells the stops' trip rooms about their new covers (marker.cover_changed). */
export function announceCovers(
  events: EventEmitter2,
  actorId: string,
  changes: readonly CoverChange[],
): void {
  for (const { markerId, tripId, photoId } of changes) {
    events.emit(
      DomainEvents.MARKER_COVER_CHANGED,
      domainEvent(
        DomainEvents.MARKER_COVER_CHANGED,
        actorId,
        { markerId, photoId },
        tripId,
      ),
    );
  }
}

/**
 * Takes the trip photos matching [where] off their stop and trip before the
 * stop, day or trip goes (or their uploader leaves it): they stay with their
 * uploaders, shown nowhere (Two worlds, 2026-12-13). Returns how many.
 */
export async function takeOffTrip(
  tx: Pick<Prisma.TransactionClient, 'photo'>,
  where: Prisma.PhotoWhereInput,
): Promise<number> {
  const { count } = await tx.photo.updateMany({
    where: { kind: 'trip', ...where },
    data: { markerId: null, tripId: null },
  });
  return count;
}
