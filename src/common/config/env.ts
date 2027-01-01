import { z } from 'zod';
import { parseServiceAccount } from '../../modules/notifications/push.provider';
import { OSM_EXTRACT_FALLBACK_DEFAULT } from '../osm/osm-extracts';
import {
  TRANSIT_REGION_IDS,
  TRANSIT_REGIONS,
} from '../../modules/routing/transit/transit-regions';

const optionalString = z
  .string()
  .trim()
  .transform((value) => (value === '' ? undefined : value))
  .optional();

const booleanFlag = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((value) => value === 'true' || value === '1');

/**
 * Environment variables, validated at startup. The app refuses to boot when one
 * is missing or malformed. Modules add their variables here as they are built
 * (see docs/knowledge/06-architecture-and-infra.md for the full list).
 */
export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    /** Which deployment this is; only `staging` may enable dev sign-in in production mode. */
    DEPLOY_ENV: z.enum(['local', 'staging', 'production']).default('local'),
    /** Set by Railway itself on every deploy (never set by hand): the worker's once-per-deploy jobs key on it. */
    RAILWAY_DEPLOYMENT_ID: optionalString,
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection URL'),
    REDIS_URL: z
      .string()
      .regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL'),
    // Backups and restores (docs/cookbook.md, "Backups and restores").
    /** A restored copy of the database (Railway "Restore into new service"); set only while one exists. Admins copy trips back from it. */
    RESTORE_DATABASE_URL: optionalString.pipe(
      z
        .string()
        .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection URL')
        .optional(),
    ),
    /** How long the note of a deleted account (its id and time, outside the database) is kept, so a restored backup can't bring it back. At least as long as the oldest backup. */
    APP_DELETED_ACCOUNTS_KEEP_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(30)
      .default(30),
    CONSENT_PROOF_RETENTION_YEARS: z.coerce.number().int().min(1).default(5),
    // An account deleted while suspended: its Google or Apple sign-in can't sign up again for this long (keyed hash only).
    SUSPENDED_SIGN_IN_HOLD_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3650)
      .default(365),

    // App settings sent to the clients by GET /v1/app-config, so they change
    // without an app update (docs/knowledge/04-api-spec.md).
    /** How old a map square's places may get before the app reloads them in the background. */
    APP_PLACES_REFRESH_SECONDS: z.coerce.number().int().min(10).default(300),
    /** Longest edge the app shrinks a photo to before uploading it. */
    APP_PHOTO_MAX_EDGE_PX: z.coerce
      .number()
      .int()
      .min(1024)
      .max(4096)
      .default(2560),
    /** JPEG quality the app encodes photos with. */
    APP_PHOTO_JPEG_QUALITY: z.coerce
      .number()
      .int()
      .min(50)
      .max(100)
      .default(85),
    /** Photos the app uploads at the same time. */
    APP_PHOTO_PARALLEL_UPLOADS: z.coerce
      .number()
      .int()
      .min(1)
      .max(4)
      .default(2),
    /** Prominence from which a place gets the largest map pin. */
    APP_PIN_LARGE_MIN_PROMINENCE: z.coerce
      .number()
      .int()
      .min(0)
      .max(100)
      .default(95),
    /** Prominence from which a place gets the middle-sized map pin. */
    APP_PIN_MEDIUM_MIN_PROMINENCE: z.coerce
      .number()
      .int()
      .min(0)
      .max(100)
      .default(60),
    /** Places along the way each leg (stop to next stop) adds to a route's share, kept between the min and the max below. */
    APP_ALONG_THE_WAY_PLACES_PER_LEG: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(20),
    /** Fewest places along the way a route may return (an A→B route, one leg, gets at least this many). */
    APP_ALONG_THE_WAY_MIN_PLACES: z.coerce
      .number()
      .int()
      .min(10)
      .max(1000)
      .default(40),
    /** Most places along the way a route returns, spread over ten stretches of it; wins over the min. */
    APP_ALONG_THE_WAY_MAX_PLACES: z.coerce
      .number()
      .int()
      .min(10)
      .max(1000)
      .default(40),
    /** How far from a route on foot its places along the way may be, also around the walks of a public transport route. */
    APP_ALONG_THE_WAY_WALKING_METERS: z.coerce
      .number()
      .int()
      .min(100)
      .max(2000)
      .default(250),
    /** The same for a route by bike. */
    APP_ALONG_THE_WAY_CYCLING_METERS: z.coerce
      .number()
      .int()
      .min(100)
      .max(3000)
      .default(500),
    /** The same for a route by car. */
    APP_ALONG_THE_WAY_DRIVING_METERS: z.coerce
      .number()
      .int()
      .min(100)
      .max(5000)
      .default(1500),
    /** City search: a city with at least this many people comes before countries, a smaller one after them. */
    APP_SEARCH_BIG_CITY_POPULATION: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(50_000_000)
      .default(500_000),
    /**
     * How many km wide an empty trip's map shows a town of 10,000 people. A bigger city shows more, a village less
     * (destinations.service.ts, viewOf).
     */
    APP_CITY_VIEW_TOWN_KM: z.coerce.number().min(1).max(10).default(3),
    /** The widest an empty trip's map shows a city, in km. */
    APP_CITY_VIEW_MAX_KM: z.coerce.number().min(5).max(60).default(20),
    /** Most place pins the app draws on the map at once, the best known and most liked first. */
    APP_MAP_MAX_PINS: z.coerce.number().int().min(20).max(1000).default(150),
    /**
     * Share of the map pins (per cent of APP_MAP_MAX_PINS) new spots may take below zoom 14, the most flamed first; hot
     * spots and the rest fill the others. At street level (zoom 14+) every new spot in view shows (Shahin, 2026-12-04).
     */
    APP_MAP_NEW_SPOT_SHARE: z.coerce.number().int().min(0).max(100).default(33),
    /**
     * With a category picked, below zoom 14 (from zoom 10), the map tops up with that category's lower-ranked places
     * until it shows this many pins (at most the request's limit); without a category the map is unchanged
     * (Shahin, 2026-12-16).
     */
    APP_MAP_FILTER_MIN_PINS: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(20),
    /** Most places Around a pin sends (and the app draws) at once, spread over the ring. */
    APP_AROUND_MAX_PINS: z.coerce.number().int().min(10).max(500).default(150),
    /** A pin shows its place's photo when it's a Pindover place (a spot on the map, or a place with flames) or its prominence is at least this. */
    APP_PHOTO_PIN_MIN_PROMINENCE: z.coerce
      .number()
      .int()
      .min(0)
      .max(100)
      .default(90),
    /** Most pins drawn with a photo at once, the best ranked first. */
    APP_MAP_MAX_PHOTO_PINS: z.coerce
      .number()
      .int()
      .min(0)
      .max(500)
      .default(100),
    /** Below this camera zoom, place pins shrink to dots so route lines and stops stay readable. */
    APP_PIN_DOT_BELOW_ZOOM: z.coerce.number().min(0).max(22).default(14),
    APP_PIN_GROW_ALL_FROM_ZOOM: z.coerce.number().min(0).max(22).default(18),

    /** Most people in one trip, owner included. Owners add friends in bulk, so this is the only cap. */
    APP_TRIP_MAX_MEMBERS: z.coerce.number().int().min(2).default(50),
    /** Most days in one trip: its date range at creation, a change of dates, or Add day (Shahin, 2026-12-01). */
    APP_TRIP_MAX_DAYS: z.coerce.number().int().min(1).max(365).default(20),
    /** Pro owners' hidden cap on people in one trip, in place of APP_TRIP_MAX_MEMBERS. Api. */
    APP_PRO_TRIP_MAX_MEMBERS: z.coerce
      .number()
      .int()
      .min(2)
      .max(1000)
      .default(200),
    /** Pro owners' hidden cap on days in one trip, in place of APP_TRIP_MAX_DAYS. Api. */
    APP_PRO_TRIP_MAX_DAYS: z.coerce.number().int().min(1).max(365).default(365),
    /**
     * Most stops in one day of a trip, for everyone, Pro too (Shahin 2026-12-19).
     * At most 50: openrouteservice routes 50 points at most, and the day's route reads this too. Api.
     */
    APP_TRIP_MAX_STOPS_PER_DAY: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(50),
    /** Most trips one person owns. Pro has none (Shahin 2026-12-19). Over it after Pro ends: all kept, no new ones. Api. */
    APP_TRIPS_PER_USER: z.coerce.number().int().min(1).max(10000).default(10),
    /** Most open invite links in one trip. A Pro owner has none (Shahin 2026-12-19). Api. */
    APP_TRIP_MAX_INVITES: z.coerce.number().int().min(1).max(500).default(20),
    /** Days an invite link works. Api. */
    APP_INVITE_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    /**
     * Worker: every notification pushes at once; the same one again from the
     * same person (like, unlike, like) within this many seconds is dropped.
     * 0 turns the check off.
     */
    NOTIFICATION_REPEAT_COOLDOWN_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(300)
      .default(5),
    /**
     * Worker: the like and flame counts that push (trip likes, photo likes,
     * flames on a spot someone made), once each; every other like shows only
     * in the notification center. Comma-separated, ascending.
     */
    APP_NOTIFICATION_MILESTONES: z
      .string()
      .default('5,25,100,500,1000,5000')
      .transform((value) => value.split(',').map((item) => Number(item.trim())))
      .pipe(
        z
          .array(z.number().int().min(1).max(1_000_000))
          .min(1)
          .max(20)
          .refine(
            (counts) =>
              counts.every((count, i) => i === 0 || count > counts[i - 1]),
            'must be ascending',
          ),
      ),

    // Auth (docs/knowledge/07-security-and-gdpr.md)
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).default(60),
    /** 32 random bytes, base64. Encrypts stored Apple refresh tokens. */
    ENCRYPTION_KEY: z
      .string()
      .refine(
        (value) => Buffer.from(value, 'base64').length === 32,
        'must be 32 bytes, base64-encoded',
      ),
    /** Comma-separated OAuth client IDs (iOS, Android, web) accepted as `aud`. Google sign-in is off when unset. */
    GOOGLE_CLIENT_IDS: optionalString,
    APPLE_BUNDLE_ID: optionalString,
    APPLE_TEAM_ID: optionalString,
    APPLE_KEY_ID: optionalString,
    /** The .p8 key contents; literal "\n" sequences are accepted. */
    APPLE_PRIVATE_KEY: optionalString,
    /** Base for invite and share links (App Links / Universal Links domain once there is one). */
    APP_LINK_BASE_URL: z
      .string()
      .regex(
        /^[a-z][a-z0-9+.-]*:\/\/\S+$/,
        'must be a URL such as https://pindover.com',
      )
      .default('pindover://app'),
    // Photo storage: Cloudflare R2 (any S3-compatible store; VersityGW locally).
    // Photo endpoints answer 503 while unset.
    R2_ACCOUNT_ID: optionalString,
    /** Overrides the endpoint derived from R2_ACCOUNT_ID, e.g. http://localhost:7070 for the local VersityGW. */
    R2_ENDPOINT: z
      .string()
      .trim()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    R2_ACCESS_KEY_ID: optionalString,
    R2_SECRET_ACCESS_KEY: optionalString,
    R2_BUCKET: optionalString,

    // Places (docs/knowledge/10-maps-places-routing.md)
    /** Photon geocoder for address and city search. Public komoot instance at first, self-hosted later. */
    PHOTON_BASE_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .default('https://photon.komoot.io'),
    /**
     * Hot count (popularity) a place needs before it ranks on the map by it,
     * ahead of every other place; below it, prominence (QRank) ranks it.
     */
    APP_PLACE_RANK_MIN_HOT_COUNT: z.coerce
      .number()
      .int()
      .min(1)
      .max(100000)
      .default(5),
    // Custom spots on the public map (02-domain-rules.md, "Custom spots on the map").
    /** Days a new spot stays on the map to gather flames. Api and worker (the spot check ends them). */
    APP_SPOT_TRIAL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    /** A new account's first days: one spot on the map until the account is this old, then no wait (0 = no wait). */
    APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS: z.coerce
      .number()
      .int()
      .min(0)
      .max(90)
      .default(7),
    /** "Is this spot real?" (Two worlds, 2026-12-13): the weighed Yes score that approves a spot. Api. */
    APP_SPOT_VOTE_YES_SCORE: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(5),
    /** The weighed No score that takes a spot out of Spotlight before it is approved. Api. */
    APP_SPOT_VOTE_NO_SCORE: z.coerce.number().int().min(1).max(1000).default(5),
    /** What a Pro user's vote weighs (everyone else 1). Api. */
    APP_VOTE_WEIGHT_PRO: z.coerce.number().int().min(1).max(10).default(2),
    /** What a trusted person's vote weighs (the star). Trusted and Pro: the higher of the two. Api. */
    APP_VOTE_WEIGHT_TRUSTED: z.coerce.number().int().min(1).max(10).default(3),
    /** Trust star (Two worlds, 2026-12-13): days an account must be older than to earn it, Pro or not. Worker (the trust job). */
    APP_TRUST_MIN_ACCOUNT_DAYS: z.coerce
      .number()
      .int()
      .min(0)
      .max(365)
      .default(30),
    /** Trust star: approved spots that count as others confirming the person's work (or the photo likes below). Worker. */
    APP_TRUST_MIN_APPROVED_SPOTS: z.coerce
      .number()
      .int()
      .min(0)
      .max(100)
      .default(1),
    /** Trust star: likes on the person's photos that count as others confirming their work (or the spots above). Worker. */
    APP_TRUST_MIN_PHOTO_LIKES: z.coerce
      .number()
      .int()
      .min(0)
      .max(10000)
      .default(10),
    /** Hidden cap: spots one person can put on the map within APP_SPOT_MAP_COOLDOWN_HOURS (0 = off). Never shown. */
    APP_SPOT_MAP_CAP: z.coerce.number().int().min(0).max(1000).default(20),
    /** The same hidden cap for Pro, in place of APP_SPOT_MAP_CAP (0 = off). Never shown. Api. */
    APP_PRO_SPOT_MAP_CAP: z.coerce
      .number()
      .int()
      .min(0)
      .max(10000)
      .default(100),
    /** The rolling window of APP_SPOT_MAP_CAP, in hours. */
    APP_SPOT_MAP_COOLDOWN_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(168)
      .default(24),
    /** How far around a spot the similar-spot check looks. */
    APP_SPOT_NEARBY_CHECK_METERS: z.coerce
      .number()
      .int()
      .min(10)
      .max(500)
      .default(50),
    /** Most matches the similar-spot check answers with (the maker's own spots first). */
    APP_SPOT_NEARBY_CHECK_MAX: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(15),
    /** Longest spot description. Served as app-config spotDescriptionMaxChars. */
    APP_SPOT_DESCRIPTION_MAX_CHARS: z.coerce
      .number()
      .int()
      .min(50)
      .max(1000)
      .default(200),
    /**
     * The one minimum account age, in days (Shahin, 2026-12-13): younger accounts' reports don't count toward hiding,
     * their flames don't count (popularity, the hot bar), and they don't see "Is this spot real?" (their votes are
     * refused). Api and worker (the nightly popularity fix counts flames once their accounts are old enough).
     */
    APP_MIN_ACCOUNT_DAYS: z.coerce.number().int().min(0).max(90).default(7),
    /** Counted reports that hide a spot or photo and give its maker a strike. */
    APP_MAP_REPORTS_TO_HIDE: z.coerce.number().int().min(1).max(100).default(5),
    /** Counted severe reports (harassment, hate, sexual content, child safety) that hide it and suspend its maker. */
    APP_MAP_SEVERE_REPORTS_TO_HIDE: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(2),
    /** Strikes within APP_MAP_STRIKE_EXPIRY_DAYS that suspend an account. */
    APP_MAP_STRIKES_TO_SUSPEND: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(3),
    /** Days a strike counts. pindover.com's Terms and Privacy Policy say "12 months": change them with it. */
    APP_MAP_STRIKE_EXPIRY_DAYS: z.coerce
      .number()
      .int()
      .min(30)
      .max(3650)
      .default(365),
    /** Longest appeal message. Served as app-config appealMaxChars. */
    APP_APPEAL_MAX_CHARS: z.coerce
      .number()
      .int()
      .min(50)
      .max(1000)
      .default(300),
    /** Longest note on a report. Served as app-config reportNoteMaxChars. */
    APP_REPORT_NOTE_MAX_CHARS: z.coerce
      .number()
      .int()
      .min(50)
      .max(1000)
      .default(1000),
    /** Worker: a spot push goes out at most once per spot and kind in this many days; a repeat only updates its row. */
    APP_SPOT_PUSH_COOLDOWN_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(90)
      .default(14),
    /**
     * Photos one person adds at one location: a stop's trip album, a place or a spot
     * (Shahin 2026-12-19). Pro: APP_PRO_PHOTOS_PER_LOCATION. Api.
     */
    APP_PHOTOS_PER_LOCATION: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(5),
    APP_PRO_PHOTOS_PER_LOCATION: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(10),
    /** Photos one person has in all (trip and place photos, not the profile photo). Pro: APP_PRO_PHOTOS_PER_ACCOUNT. Api. */
    APP_PHOTOS_PER_ACCOUNT: z.coerce
      .number()
      .int()
      .min(1)
      .max(100000)
      .default(200),
    APP_PRO_PHOTOS_PER_ACCOUNT: z.coerce
      .number()
      .int()
      .min(1)
      .max(100000)
      .default(2000),
    /** Explore's Nearby filter: trips with a stop within this many km of the user. */
    APP_EXPLORE_NEARBY_RADIUS_KM: z.coerce.number().min(1).max(500).default(50),
    /** Explore under All: each page of 30 holds at least this many trips and this many spots while there are (Shahin 2026-12-03). */
    APP_EXPLORE_MIN_PER_KIND: z.coerce
      .number()
      .int()
      .min(0)
      .max(15)
      .default(10),
    // Routing: openrouteservice. Without a key, routes are straight lines
    // (degraded) and best route uses straight-line distance.
    ORS_API_KEY: optionalString,
    ORS_BASE_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      // api.openrouteservice.org was shut down on 2026-08-24.
      .default('https://api.heigit.org/openrouteservice'),
    /** Calls per UTC day before falling back (free plan: 2000 directions, 500 matrix). */
    ORS_DIRECTIONS_DAILY_QUOTA: z.coerce
      .number()
      .int()
      .positive()
      .default(2000),
    ORS_MATRIX_DAILY_QUOTA: z.coerce.number().int().positive().default(500),
    // Our own copy of openrouteservice ("ors" on Railway), one map per country:
    // it answers first, ORS_BASE_URL takes what it can't (docs/deploy/own-ors.md).
    /** Off, every route comes from ORS_BASE_URL. */
    OWN_ORS_ENABLED: booleanFlag,
    OWN_ORS_BASE_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .default('http://ors.railway.internal:8080'),
    /** How long to wait to hear whether it is awake. */
    OWN_ORS_READY_MS: z.coerce.number().int().min(100).max(3000).default(500),
    /** How long a route or best order may take there. */
    OWN_ORS_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(10_000)
      .default(4000),
    /**
     * Driving: the fastest anyone gets ahead, straight line over time. Ours is used only when no way outside its map
     * could beat it at this speed. Higher is stricter: more routes go to ORS_BASE_URL.
     */
    OWN_ORS_TOP_SPEED_KMH: z.coerce
      .number()
      .int()
      .min(80)
      .max(200)
      .default(110),
    // Public transport routes: our MOTIS service ("transit" on Railway). The
    // tram button shows only where TRANSIT_ENABLED and TRANSIT_REGIONS say.
    /** Switches public transport routes on; off, the apps show the tram button dimmed everywhere. */
    TRANSIT_ENABLED: booleanFlag,
    /**
     * Off, the server lists no OpenStreetMap places: no OSM pins on the map, in search, along the way, Around,
     * Nearby or Popular, only our users' spots (Shahin, 2026-11-21). Routes stay. Served as app-config
     * osmPinsEnabled, so the apps can drop the OSM credit.
     */
    OSM_PINS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((value) => value === 'true' || value === '1'),
    /**
     * Off, the apps' living logo (sign-in, the tabs' top bar) stays still: no reactions, no blinks (Shahin,
     * 2026-12-20, a way out if it ever costs too much). Served as app-config logoAnimationsEnabled; the apps keep the
     * last value they got and start with on before the first answer.
     */
    LOGO_ANIMATIONS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((value) => value === 'true' || value === '1'),
    /**
     * Off, the apps draw Google's map in their own style instead of the one on our Map IDs in Google Cloud. Google
     * bills every map opened with a Map ID past 10,000 a month, without one it's free (Shahin, 2027-01-01). Served as
     * app-config mapIdsEnabled; the apps read it at their start, an open map keeps its style.
     */
    GOOGLE_MAP_IDS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((value) => value === 'true' || value === '1'),
    /** The transit service, on Railway's private network. */
    TRANSIT_BASE_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .default('http://transit.railway.internal:8080'),
    /** How long one try may take; a failed one is tried once more. */
    TRANSIT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(30_000)
      .default(6000),
    /** How long one public transport answer is reused for the same trip and time. */
    TRANSIT_CACHE_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(3600)
      .default(600),
    /** Calls to the transit service per UTC day; past it, 503 ROUTING_UNAVAILABLE. Guards RAM and cost, not a paid plan. */
    TRANSIT_DAILY_QUOTA: z.coerce
      .number()
      .int()
      .min(100)
      .max(1_000_000)
      .default(20_000),
    /**
     * Comma-separated cities with public transport routes (recipes in
     * src/modules/routing/transit/transit-regions.ts). The same value goes on
     * transit-builder, which builds them (docs/deploy/transit.md).
     */
    TRANSIT_REGIONS: z
      .string()
      .default('vienna')
      .transform((value) =>
        value
          .split(',')
          .map((region) => region.trim())
          .filter(Boolean),
      )
      .pipe(
        z
          .array(
            z
              .string()
              .refine(
                (id) => Object.hasOwn(TRANSIT_REGIONS, id),
                `must be cities with a recipe: ${TRANSIT_REGION_IDS.join(', ')}`,
              ),
          )
          .min(1),
      ),
    // Push: the Firebase service account JSON (raw or base64). Pushes are
    // skipped while unset; in-app notifications still work.
    FIREBASE_SERVICE_ACCOUNT_JSON: optionalString,
    // Email: Resend. Emails are skipped (with a warning) while unset.
    RESEND_API_KEY: optionalString,
    /** Sender, e.g. "Pindover <no-reply@pindover.com>" on a domain verified in Resend. */
    EMAIL_FROM: optionalString,
    /** RevenueCat secret API key (v1): the webhook reads purchases with it, account deletion deletes the customer. */
    REVENUECAT_API_KEY: optionalString,
    /**
     * The Authorization header value set on the RevenueCat webhook. The webhook
     * refuses every call while unset.
     */
    REVENUECAT_WEBHOOK_AUTH: optionalString,
    /** Comma-separated Geofabrik extracts, e.g. europe/austria,europe/hungary. */
    OSM_IMPORT_REGIONS: z
      .string()
      .default('europe/austria,europe/hungary')
      .transform((value) =>
        value
          .split(',')
          .map((region) => region.trim())
          .filter(Boolean),
      )
      .pipe(
        z
          .array(
            z
              .string()
              .regex(
                /^[a-z0-9-]+(\/[a-z0-9-]+)*$/,
                'must be Geofabrik paths such as europe/austria',
              ),
          )
          .min(1),
      ),
    /** The worker schedules imports only when true (they download hundreds of MB). */
    OSM_IMPORT_ENABLED: booleanFlag,
    /** Cron (UTC) for the monthly refresh. */
    OSM_IMPORT_CRON: z.string().trim().min(9).default('0 3 2 * *'),
    GEOFABRIK_BASE_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .default('https://download.geofabrik.de'),
    /**
     * Where extracts come from when Geofabrik fails (refuses, times out, errors): a mirror with Geofabrik's paths.
     * Empty turns the fallback off (Shahin, 2026-12-01).
     */
    OSM_EXTRACT_FALLBACK_URL: z
      .string()
      .trim()
      .regex(/^(https?:\/\/\S+)?$/, 'must be an http(s) URL or empty')
      .default(OSM_EXTRACT_FALLBACK_DEFAULT),
    /**
     * Places sharing a Wikipedia topic (worker): the one closest to it gets the fame, or of those at most this much
     * farther away, the one with names in the most languages (Shahin, 2026-12-27).
     */
    APP_FAME_SAME_SPOT_METERS: z.coerce
      .number()
      .int()
      .min(0)
      .max(5_000)
      .default(200),
    /** QRank (Wikidata items ranked by Wikipedia page views, CC0), read by every OSM import. */
    QRANK_URL: z
      .string()
      .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
      .default('https://qrank.toolforge.org/download/qrank.csv.gz'),
    /**
     * The worker copies Wikimedia Commons images of places into storage (daily
     * sync, weekly recheck) only when true; it also needs storage configured.
     */
    PLACE_IMAGES_SYNC_ENABLED: booleanFlag,
    /**
     * Brand logos on square map pins (api). Off: every place keeps its round pin
     * and no logo is served. Trademarks: on in production only after legal review.
     */
    BRAND_LOGOS_ENABLED: booleanFlag,
    /**
     * The only brands whose logo shows (api), comma-separated names or Wikidata
     * ids, any case: "Zara,Q178516". Empty: no logos. Brands roll out one by one.
     */
    BRAND_LOGOS_SHOWN: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean),
      ),
    /** Scratch space for downloads (a few GB per region). Defaults to the OS temp dir. */
    OSM_IMPORT_TMP_DIR: optionalString,
    /** Enables POST /v1/auth/dev for local development and staging. Refused in production. */
    DEV_AUTH_ENABLED: booleanFlag,
    /** Staging: dev sign-in also needs this value in the X-Dev-Auth-Secret header. */
    DEV_AUTH_SECRET: optionalString,
    /**
     * Testing until the paywall exists: accounts made by dev sign-in have
     * every premium feature. Needs DEV_AUTH_ENABLED; refused in production.
     */
    DEV_ACCOUNTS_PRO: booleanFlag,
  })
  .superRefine((env, ctx) => {
    const apple = [
      env.APPLE_BUNDLE_ID,
      env.APPLE_TEAM_ID,
      env.APPLE_KEY_ID,
      env.APPLE_PRIVATE_KEY,
    ];
    if (apple.some(Boolean) && !apple.every(Boolean)) {
      ctx.addIssue({
        code: 'custom',
        path: ['APPLE_BUNDLE_ID'],
        message:
          'set all of APPLE_BUNDLE_ID, APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY, or none',
      });
    }
    const storage = [
      env.R2_ACCESS_KEY_ID,
      env.R2_SECRET_ACCESS_KEY,
      env.R2_BUCKET,
    ];
    if (storage.some(Boolean) && !storage.every(Boolean)) {
      ctx.addIssue({
        code: 'custom',
        path: ['R2_BUCKET'],
        message:
          'set all of R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET, or none',
      });
    }
    if (env.R2_BUCKET && !env.R2_ACCOUNT_ID && !env.R2_ENDPOINT) {
      ctx.addIssue({
        code: 'custom',
        path: ['R2_ACCOUNT_ID'],
        message:
          'set R2_ACCOUNT_ID (or R2_ENDPOINT) with the storage credentials',
      });
    }
    if (
      env.FIREBASE_SERVICE_ACCOUNT_JSON &&
      !parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_JSON)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_SERVICE_ACCOUNT_JSON'],
        message:
          'must be the service account JSON (project_id, client_email, private_key), raw or base64',
      });
    }
    if (env.RESEND_API_KEY && !env.EMAIL_FROM) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_FROM'],
        message: 'set EMAIL_FROM together with RESEND_API_KEY',
      });
    }
    // Dev sign-in: local freely; staging only behind a shared secret; never production.
    const staging = env.DEPLOY_ENV === 'staging';
    const production =
      env.DEPLOY_ENV === 'production' ||
      (env.NODE_ENV === 'production' && !staging);
    if (env.DEV_AUTH_ENABLED && production) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEV_AUTH_ENABLED'],
        message: 'must not be enabled in production',
      });
    }
    if (env.DEV_ACCOUNTS_PRO && !env.DEV_AUTH_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEV_ACCOUNTS_PRO'],
        message: 'needs DEV_AUTH_ENABLED (never in production)',
      });
    }
    if (
      env.DEV_AUTH_ENABLED &&
      staging &&
      (env.DEV_AUTH_SECRET?.length ?? 0) < 32
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEV_AUTH_SECRET'],
        message: 'set at least 32 characters to enable dev sign-in on staging',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment configuration:\n  ${issues.join('\n  ')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Used by ConfigModule. Empty values count as unset, so the blank `.env.example`
 * that Railway imports falls back to defaults. Reports variable names only,
 * never their values.
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(
    Object.fromEntries(
      Object.entries(raw).filter(
        ([, value]) => !(typeof value === 'string' && value.trim() === ''),
      ),
    ),
  );
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    );
  }
  return result.data;
}
