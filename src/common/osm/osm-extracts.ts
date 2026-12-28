/**
 * Where the OSM import and the transit builder download `<region>-latest.osm.pbf`:
 * Geofabrik first, then a mirror with the same paths when Geofabrik fails
 * (Shahin, 2026-12-01: Geofabrik refused Railway's servers for a night while
 * it answered everyone else).
 */

/** OpenStreetMap France's copy of the extracts, under Geofabrik's region paths. */
export const OSM_EXTRACT_FALLBACK_DEFAULT =
  'https://download.openstreetmap.fr/extracts';

/**
 * Regions the mirror lists under another name (Shahin, 2026-12-28). Only asked
 * once the usual name failed there too, as either site can rename its files.
 * The mirror's UK file also holds Northern Ireland, which Geofabrik puts in the
 * Ireland one.
 */
const MIRROR_NAMES: Readonly<Record<string, string>> = {
  'europe/great-britain': 'europe/united_kingdom',
};

/** [region]'s extract at [base], then at [fallback] when one is set, there also under its own name. */
export function extractUrls(
  region: string,
  base: string,
  fallback?: string,
): string[] {
  const url = (root: string, name: string) =>
    `${root.replace(/\/+$/, '')}/${name}-latest.osm.pbf`;
  const mirrorNames = [region, MIRROR_NAMES[region]].filter(Boolean);
  return [
    url(base, region),
    ...(fallback ? mirrorNames.map((name) => url(fallback, name)) : []),
  ];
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
