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

/**
 * What our route servers and their builders share (transit with MOTIS,
 * streets with our own openrouteservice): they run without a database, read their own variables and pass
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
      Object.entries(process.env).filter(([, value]) => value?.trim()),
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

  /** What is stored under a prefix, with its size in bytes. */
  async keys(prefix: string): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    let ContinuationToken: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken,
        }),
      );
      for (const { Key, Size } of page.Contents ?? []) {
        if (Key) found.set(Key, Size ?? 0);
      }
      ContinuationToken = page.NextContinuationToken;
    } while (ContinuationToken);
    return found;
  }

  /** Deletes everything under a prefix but the keys kept. */
  async prune(prefix: string, keep: string[]): Promise<void> {
    for (const Key of (await this.keys(prefix)).keys()) {
      if (!keep.includes(Key)) {
        await this.client.send(
          new DeleteObjectCommand({ Bucket: this.bucket, Key }),
        );
      }
    }
  }
}

/** Runs a command, its output passed through; rejects on a non-zero exit or when [signal] ends it. */
export function run(
  command: string,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args[0] ?? ''} exited with ${code}`)),
    );
  });
}
