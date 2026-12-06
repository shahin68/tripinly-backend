/**
 * Where the OSM import and the transit builder get `<region>-latest.osm.pbf`:
 * our own copy in storage while it's fresh, else Geofabrik, then a mirror with
 * the same paths when Geofabrik fails (Shahin, 2026-12-01: Geofabrik refused
 * Railway's servers for a night while it answered everyone else).
 */

/**
 * Our own copy of each extract in storage, saved every month by the "OSM extracts" GitHub workflow
 * (.github/workflows/osm-extracts.yml), which Geofabrik doesn't refuse (Shahin, 2026-12-06: it kept refusing Railway's
 * shared addresses). Read first while it's fresh; otherwise the downloads below run as before.
 */
export function extractCopyKey(region: string): string {
  return `osm-extracts/${region}-latest.osm.pbf`;
}

/** The copy's metadata with the date of its OSM data (Geofabrik's Last-Modified), as the workflow stores it. */
export const EXTRACT_AT_METADATA = 'extract-at';

/** How old our copy may be before imports download again (OSM_EXTRACT_COPY_MAX_AGE_DAYS). */
export const OSM_EXTRACT_COPY_MAX_AGE_DAYS_DEFAULT = 7;

/** Our copy stored at [storedAt] is used: at most [maxAgeDays] old; 0 never uses it. */
export function isCopyFresh(
  storedAt: Date | undefined,
  maxAgeDays: number,
  now: Date = new Date(),
): boolean {
  if (maxAgeDays <= 0 || !storedAt) return false;
  return now.getTime() - storedAt.getTime() <= maxAgeDays * 24 * 60 * 60 * 1000;
}

/** A date from the copy's [EXTRACT_AT_METADATA], or null when it's missing or unreadable. */
export function extractDate(value: string | undefined): Date | null {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/** OpenStreetMap France's copy of the extracts, under Geofabrik's region paths. */
export const OSM_EXTRACT_FALLBACK_DEFAULT =
  'https://download.openstreetmap.fr/extracts';

/** [region]'s extract at [base], then at [fallback] when one is set. */
export function extractUrls(
  region: string,
  base: string,
  fallback?: string,
): string[] {
  return [base, fallback]
    .filter((root): root is string => Boolean(root))
    .map((root) => `${root.replace(/\/+$/, '')}/${region}-latest.osm.pbf`);
}

/**
 * Runs [download] on each of [urls] until one works; before the next, [onFailover]
 * hears which one failed and why. The last failure is thrown as it is.
 */
export async function fromFirstThatWorks<T>(
  urls: readonly string[],
  download: (url: string, isLast: boolean) => Promise<T>,
  onFailover: (failed: string, error: unknown, next: string) => void,
): Promise<T> {
  for (let index = 0; ; index++) {
    const isLast = index === urls.length - 1;
    try {
      return await download(urls[index], isLast);
    } catch (error) {
      if (isLast) throw error;
      onFailover(urls[index], error, urls[index + 1]);
    }
  }
}
