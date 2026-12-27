import type { Redis } from 'ioredis';

/** Bumped after each OSM import; part of every in-view cache key, so old entries are skipped. */
export const IN_VIEW_CACHE_VERSION_KEY = 'places:in-view:version';
/** In-view results are cached per rounded bbox, zoom, categories, limit and language. */
export const IN_VIEW_CACHE_TTL_SECONDS = 60;

/** The next in-view reads skip every cached entry. */
export async function clearInViewCache(redis: Redis): Promise<void> {
  try {
    await redis.incr(IN_VIEW_CACHE_VERSION_KEY);
  } catch {
    // The 60 s TTL clears the cache anyway.
  }
}
