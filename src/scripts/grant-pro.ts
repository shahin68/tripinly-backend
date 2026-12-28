import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Logger } from 'nestjs-pino';
import { CoreModule } from '../common/core.module';
import { PrismaService } from '../common/prisma/prisma.service';
import { BillingModule } from '../modules/billing/billing.module';
import { EntitlementService } from '../modules/billing/entitlement.service';
import { PREMIUM_FEATURES } from '../modules/billing/entitlements';

// The billing services emit pro.changed; here nobody listens.
@Module({ imports: [CoreModule, EventEmitterModule.forRoot(), BillingModule] })
class GrantScriptModule {}

/**
 * Gives someone Pindover Pro without a purchase, for testing and support:
 *
 *   npm run pro:grant -- <username> [days]
 *
 * Without days it never ends; 0 days ends it now. A purchase in the store isn't touched.
 */
async function main(): Promise<void> {
  const [name, days] = process.argv.slice(2);
  const username = name?.replace(/^@/, '').toLowerCase();
  if (!username || (days !== undefined && !/^\d{1,4}$/.test(days))) {
    throw new Error('usage: npm run pro:grant -- <username> [days]');
  }
  const app = await NestFactory.createApplicationContext(GrantScriptModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  try {
    const user = await app.get(PrismaService).user.findUnique({
      where: { username },
      select: { id: true },
    });
    if (!user) throw new Error(`no user @${username}`);
    const expiresAt =
      days === undefined
        ? null
        : new Date(Date.now() + Number(days) * 86_400_000);
    for (const feature of PREMIUM_FEATURES) {
      await app
        .get(EntitlementService)
        .grantManual(user.id, feature, expiresAt);
    }
    app
      .get(Logger)
      .log(
        days !== undefined && Number(days) === 0
          ? `Ended the granted Pro of @${username}`
          : `@${username} has Pro ${expiresAt ? `until ${expiresAt.toISOString()}` : 'forever'}`,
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
