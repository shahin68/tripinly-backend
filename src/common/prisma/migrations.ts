import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaService } from './prisma.service';

/** The migrations this build ships with (copied into the image next to dist). */
export const BUILD_MIGRATIONS_DIR = join(process.cwd(), 'prisma', 'migrations');

/**
 * The migrations of this build the database hasn't finished yet. On a deploy the worker starts at the same time as
 * the api, whose release step runs the migrations, so for a moment the worker can be ahead of the database.
 */
export async function pendingMigrations(
  prisma: PrismaService,
  dir = BUILD_MIGRATIONS_DIR,
): Promise<string[]> {
  let expected: string[];
  try {
    expected = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  const applied = new Set(rows.map((row) => row.migration_name));
  return expected.filter((name) => !applied.has(name));
}

/** How often a backfill looks whether the deploy's database update is done, and for how long at most. */
export const MIGRATIONS_POLL_MS = 10_000;
export const MIGRATIONS_MAX_WAIT_MS = 15 * 60_000;

/**
 * The worker starts with the api on a deploy, while the api's release step is still updating the database (Shahin,
 * 2026-12-07: a first run failed on a column that wasn't there yet). A backfill waits for that update instead of
 * failing. `onWait` gets the names of the pending migrations each time it looks.
 */
export async function waitForMigrations(
  prisma: PrismaService,
  onWait: (pending: string) => void,
  pollMs = MIGRATIONS_POLL_MS,
  maxWaitMs = MIGRATIONS_MAX_WAIT_MS,
): Promise<void> {
  const until = Date.now() + maxWaitMs;
  for (;;) {
    const pending = (await pendingMigrations(prisma)).join(', ');
    if (!pending) return;
    if (Date.now() >= until) {
      throw new Error(
        `the database update didn't finish in ${maxWaitMs / 60_000} minutes: ${pending}`,
      );
    }
    onWait(pending);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
