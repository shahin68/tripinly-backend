import { createReadStream, createWriteStream } from 'node:fs';
import { chown, mkdir, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { z } from 'zod';
import { describeError } from '../../../common/logging/describe-error';
import { jobEnvShape, JobStore, readJobEnv } from '../route-server-job';
import type { LatLng } from '../geo';
import type { Ring } from './own-ors-border';

/**
 * Our own openrouteservice has one map per country. A map travels from the
 * "ors-builder" service to the "ors" service through storage (R2). Both run
 * from docker/ors.Dockerfile, without a database.
 */
export const MANIFEST_KEY = 'ors/current.json';
export const mapPrefix = (name: string) => `ors/maps/${name}/`;
export const HEIGHT_PREFIX = 'ors/heights/';
export const heightKey = (tile: string) => `${HEIGHT_PREFIX}${tile}.hgt.zip`;
/**
 * openrouteservice (docker/ors.Dockerfile), our settings for building
 * (own-ors-server.ts) and the order of the streets (docker/ors/sort.py).
 * Change it with any of them: the builder then makes every map again, and the
 * ors service leaves maps of another version alone.
 */
export const MAP_VERSION = 'ors-10.2.0/2';

export interface CountryMap {
  /** As on the mirror, e.g. europe/austria. */
  country: string;
  /** The map to serve, e.g. ors/maps/europe-austria/2027-01-02T01-05-00Z.tar.gz. */
  map: string;
  sizeBytes: number;
  builtAt: string;
  stripKm: number;
  version: string;
  /** Where the map ends: the country's border widened by the strip. */
  border: Ring[];
  /** Some towns all over it, for the first routes after a start. */
  towns: LatLng[];
}

/** A country whose last build failed. */
export interface FailedCountry {
  country: string;
  at: string;
  why: string;
  /** What it was built with: after a change it is worth trying again at once. */
  settings: string;
}

export interface OwnOrsManifest {
  countries: CountryMap[];
  failed?: FailedCountry[];
}

/**
 * europe/austria → europe-austria: its folder in storage and the start of its
 * profiles' names. The whole path, because there are two Georgias.
 */
export const countryName = (country: string) => country.replace(/\//g, '-');

const whole = (min: number, max: number, value: number) =>
  z.coerce.number().int().min(min).max(max).default(value);

/** The variables the two services read. */
export const ownOrsJobEnvSchema = z.object({
  ...jobEnvShape,
  /** ors: where its Railway volume is mounted; the maps must survive a sleep. */
  OWN_ORS_WORK_DIR: z.string().startsWith('/').default('/data'),
  /** ors: openrouteservice's own memory. The maps come on top, as file cache. */
  OWN_ORS_HEAP_MB: whole(300, 32_000, 1000),
  /** Set by Railway: a new deployment tries maps again that didn't run. */
  RAILWAY_DEPLOYMENT_ID: z.string().default('local'),
  /** The builder: one map each, in this order. */
  OWN_ORS_COUNTRIES: z
    .string()
    .default('europe/austria')
    .transform((value) =>
      value
        .split(',')
        .map((country) => country.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().regex(/^[a-z-]+(\/[a-z_-]+)+$/)).min(1)),
  /** How far a map goes past the country's border. */
  OWN_ORS_STRIP_KM: whole(0, 300, 50),
  /** The builder makes a new map once the last one is this old. */
  OWN_ORS_MAP_MAX_AGE_DAYS: whole(1, 365, 90),
  /** The builder tries a country that failed again after this long. */
  OWN_ORS_RETRY_DAYS: whole(0, 90, 3),
  /** Per country; past it the build stops and the old map stays. */
  OWN_ORS_BUILD_MAX_MINUTES: whole(10, 600, 180),
  OWN_ORS_BUILD_HEAP_MB: whole(1000, 64_000, 3000),
  /** A mirror with /polygons/<country>.poly and /extracts/<continent>-latest.osm.pbf. */
  OWN_ORS_SOURCE_URL: z
    .url()
    .default('https://download.openstreetmap.fr')
    .transform((value) => value.replace(/\/+$/, '')),
});
export type OwnOrsJobEnv = z.infer<typeof ownOrsJobEnvSchema>;

export const readOwnOrsJobEnv = (): OwnOrsJobEnv =>
  readJobEnv(ownOrsJobEnvSchema);

/** The "node" user of our image. */
const NODE_USER = 1000;

/** Makes [folder] and goes on without root rights, which only a Railway volume's first use needs. */
export async function becomeNode(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  if (process.getuid?.() !== 0) return;
  await chown(folder, NODE_USER, NODE_USER);
  process.setgroups!([]);
  process.setgid!(NODE_USER);
  process.setuid!(NODE_USER);
}

/** Storage takes at most 5 GB at once, and a broken connection shouldn't cost everything. */
const PART_BYTES = 128 * 1024 * 1024;
const PART_WAITS_MS = [2_000, 10_000, 60_000];

export class MapStore extends JobStore {
  constructor(
    env: OwnOrsJobEnv,
    private readonly partBytes = PART_BYTES,
    private readonly waits: readonly number[] = PART_WAITS_MS,
  ) {
    super(env);
  }

  async manifest(): Promise<OwnOrsManifest> {
    return (await this.json<OwnOrsManifest>(MANIFEST_KEY)) ?? { countries: [] };
  }

  saveManifest(manifest: OwnOrsManifest): Promise<void> {
    return this.retry(() => this.saveJson(MANIFEST_KEY, manifest));
  }

  async upload(key: string, file: string): Promise<void> {
    const { size } = await stat(file);
    const target = { Bucket: this.bucket, Key: key };
    const { UploadId } = await this.client.send(
      new CreateMultipartUploadCommand(target),
    );
    try {
      const parts: { PartNumber: number; ETag?: string }[] = [];
      for (let start = 0; start < size; start += this.partBytes) {
        const end = Math.min(start + this.partBytes, size) - 1;
        const PartNumber = parts.length + 1;
        const { ETag } = await this.retry(() =>
          this.client.send(
            new UploadPartCommand({
              ...target,
              UploadId,
              PartNumber,
              Body: createReadStream(file, { start, end }),
              ContentLength: end - start + 1,
            }),
          ),
        );
        parts.push({ PartNumber, ETag });
      }
      await this.client.send(
        new CompleteMultipartUploadCommand({
          ...target,
          UploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
    } catch (error) {
      // Unfinished parts would be stored, and paid for.
      await this.client
        .send(new AbortMultipartUploadCommand({ ...target, UploadId }))
        .catch(() => undefined);
      throw error;
    }
  }

  /** Goes on after what [file] already holds, so a restart doesn't begin again. */
  async download(key: string, sizeBytes: number, file: string): Promise<void> {
    const saved = async () => (await stat(file).catch(() => null))?.size ?? 0;
    while ((await saved()) < sizeBytes) {
      await this.retry(async () => {
        const from = await saved();
        const end = Math.min(from + this.partBytes, sizeBytes) - 1;
        const { Body } = await this.client.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Range: `bytes=${from}-${end}`,
          }),
        );
        if (!Body) throw new Error(`Empty object ${key}`);
        await pipeline(
          Body as NodeJS.ReadableStream,
          createWriteStream(file, { flags: 'a' }),
        );
      });
    }
    if ((await saved()) !== sizeBytes) {
      throw new Error(`${key} is not as big as it should be`);
    }
  }

  private async retry<T>(part: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await part();
      } catch (error) {
        const wait = this.waits[attempt];
        if (wait === undefined) throw error;
        process.stdout.write(
          `[ors] ${describeError(error)}; trying again in ${wait / 1000} s\n`,
        );
        await sleep(wait);
      }
    }
  }
}
