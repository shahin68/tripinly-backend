/**
 * Where public transport routes work: one recipe per city, read by the api
 * (coverage areas, sent to the apps), the transit builder (what to download
 * and build) and the transit service. A city goes live by adding its id to
 * TRANSIT_REGIONS on Railway (docs/knowledge/10-maps-places-routing.md).
 */
export interface TransitRegion {
  id: string;
  /** Shown to people, e.g. in the app's "not available here" note. */
  name: string;
  /** Covered area: routes start and end inside it. */
  bbox: { south: number; west: number; north: number; east: number };
  /** IANA time zone the timetables run in. */
  timeZone: string;
  /** GTFS timetables, merged into one build. */
  feeds: TransitFeed[];
  /** Geofabrik extract the streets (walking to and from stops) are cut from. */
  osmExtract: string;
}

/**
 * One GTFS timetable: an open download ([url]) or a data set of the Mobilitätsverbünde Österreich data platform
 * ([mvo], its German name), which needs a registered login (MVO_USERNAME/MVO_PASSWORD on the builder).
 */
/** [licence]: named in the map's credit where its terms ask for it (CC BY); null where the credit alone is asked for (MVO). */
export type TransitFeed = {
  id: string;
  licence: string | null;
  credit: string;
} & ({ url: string; mvo?: never } | { mvo: string; url?: never });

/** The credit the MVO terms of use ask for, on every MVO data set. */
const MVO_CREDIT =
  'Datenquelle: Mobilitätsverbünde Österreich OG – data.mobilitaetsverbuende.at';
const mvo = (id: string, name: string): TransitFeed => ({
  id,
  mvo: name,
  // Their terms ask for the credit; the licence is named in the app's credits sheet (Shahin, 2026-12-16: shorter).
  licence: null,
  credit: MVO_CREDIT,
});

export const TRANSIT_REGIONS: Record<string, TransitRegion> = {
  vienna: {
    id: 'vienna',
    name: 'Vienna',
    bbox: { south: 48.11, west: 16.18, north: 48.33, east: 16.58 },
    timeZone: 'Europe/Vienna',
    feeds: [
      {
        id: 'wl',
        url: 'https://www.wienerlinien.at/ogd_realtime/doku/ogd/gtfs/gtfs.zip',
        licence: 'CC BY 4.0',
        // Vienna's open data portal asks for this credit (checked again before launch).
        credit: 'Wiener Linien, Datenquelle: Stadt Wien – data.wien.gv.at',
      },
    ],
    osmExtract: 'europe/austria',
  },
  /**
   * All of Austria (Shahin, 2026-12-16): trains from the railway data set, every other line from the regional
   * transport authorities, which leave the railways out so nothing is counted twice. Vienna's own lines come
   * with the Eastern Region (VOR), so the Wiener Linien feed isn't added here.
   */
  austria: {
    id: 'austria',
    name: 'Austria',
    bbox: { south: 46.37, west: 9.53, north: 49.02, east: 17.17 },
    timeZone: 'Europe/Vienna',
    feeds: [
      mvo('rail', 'Fahrplandaten Eisenbahn (GTFS) - aktuell'),
      mvo('vor', 'Fahrplandaten Verkehrsverbund Ost-Region (GTFS)'),
      mvo('ooevv', 'Fahrplandaten Oberösterreichischer Verkehrsverbund (GTFS)'),
      mvo('linz', 'Fahrplandaten Linz AG (GTFS)'),
      mvo('svv', 'Fahrplandaten Salzburger Verkehrsverbund (GTFS)'),
      mvo('stmk', 'Fahrplandaten Verkehrsverbund Steiermark (GTFS)'),
      mvo('vvt', 'Fahrplandaten Verkehrsverbund Tirol (GTFS)'),
      mvo('vmobil', 'Fahrplandaten Verkehrsverbund Vorarlberg (GTFS)'),
      mvo('kaernten', 'Fahrplandaten Verkehrsverbund Kärntner Linien (GTFS)'),
    ],
    osmExtract: 'europe/austria',
  },
};

export const TRANSIT_REGION_IDS = Object.keys(TRANSIT_REGIONS);

/** The region containing both points, if any. */
export function regionFor(
  ids: readonly string[],
  ...points: { lat: number; lng: number }[]
): TransitRegion | undefined {
  return ids
    .map((id) => TRANSIT_REGIONS[id])
    .find(
      (region) =>
        region !== undefined &&
        points.every(
          ({ lat, lng }) =>
            lat >= region.bbox.south &&
            lat <= region.bbox.north &&
            lng >= region.bbox.west &&
            lng <= region.bbox.east,
        ),
    );
}

/** "Wiener Linien, … (CC BY 4.0)" for the regions given. */
export function transitCredit(regions: readonly TransitRegion[]): string {
  // Many feeds share one credit (every MVO data set): each credit once.
  return [
    ...new Set(
      regions
        .flatMap((region) => region.feeds)
        .map((feed) =>
          feed.licence ? `${feed.credit} (${feed.licence})` : feed.credit,
        ),
    ),
  ].join(', ');
}
