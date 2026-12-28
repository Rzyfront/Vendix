import { Injectable, Logger } from '@nestjs/common';
import { SubscriptionGateConfig } from '../../domains/store/subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../domains/store/subscriptions/services/subscription-access.service';
import { isPlanRefusal } from '../providers/provider-failure';

/**
 * QUI-1478: does the store's plan include the smart search? Same decision as
 * the engine's plan gate, asked BEFORE calling, so a store without the feature
 * is skipped instead of being logged as a failure over and over.
 */
@Injectable()
export class SearchIndexEligibilityService {
  private readonly logger = new Logger(SearchIndexEligibilityService.name);

  constructor(
    private readonly access: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
  ) {}

  /** Code of the plan limit (`SUBSCRIPTION_005`), or `null` when it may run. */
  async refusalOf(storeId: number): Promise<string | null> {
    if (!this.gate.isEnforce()) return null;
    try {
      const result = await this.access.canUseAIFeature(
        storeId,
        'rag_embeddings',
      );
      return result.mode === 'block' && isPlanRefusal(result.reason)
        ? result.reason!
        : null;
    } catch (error) {
      // Not knowing is not «not included»: the engine's own gate decides.
      this.logger.warn(
        `Plan of store ${storeId} not checked: ${(error as Error)?.message}`,
      );
      return null;
    }
  }
}
