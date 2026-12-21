import { Module } from '@nestjs/common';
import { EntitlementsModule } from './entitlements.module';
import { ProController } from './pro.controller';
import { ProScreenService } from './pro-screen.service';
import { RevenueCatClient } from './revenuecat.client';
import { RevenueCatWebhookController } from './revenuecat-webhook.controller';
import { RevenueCatWebhookService } from './revenuecat-webhook.service';

/** Entitlements, kept in step with RevenueCat purchases by its webhook, and the limits they lift. */
@Module({
  imports: [EntitlementsModule],
  controllers: [RevenueCatWebhookController, ProController],
  providers: [RevenueCatClient, RevenueCatWebhookService, ProScreenService],
})
export class BillingModule {}
