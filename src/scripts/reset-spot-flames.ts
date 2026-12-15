import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Logger } from 'nestjs-pino';
import { CoreModule } from '../common/core.module';
import { PrismaService } from '../common/prisma/prisma.service';
import { PopularityService } from '../modules/places/popularity.service';

@Module({ imports: [CoreModule, EventEmitterModule.forRoot()] })
class ResetScriptModule {}

/**
 * Once, before release (02-domain-rules.md, "Custom spots on the map"):
 * the flames on custom spots given under the old rules go, with their
 * flame notices, so every spot starts from zero under the new ones. OSM
 * places keep theirs. Spots stay where they are (the migration made them
 * private). Prints counts only.
 *
 *   npm run spots:reset-flames -- --yes
 */
async function main(): Promise<void> {
  if (!process.argv.slice(2).includes('--yes')) {
    throw new Error(
      'usage: spots:reset-flames -- --yes (deletes every flame on custom spots)',
    );
  }
  const app = await NestFactory.createApplicationContext(ResetScriptModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  try {
    const prisma = app.get(PrismaService);
    const popularity = app.get(PopularityService);
    const spots = await prisma.place.findMany({
      where: { source: 'user', osmType: null },
      select: { id: true },
    });
    const ids = spots.map((spot) => spot.id);
    const [flames, notices] = await prisma.$transaction(async (tx) => {
      const deleted = await tx.like.deleteMany({
        where: { targetType: 'place', targetId: { in: ids } },
      });
      const notified = await tx.notification.deleteMany({
        where: { type: 'place_hot', placeId: { in: ids } },
      });
      await popularity.recompute(tx, ids);
      return [deleted.count, notified.count];
    });
    app
      .get(Logger)
      .log(
        `Reset ${flames} flames on ${ids.length} custom spots, ${notices} flame notices removed`,
      );
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
