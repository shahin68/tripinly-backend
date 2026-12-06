import { Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PhotonClient } from './photon.client';

/** Places read per backfill round. */
export const PLACE_AREAS_BATCH = 50;
/** Gap between two backfill lookups, so a deploy with many old places stays gentle on Photon. */
export const PLACE_AREAS_PAUSE_MS = 500;

/**
 * Saves each place's country, region and city (Shahin, 2026-12-06: Explore's picked place matches them, no boxes,
 * no country mixups). Only places Explore can show need them: user places, places with flames and places with a
 * stop. A new stop or flame queues its place at once (fillPlace); once per deploy the backfill takes every place
 * still without them, old ones and lookups that failed. Places never move: one lookup each.
 */
@Injectable()
export class PlaceAreasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly photon: PhotonClient,
  ) {}

  /** One place, if it still has no country. Throws when Photon fails, so the job tries again. */
  async fillPlace(placeId: string): Promise<boolean> {
    const [place] = await this.prisma.$queryRaw<
      { id: string; lat: number; lng: number }[]
    >`SELECT id, lat, lng FROM places WHERE id = ${placeId}::uuid AND "countryCode" IS NULL`;
    if (!place) return false;
    await this.save(place);
    return true;
  }

  /**
   * Every place Explore can show that has no country yet, a batch at a time with a short gap between lookups.
   * Throws at the first Photon failure (what was saved stays saved), so the job tries again later.
   */
  async backfill(pauseMs = PLACE_AREAS_PAUSE_MS): Promise<{ filled: number }> {
    let filled = 0;
    for (;;) {
      const places = await this.missing(PLACE_AREAS_BATCH);
      for (const place of places) {
        if (filled > 0 && pauseMs > 0) await sleep(pauseMs);
        await this.save(place);
        filled++;
      }
      if (places.length < PLACE_AREAS_BATCH) return { filled };
    }
  }

  private missing(
    limit: number,
  ): Promise<{ id: string; lat: number; lng: number }[]> {
    return this.prisma.$queryRaw`
      SELECT p.id, p.lat, p.lng FROM places p WHERE p.id IN (
        (SELECT id FROM places WHERE "countryCode" IS NULL AND source = 'user' LIMIT ${limit})
        UNION
        (SELECT id FROM places WHERE "countryCode" IS NULL AND popularity > 0 LIMIT ${limit})
        UNION
        (SELECT DISTINCT m."placeId" FROM markers m JOIN places mp ON mp.id = m."placeId"
          WHERE mp."countryCode" IS NULL LIMIT ${limit}))
      LIMIT ${limit}`;
  }

  private async save(place: {
    id: string;
    lat: number;
    lng: number;
  }): Promise<void> {
    const area = await this.photon.areaAt(place);
    await this.prisma.place.update({ where: { id: place.id }, data: area });
  }
}
