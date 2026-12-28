import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { Prisma } from '../../generated/prisma/client';
import { cardUrl, thumbUrl } from '../photos/photo-keys';
import { placeImageCardUrl, placeImageThumbUrl } from './place-image-keys';
import { LISTED } from './spot-sql';

/** A place's image: one of its photos (`trip`) or a Commons image. */
export interface PlaceCover {
  id: string;
  source: 'trip' | 'commons';
  thumbUrl: string | null;
  /** The 640 px copy for Explore's cards; null until the worker has made it. */
  cardUrl: string | null;
}

/** The best photo first: the most likes, then the first uploaded, so a cover nobody liked stays put (Shahin, 2026-11-29). */
export const BEST_PHOTO_FIRST = Prisma.sql`q.likes DESC, q."createdAt" ASC, q.id`;

/**
 * Which photos may represent a place, and its image: on its map pin and card,
 * and on the pin of a stop there without a cover of its own. Its own service so
 * trips can use it without the places module.
 */
@Injectable()
export class PlaceCoversService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Each place's image for this viewer, by place id: its photo with the most
   * likes that may represent it (see `representativePhotos`), else its most
   * liked ready Commons image (the first in Commons order on a tie). A place
   * with a Commons image keeps it until one of people's photos has a like
   * (Shahin, 2026-11-29); without one, its first photo shows at once. Places
   * without any image are left out.
   */
  async coversOf(
    userId: string,
    placeIds: string[],
  ): Promise<Map<string, PlaceCover>> {
    const ids = [...new Set(placeIds)];
    if (ids.length === 0) return new Map();
    const [photos, commons] = await Promise.all([
      this.prisma.$queryRaw<
        { placeId: string; id: string; hasCard: boolean; likes: number }[]
      >`
        SELECT DISTINCT ON (q."placeId") q."placeId" AS "placeId", q.id, q."hasCard", q.likes
        FROM (${this.representativePhotos(userId, ids)}) q
        ORDER BY q."placeId", ${BEST_PHOTO_FIRST}`,
      this.prisma.$queryRaw<
        { placeId: string; id: string; hasCard: boolean }[]
      >`
        SELECT DISTINCT ON ("placeId") "placeId", id, "hasCard"
        FROM place_images
        WHERE "placeId" = ANY(${ids}::uuid[]) AND status = 'ready'
        ORDER BY "placeId", "likeCount" DESC, rank, id`,
    ]);
    const covers = new Map<string, PlaceCover>();
    for (const row of commons) {
      covers.set(row.placeId, {
        id: row.id,
        source: 'commons',
        thumbUrl: placeImageThumbUrl(this.storage, row.id),
        cardUrl: placeImageCardUrl(this.storage, row),
      });
    }
    for (const row of photos) {
      if (!photoBeatsCommons(row.likes, covers.has(row.placeId))) continue;
      covers.set(row.placeId, {
        id: row.id,
        source: 'trip',
        thumbUrl: thumbUrl(this.storage, row.id),
        cardUrl: cardUrl(this.storage, row),
      });
    }
    return covers;
  }

  /**
   * Ready photos that may represent one of [placeIds] (its cover, so its map
   * pin, and its card): only the photos in its public album (Two worlds,
   * 2026-12-13: nothing from a trip goes public, public trips included), while
   * the place has one (`PUBLIC_ALBUM_PLACE`). No likes needed (Shahin,
   * 2026-11-29); the most liked first. Hidden photos and suspended uploaders
   * are left out. A block with the viewer leaves out the uploader's photos.
   * Columns: id, placeId, hasCard, likes, createdAt.
   */
  representativePhotos(userId: string, placeIds: string[]): Prisma.Sql {
    const likes = Prisma.sql`(
      SELECT count(*)::int FROM likes l
      WHERE l."targetType" = 'photo' AND l."targetId" = ph.id AND l."userId" <> ph."uploaderId")`;
    return Prisma.sql`
      SELECT ph.id, ph."placeId", ph."hasCard", ${likes} AS likes, ph."createdAt"
      FROM photos ph
      JOIN places p ON p.id = ph."placeId"
      WHERE ph.kind = 'place' AND ph."placeId" = ANY(${placeIds}::uuid[])
        AND ph.status = 'ready' AND ph."hiddenAt" IS NULL
        AND ${ownerActive(Prisma.sql`ph."uploaderId"`)}
        AND ${notBlockedWith(userId, Prisma.sql`ph."uploaderId"`)}
        AND ${PUBLIC_ALBUM_PLACE}`;
  }
}

/**
 * A place over `places p` that has a public album (Two worlds, 2026-12-13):
 * an OSM place, or a spot on the public map (`LISTED`). A trip spot (not on
 * the map) has none, and a hidden or deleted spot's album shows nowhere.
 */
export const PUBLIC_ALBUM_PLACE = LISTED;

/** Whether the place has a public album (`PUBLIC_ALBUM_PLACE`). */
export async function hasPublicAlbum(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  placeId: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<unknown[]>`
    SELECT 1 FROM places p WHERE p.id = ${placeId}::uuid AND ${PUBLIC_ALBUM_PLACE}`;
  return rows.length > 0;
}

/** People's best photo is the cover over a Commons image only once it has a like. */
export function photoBeatsCommons(likes: number, hasCommons: boolean): boolean {
  return likes > 0 || !hasCommons;
}

/** No block between `userId` and the user in `column`, in either direction. */
function notBlockedWith(userId: string, column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM blocks b
    WHERE (b."blockerId" = ${userId}::uuid AND b."blockedId" = ${column})
       OR (b."blockedId" = ${userId}::uuid AND b."blockerId" = ${column}))`;
}

/** Suspended (or deleting) users' public content leaves discovery. */
function ownerActive(ownerId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM users u WHERE u.id = ${ownerId} AND u.status = 'active')`;
}
