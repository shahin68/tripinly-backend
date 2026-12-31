import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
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
import type { WarmUpSettings } from '../warm-up';

/**
 * The street map Valhalla reads (one tar file, about 37 GB for Europe) travels
 * from the "valhalla-builder" service to the "valhalla" service through
 * storage (R2). Both run from docker/valhalla.Dockerfile, without a database.
 */
export const MAP_MANIFEST_KEY = 'valhalla/current.json';
export const MAP_PREFIX = 'valhalla/maps/';
/** Valhalla listens here inside its service; Node answers on $PORT in front of it. */
export const VALHALLA_LOCAL_PORT = 8002;

export interface MapManifest {
  /** The map to serve, e.g. valhalla/maps/2026-12-31T13-05-00Z.tar. */
  map: string;
  sizeBytes: number;
  builtAt: string;
  regions: string[];
}

const flag = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((value) => value === 'true' || value === '1');
const whole = (min: number, max: number, value: number) =>
  z.coerce.number().int().min(min).max(max).default(value);

/** The variables the two services read. */
export const valhallaJobEnvSchema = z.object({
  ...jobEnvShape,
  /** On the Railway volume: the map must survive a sleep. */
  VALHALLA_WORK_DIR: z.string().startsWith('/').default('/data'),
  /** Geofabrik regions, one map of all of them: routes cross their borders. */
  VALHALLA_REGIONS: z
    .string()
    .default('europe,africa/canary-islands')
    .transform((value) =>
      value
        .split(',')
        .map((region) => region.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().regex(/^[a-z][a-z0-9/-]*$/)).min(1)),
  /** The builder makes a new map once this one is this old. */
  VALHALLA_MAP_MAX_AGE_DAYS: whole(1, 365, 90),
  /** Builder: more is faster and needs more memory. */
  VALHALLA_BUILD_THREADS: whole(1, 32, 4),
  /** Routes calculated at the same time. */
  VALHALLA_THREADS: whole(1, 16, 2),
  /** The same five as TRANSIT_WARM_*, see WarmUpSettings. */
  VALHALLA_WARM_ENABLED: flag,
  VALHALLA_WARM_CHECK_MINUTES: whole(1, 60, 5),
  VALHALLA_WARM_KEEP_PERCENT: whole(10, 95, 80),
  VALHALLA_WARM_SLOW_MS: whole(500, 10_000, 2000),
  VALHALLA_WARM_START_SECONDS: whole(0, 180, 60),
});
export type ValhallaJobEnv = z.infer<typeof valhallaJobEnvSchema>;

export const readValhallaJobEnv = (): ValhallaJobEnv =>
  readJobEnv(valhallaJobEnvSchema);

export const valhallaWarmUpSettings = (
  env: ValhallaJobEnv,
): WarmUpSettings => ({
  enabled: env.VALHALLA_WARM_ENABLED,
  checkMinutes: env.VALHALLA_WARM_CHECK_MINUTES,
  keepPercent: env.VALHALLA_WARM_KEEP_PERCENT,
  slowMs: env.VALHALLA_WARM_SLOW_MS,
  startSeconds: env.VALHALLA_WARM_START_SECONDS,
});

/** Storage takes at most 5 GB at once, and one broken connection shouldn't cost 37 GB. */
const PART_BYTES = 256 * 1024 * 1024;
const PART_WAITS_MS = [2_000, 10_000, 60_000];

export class MapStore extends JobStore {
  constructor(
    env: ValhallaJobEnv,
    private readonly partBytes = PART_BYTES,
    private readonly waits: readonly number[] = PART_WAITS_MS,
  ) {
    super(env);
  }

  manifest(): Promise<MapManifest | null> {
    return this.json<MapManifest>(MAP_MANIFEST_KEY);
  }

  saveManifest(manifest: MapManifest): Promise<void> {
    return this.saveJson(MAP_MANIFEST_KEY, manifest);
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
  async download({ map, sizeBytes }: MapManifest, file: string) {
    const saved = async () => (await stat(file).catch(() => null))?.size ?? 0;
    for (let start = await saved(); start < sizeBytes; start = await saved()) {
      await this.retry(async () => {
        const from = await saved();
        const end = Math.min(from + this.partBytes, sizeBytes) - 1;
        const { Body } = await this.client.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: map,
            Range: `bytes=${from}-${end}`,
          }),
        );
        if (!Body) throw new Error(`Empty object ${map}`);
        await pipeline(
          Body as NodeJS.ReadableStream,
          createWriteStream(file, { flags: 'a' }),
        );
      });
    }
    if ((await saved()) !== sizeBytes) {
      throw new Error(`${map} is not as big as it should be`);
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
          `[valhalla] ${describeError(error)}; trying again in ${wait / 1000} s\n`,
        );
        await sleep(wait);
      }
    }
  }
}
