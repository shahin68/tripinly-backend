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
  /**
   * Towns spread over the area, [lat, lng]: the transit service asks for routes from each to the next to keep the
   * area in memory (transit-warmup.ts).
   */
  warmUpTowns: [number, number][];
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
    warmUpTowns: [
      [48.2065, 16.3655], // Inner city
      [48.2325, 16.4135], // Kagran
      [48.2575, 16.4005], // Floridsdorf
      [48.2475, 16.3565], // Heiligenstadt
      [48.1975, 16.2615], // Hütteldorf
      [48.1375, 16.2835], // Liesing
      [48.1745, 16.3775], // Favoriten
      [48.1695, 16.4755], // Simmering
    ],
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
    warmUpTowns: [
      [48.2065, 16.3655], // Vienna
      [48.2035, 15.6256], // St. Pölten
      [48.4102, 15.6033], // Krems
      [47.8151, 16.2432], // Wiener Neustadt
      [48.123, 14.872], // Amstetten
      [48.6033, 15.1689], // Zwettl
      [48.77, 14.985], // Gmünd
      [48.57, 16.5767], // Mistelbach
      [47.8456, 16.5233], // Eisenstadt
      [47.2894, 16.205], // Oberwart
      [47.059, 16.324], // Güssing
      [47.0707, 15.4395], // Graz
      [47.3765, 15.091], // Leoben
      [47.41, 15.268], // Bruck an der Mur
      [47.28, 15.97], // Hartberg
      [46.782, 15.538], // Leibnitz
      [47.111, 14.169], // Murau
      [47.567, 14.242], // Liezen
      [46.6247, 14.3053], // Klagenfurt
      [46.6111, 13.8558], // Villach
      [46.799, 13.496], // Spittal an der Drau
      [46.84, 14.844], // Wolfsberg
      [46.829, 12.769], // Lienz
      [48.3069, 14.2858], // Linz
      [48.1575, 14.0289], // Wels
      [48.04, 14.419], // Steyr
      [47.918, 13.799], // Gmunden
      [48.211, 13.488], // Ried im Innkreis
      [48.572, 13.99], // Rohrbach
      [48.511, 14.504], // Freistadt
      [47.7981, 13.0467], // Salzburg
      [47.35, 13.204], // St. Johann im Pongau
      [47.323, 12.796], // Zell am See
      [47.128, 13.811], // Tamsweg
      [47.2682, 11.3933], // Innsbruck
      [47.583, 12.169], // Kufstein
      [47.139, 10.565], // Landeck
      [47.484, 10.718], // Reutte
      [47.239, 10.739], // Imst
      [47.446, 12.392], // Kitzbühel
      [47.5031, 9.7471], // Bregenz
      [47.237, 9.598], // Feldkirch
      [47.154, 9.822], // Bludenz
    ],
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
