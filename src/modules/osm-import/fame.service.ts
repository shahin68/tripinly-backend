import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import { Prisma } from '../../generated/prisma/client';
import { clearInViewCache } from '../places/places-cache';
import { WIKIMEDIA_BATCH, WikimediaClient } from '../places/wikimedia.client';
import { FAMOUS_QRANK, TOPIC_RECHECK_DAYS, topicIsElsewhere } from './fame';

/**
 * Finds out which Wikidata items of famous places are places themselves
 * (fame.ts) and corrects the places that borrowed another topic's fame.
 */
@Injectable()
export class FameService {
  private readonly logger = new Logger(FameService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly wikimedia: WikimediaClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /**
   * Looks up where these items are, about 50 a second, and keeps the answers. Known ones are skipped, but an item
   * without a location is asked again after TOPIC_RECHECK_DAYS, as Wikidata may have got one since.
   */
  async checkTopics(ids: string[]): Promise<number> {
    const known = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM wikidata_topics
      WHERE lat IS NOT NULL OR "checkedAt" > now() - make_interval(days => ${TOPIC_RECHECK_DAYS}::int)`;
    const skip = new Set(known.map(({ id }) => id));
    const wanted = [...new Set(ids)].filter((id) => !skip.has(id));
    for (let from = 0; from < wanted.length; from += WIKIMEDIA_BATCH) {
      const batch = wanted.slice(from, from + WIKIMEDIA_BATCH);
      const found = await this.wikimedia.wikidataLocations(batch);
      await this.prisma.$executeRaw`
        INSERT INTO wikidata_topics (id, lat, lng, "checkedAt")
        SELECT t.id, t.lat, t.lng, now()
        FROM jsonb_to_recordset(${JSON.stringify(batch.map((id) => ({ id, ...found.get(id) })))}::jsonb)
          AS t(id text, lat float8, lng float8)
        ON CONFLICT (id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, "checkedAt" = EXCLUDED."checkedAt"`;
    }
    return wanted.length;
  }

  /** The items famous places have that were never looked up. */
  async uncheckedTopics(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT t.id FROM places p, ${TOPICS}
      WHERE p.qrank >= ${FAMOUS_QRANK} AND NOT EXISTS (SELECT 1 FROM wikidata_topics w WHERE w.id = t.id)`;
    return rows.map(({ id }) => id);
  }

  /**
   * Corrects what is already imported, without a new import: looks the unchecked items up, then takes the fame of
   * every place whose items are all elsewhere or no place at all. Its OSM tags' fame isn't stored, so it gets what
   * the kept tags and names say; the region's next import sets it exactly.
   */
  async correctPlaces(): Promise<{ checked: number; corrected: number }> {
    const topics = await this.uncheckedTopics();
    if (topics.length) {
      this.logger.log(`Fame: looking up ${topics.length} Wikidata topics`);
    }
    const checked = await this.checkTopics(topics);
    const corrected = await this.prisma.$executeRaw`
      UPDATE places p SET "updatedAt" = now(), prominence = least(50,
          CASE WHEN p.tags ? 'wikipedia' THEN 20 ELSE 0 END
          + CASE WHEN p.category = 'attraction' THEN 10 ELSE 0 END
          + least(10, 2 * (SELECT count(*) FROM jsonb_object_keys(p.names))))
      WHERE p.prominence > 50 AND p.qrank >= ${FAMOUS_QRANK}
        AND NOT EXISTS (
          SELECT 1 FROM ${TOPICS}
          WHERE NOT ${Prisma.raw(topicIsElsewhere('t.id', 'p.lat', 'p.lng', 'p.category::text'))})`;
    if (corrected) await clearInViewCache(this.redis);
    this.logger.log(
      `Fame: ${checked} topics looked up, ${corrected} places corrected`,
    );
    return { checked, corrected };
  }
}

/** The valid items of a place's `wikidata` tag, as `wikidataIds` reads them. */
const TOPICS = Prisma.sql`LATERAL (
  SELECT btrim(part) AS id FROM unnest(string_to_array(p.tags->>'wikidata', ';')) part
  WHERE btrim(part) ~ '^Q[1-9][0-9]*$') t`;
