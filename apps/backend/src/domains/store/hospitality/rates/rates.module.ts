import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { LodgingCancellationPoliciesController } from './cancellation-policies.controller';
import { LodgingCancellationPoliciesService } from './cancellation-policies.service';
import { LodgingRatePlansController } from './rate-plans.controller';
import { LodgingRatePlansService } from './rate-plans.service';
import { LodgingRestrictionsController } from './restrictions.controller';
import { LodgingRestrictionsService } from './restrictions.service';
import { LodgingSeasonsController } from './seasons.controller';
import { LodgingSeasonsService } from './seasons.service';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createLodgingRateTools } from '../../../../ai-engine/tools/domains/lodging-lists.tools';
import { StoreLookupsService } from '../../../../ai-engine/store-lookups.service';

@Module({
  imports: [ResponseModule, PrismaModule],
  controllers: [
    LodgingRatePlansController,
    LodgingSeasonsController,
    LodgingRestrictionsController,
    LodgingCancellationPoliciesController,
  ],
  providers: [
    LodgingRatePlansService,
    LodgingSeasonsService,
    LodgingRestrictionsService,
    LodgingCancellationPoliciesService,
  ],
  exports: [LodgingRatePlansService],
})
export class LodgingRatesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly ratePlansService: LodgingRatePlansService,
    private readonly seasonsService: LodgingSeasonsService,
    private readonly policiesService: LodgingCancellationPoliciesService,
    private readonly storeLookups: StoreLookupsService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createLodgingRateTools({
        ratePlansService: this.ratePlansService,
        seasonsService: this.seasonsService,
        policiesService: this.policiesService,
        lookups: this.storeLookups,
      }),
    );
  }
}
