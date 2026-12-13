import { Global, Module } from '@nestjs/common';
import { EntitlementService } from './entitlement.service';
import { LimitsService } from './limits.service';

/**
 * Who has Pro and the limits it lifts, for the api and the worker alike (the
 * worker deletes trips and photos with the api's services, which read them).
 */
@Global()
@Module({
  providers: [EntitlementService, LimitsService],
  exports: [EntitlementService, LimitsService],
})
export class EntitlementsModule {}
