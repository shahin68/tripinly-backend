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
