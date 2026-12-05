import { Injectable, Logger } from '@nestjs/common';

import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { SubscriptionAccessService } from '../../store/subscriptions/services/subscription-access.service';
import { SubscriptionGateConfig } from '../../store/subscriptions/config/subscription-gate.config';

/**
 * F7 (verifier B2): `StoreOperationsGuard` only covers writes under
 * `/api/store/`. When the organization panel writes ON a store (emits an
 * invoice, transmits a payroll), the store's subscription must stop it the
 * same way it stops the store panel: same service, same module key, same
 * enforce switch, same error codes. The plan gate stays fail-open because this
 * gate owns «no plan / unpaid».
 */
@Injectable()
export class OrgStoreOperationsGate {
  private readonly logger = new Logger(OrgStoreOperationsGate.name);

  constructor(
    private readonly access: SubscriptionAccessService,
    private readonly gateConfig: SubscriptionGateConfig,
  ) {}

  async assertStoreOperable(storeId: number): Promise<void> {
    const result = await this.access.canUseModule(storeId, 'store-operations');
    if (result.mode !== 'block') return;

    const enforce = this.gateConfig.isEnforce();
    this.logger.warn(
      JSON.stringify({
        event: 'ORG_STORE_GATE_OBSERVATION',
        storeId,
        reason: result.reason,
        state: result.subscription_state,
        enforce,
      }),
    );
    if (!enforce) return;

    const key = (result.reason as keyof typeof ErrorCodes) ?? 'SUBSCRIPTION_004';
    const entry = ErrorCodes[key] ?? ErrorCodes.SUBSCRIPTION_004;
    throw new VendixHttpException(entry, undefined, {
      subscription_state: result.subscription_state,
      plan_id: result.plan_id ?? null,
      has_record: result.has_record,
    });
  }
}
