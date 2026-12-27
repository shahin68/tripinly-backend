export const OSM_IMPORT_QUEUE = 'osm-import';

/** Corrects the fame of places already imported (FameService.correctPlaces). */
export const FAME_JOB = 'fame';

export interface OsmImportJob {
  /** Not on a FAME_JOB. */
  region?: string;
}

/** BullMQ ids can't contain ':'; region paths contain '/'. */
export function regionJobKey(prefix: string, region: string): string {
  return `${prefix}-${region.replace(/[^a-z0-9-]/g, '-')}`;
}
