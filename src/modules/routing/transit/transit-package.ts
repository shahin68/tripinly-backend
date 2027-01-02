import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { OSM_EXTRACT_FALLBACK_DEFAULT } from '../../../common/osm/osm-extracts';
import {
  jobEnvShape,
  JobStore,
  optional,
  readJobEnv,
} from '../route-server-job';
import type { FeedCopies } from './transit-feeds';
import { TRANSIT_REGIONS } from './transit-regions';

/**
 * The built MOTIS data travels from the transit builder to the transit
 * service through storage (R2), so the live service never builds and needs
 * no volume. Both run from docker/transit.Dockerfile, without a database.
 */
export const MANIFEST_KEY = 'transit/current.json';
/** What our copies of the timetable files are (transit-feeds.ts). */
export const COPIES_KEY = 'transit/feeds.json';
export const PACKAGE_PREFIX = 'transit/packages/';
/** MOTIS listens here inside the transit service; Node answers on $PORT in front of it. */
export const MOTIS_LOCAL_PORT = 8081;

export interface TransitManifest {
  /** The package to serve, e.g. transit/packages/2026-11-15T13-05-00Z.tar.gz. */
  package: string;
  builtAt: string;
  regions: string[];
  /** Per feed (region:feed): what the package was built from. */
  feeds: Record<string, { sha256: string }>;
  /** When the streets were last downloaded; refreshed every 30 days. */
  osmAt: string;
}

/** The variables the transit service and builder read (no database). */
export const transitJobEnvSchema = z.object({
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
        .array(z.string().refine((id) => Object.hasOwn(TRANSIT_REGIONS, id)))
        .min(1),
    ),
  ...jobEnvShape,
  GEOFABRIK_BASE_URL: z.string().default('https://download.geofabrik.de'),
  /** Where the streets come from when Geofabrik fails; empty turns it off. */
  OSM_EXTRACT_FALLBACK_URL: z
    .string()
    .trim()
    .default(OSM_EXTRACT_FALLBACK_DEFAULT),
  /** Scratch space; the builder needs about 2 GB, the service about 300 MB per city. */
  TRANSIT_WORK_DIR: z.string().default('/tmp/transit'),
  /** The transit service keeps its data in memory by itself (transit-warmup.ts). */
  TRANSIT_WARM_ENABLED: z
    .enum(['true', 'false', '1', '0'])
    .default('false')
    .transform((value) => value === 'true' || value === '1'),
  /** How often it looks whether the data is still in memory, and the shortest time between two warm-ups. */
  TRANSIT_WARM_CHECK_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  /** It warms up again when less than this is left of what was in memory after the last warm-up. */
  TRANSIT_WARM_KEEP_PERCENT: z.coerce
    .number()
    .int()
    .min(10)
    .max(95)
    .default(80),
  /** A route slower than this that read from the disk starts a warm-up too. */
  TRANSIT_WARM_SLOW_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(10_000)
    .default(2000),
  /** How long a restart may wait for its first warm-up before it takes routes. */
  TRANSIT_WARM_START_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(180)
    .default(60),
  /** A Railway project token for this environment: the builder redeploys the transit service with it. */
  RAILWAY_API_TOKEN: optional,
  /** Set by Railway on every service. */
  RAILWAY_ENVIRONMENT_ID: optional,
  /** Reference ${{transit.RAILWAY_SERVICE_ID}} on the builder. */
  TRANSIT_SERVICE_ID: optional,
  /** The builder's login at data.mobilitaetsverbuende.at (Austria's timetables); only needed for regions using it. */
  MVO_USERNAME: optional,
  MVO_PASSWORD: optional,
  /** The builder keeps our copies while a timetable's source is down; after this many days its run fails, to be looked at. */
  TRANSIT_STALE_DAYS: z.coerce.number().int().min(1).max(60).default(7),
});
export type TransitJobEnv = z.infer<typeof transitJobEnvSchema>;

export const readTransitJobEnv = (): TransitJobEnv =>
  readJobEnv(transitJobEnvSchema);

export class PackageStore extends JobStore {
  constructor(env: TransitJobEnv) {
    super(env);
  }

  manifest(): Promise<TransitManifest | null> {
    return this.json<TransitManifest>(MANIFEST_KEY);
  }

  saveManifest(manifest: TransitManifest): Promise<void> {
    return this.saveJson(MANIFEST_KEY, manifest);
  }

  async copies(): Promise<FeedCopies> {
    return (await this.json<FeedCopies>(COPIES_KEY)) ?? {};
  }

  saveCopies(copies: FeedCopies): Promise<void> {
    return this.saveJson(COPIES_KEY, copies);
  }

  async upload(
    key: string,
    file: string,
    contentType = 'application/gzip',
  ): Promise<void> {
    const { size } = await stat(file);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(file),
        ContentLength: size,
        ContentType: contentType,
      }),
    );
  }

  async download(key: string, file: string): Promise<void> {
    const object = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!object.Body) throw new Error(`Empty object ${key}`);
    await pipeline(
      object.Body as NodeJS.ReadableStream,
      createWriteStream(file),
    );
  }
}
