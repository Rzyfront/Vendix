import { Module } from '@nestjs/common';
import { ImportClassifierQuotaService } from './import-classifier-quota.service';
import { ImportPlanCapabilitiesService } from './import-plan-capabilities.service';

/**
 * AI pieces of the importer: classifier caps (Q1) and the plan capability map
 * (Q3). Its dependencies come from global modules (Redis, Prisma,
 * Subscriptions, PlatformAlerts); the importer module imports this one.
 */
@Module({
  providers: [ImportClassifierQuotaService, ImportPlanCapabilitiesService],
  exports: [ImportClassifierQuotaService, ImportPlanCapabilitiesService],
})
export class ImportAiModule {}
