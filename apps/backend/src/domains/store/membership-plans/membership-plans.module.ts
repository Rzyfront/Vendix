import { Module, OnModuleInit } from '@nestjs/common';
import { MembershipPlansController } from './membership-plans.controller';
import { MembershipPlansService } from './membership-plans.service';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ShippingModule } from '../shipping/shipping.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createMembershipPlanListTools } from '../../../ai-engine/tools/domains/store-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

/**
 * Store-scoped Membership Plans module (generalized membership core).
 *
 * The service is exported so sibling membership modules (memberships/access)
 * can reuse plan lookups without duplicating the provider.
 */
@Module({
  // ShippingModule: `ShippingTaxService`, el impuesto por configuración.
  imports: [ResponseModule, PrismaModule, ShippingModule],
  controllers: [MembershipPlansController],
  providers: [MembershipPlansService],
  exports: [MembershipPlansService],
})
export class MembershipPlansModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly membershipPlansService: MembershipPlansService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createMembershipPlanListTools({
        membershipPlansService: this.membershipPlansService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
