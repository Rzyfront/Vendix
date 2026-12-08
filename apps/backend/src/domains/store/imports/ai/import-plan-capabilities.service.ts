import { Injectable, Logger } from '@nestjs/common';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { IMPORT_AI_PLAN_FEATURE } from './import-ai.constants';
import {
  ImportPlanAiState,
  ImportPlanCapabilities,
  resolveImportPlanCapabilities,
} from './import-plan-capabilities';

/** Quota of the period used up: the plan includes AI, it just has to wait. */
const QUOTA_EXHAUSTED_REASON = 'SUBSCRIPTION_006';

/**
 * What a store may import according to its subscription (Q3 = B). Reads the
 * plan through `SubscriptionAccessService.canUseAIFeature` (base plan +
 * partner restriction + promo overlay, shadow/enforce entitlements, state of
 * the subscription). Read-only: it never consumes quota.
 */
@Injectable()
export class ImportPlanCapabilitiesService {
  private readonly logger = new Logger(ImportPlanCapabilitiesService.name);

  constructor(private readonly access: SubscriptionAccessService) {}

  /** Never throws: an unreadable subscription means «no AI» (fail closed). */
  async forStore(storeId: number): Promise<ImportPlanCapabilities> {
    return resolveImportPlanCapabilities(await this.aiState(storeId));
  }

  private async aiState(storeId: number): Promise<ImportPlanAiState> {
    try {
      const result = await this.access.canUseAIFeature(
        storeId,
        IMPORT_AI_PLAN_FEATURE,
      );
      if (result.allowed) {
        return { included: true, quotaExhausted: false, reason: null };
      }
      if (result.reason === QUOTA_EXHAUSTED_REASON) {
        return { included: true, quotaExhausted: true, reason: null };
      }
      return {
        included: false,
        quotaExhausted: false,
        reason: result.reason ?? 'SUBSCRIPTION_005',
      };
    } catch (err) {
      this.logger.warn(
        `IMPORT_PLAN_CAPABILITIES_UNAVAILABLE store=${storeId}: ${(err as Error)?.message}`,
      );
      return {
        included: false,
        quotaExhausted: false,
        reason: 'SUBSCRIPTION_INTERNAL_ERROR',
      };
    }
  }
}
