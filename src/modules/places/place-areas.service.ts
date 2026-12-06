import { Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PhotonClient } from './photon.client';

/** Places read per backfill round. */
export const PLACE_AREAS_BATCH = 50;
/** Gap between two backfill lookups, so a deploy with many old places stays gentle on Photon. */
export const PLACE_AREAS_PAUSE_MS = 500;
/** Failed lookups in a row after which Photon looks down: the run stops and the job tries again later. */
export const PLACE_AREAS_MAX_FAILURES_IN_A_ROW = 20;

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
   * Every place Explore can show that has no country yet, a batch at a time with a short gap between lookups. A
   * failed lookup skips that place (the next deploy tries it again) and the run goes on (Shahin, 2026-12-06: one
   * busy moment on Photon left Hungary unfilled). Only when lookups keep failing in a row (Photon looks down) does
   * it throw, so the job tries again later; what was saved stays saved.
   */
  async backfill(
    pauseMs = PLACE_AREAS_PAUSE_MS,
    maxFailuresInARow = PLACE_AREAS_MAX_FAILURES_IN_A_ROW,
  ): Promise<{ filled: number; skipped: number }> {
    let filled = 0;
    const skipped: string[] = [];
    let failuresInARow = 0;
    for (;;) {
      const places = await this.missing(PLACE_AREAS_BATCH, skipped);
      for (const place of places) {
        if (filled + skipped.length > 0 && pauseMs > 0) await sleep(pauseMs);
        try {
          await this.save(place);
          filled++;
          failuresInARow = 0;
        } catch (error) {
          skipped.push(place.id);
          if (++failuresInARow >= maxFailuresInARow) {
            throw new Error(
              `Photon failed ${failuresInARow} times in a row (${filled} filled, ${skipped.length} skipped): ${(error as Error).message}`,
            );
          }
        }
      }
      if (places.length < PLACE_AREAS_BATCH) {
        return { filled, skipped: skipped.length };
      }
    }
  }

  /** Places still without a country, leaving out the ones this run already skipped. */
  private missing(
    limit: number,
    skipped: string[],
  ): Promise<{ id: string; lat: number; lng: number }[]> {
    const notSkipped = (column: string) =>
      Prisma.sql`${Prisma.raw(column)} <> ALL(${skipped}::uuid[])`;
    return this.prisma.$queryRaw`
      SELECT p.id, p.lat, p.lng FROM places p WHERE p.id IN (
        (SELECT id FROM places WHERE "countryCode" IS NULL AND source = 'user' AND ${notSkipped('id')} LIMIT ${limit})
        UNION
        (SELECT id FROM places WHERE "countryCode" IS NULL AND popularity > 0 AND ${notSkipped('id')} LIMIT ${limit})
        UNION
        (SELECT DISTINCT m."placeId" FROM markers m JOIN places mp ON mp.id = m."placeId"
          WHERE mp."countryCode" IS NULL AND ${notSkipped('mp.id')} LIMIT ${limit}))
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
