import { spawn } from 'node:child_process';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { z } from 'zod';
import { OSM_EXTRACT_FALLBACK_DEFAULT } from '../../common/osm/osm-extracts';

/**
 * What our route servers and their builders share (transit with MOTIS,
 * valhalla): they run without a database, read their own variables and pass
 * the built data on through storage (R2).
 */
export const optional = z
  .string()
  .trim()
  .transform((value) => (value === '' ? undefined : value))
  .optional();

/** The variables each of them reads. */
export const jobEnvShape = {
  R2_ACCOUNT_ID: optional,
  R2_ENDPOINT: optional,
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  GEOFABRIK_BASE_URL: z.string().default('https://download.geofabrik.de'),
  /** Where the streets come from when Geofabrik fails; empty turns it off. */
  OSM_EXTRACT_FALLBACK_URL: z
    .string()
    .trim()
    .default(OSM_EXTRACT_FALLBACK_DEFAULT),
};

export interface StorageEnv {
  R2_ACCOUNT_ID?: string;
  R2_ENDPOINT?: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET: string;
}

export function readJobEnv<T extends StorageEnv>(schema: z.ZodType<T>): T {
  const result = schema.safeParse(
    Object.fromEntries(
      Object.entries(process.env).filter(
        // Empty means "not set", but for the mirror it means "off".
        ([key, value]) => value?.trim() || key === 'OSM_EXTRACT_FALLBACK_URL',
      ),
    ),
  );
  if (!result.success) {
    // Names only, never values.
    throw new Error(
      `Invalid environment: ${result.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
    );
  }
  if (!result.data.R2_ENDPOINT && !result.data.R2_ACCOUNT_ID) {
    throw new Error('Invalid environment: set R2_ACCOUNT_ID or R2_ENDPOINT');
  }
  return result.data;
}

export class JobStore {
  protected readonly client: S3Client;
  protected readonly bucket: string;

  constructor(env: StorageEnv) {
    this.bucket = env.R2_BUCKET;
    this.client = new S3Client({
      region: 'auto',
      endpoint:
        env.R2_ENDPOINT ??
        `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      },
    });
  }

  protected async json<T>(key: string): Promise<T | null> {
    try {
      const object = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return JSON.parse(
        (await object.Body?.transformToString()) ?? 'null',
      ) as T | null;
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      throw error;
    }
  }

  protected async saveJson(key: string, value: unknown): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: JSON.stringify(value, null, 2),
        ContentType: 'application/json',
      }),
    );
  }

  /** Deletes everything under a prefix but the keys kept. */
  async prune(prefix: string, keep: string[]): Promise<void> {
    const listed = await this.client.send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix }),
    );
    for (const object of listed.Contents ?? []) {
      if (object.Key && !keep.includes(object.Key)) {
        await this.client.send(
          new DeleteObjectCommand({ Bucket: this.bucket, Key: object.Key }),
        );
      }
    }
  }
}

/** Runs a command, its output passed through; rejects on a non-zero exit. */
export function run(
  command: string,
  args: string[],
  cwd?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args[0] ?? ''} exited with ${code}`)),
    );
  });
}
