import { Injectable, Logger } from '@nestjs/common';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import {
  ImportPlanAiState,
  ImportPlanCapabilities,
  resolveImportPlanCapabilities,
} from './import-plan-capabilities';

/**
 * What a store may import (D3: everything, on every plan) plus the only AI
 * datum of its plan the importer shows: whether the monthly AI window has a
 * cap above 0 (`ai_plan_enabled`, plan §8.3). Read-only: it never consumes.
 * The live balance (`available_state`) belongs to the estimator (u4-04).
 */
@Injectable()
export class ImportPlanCapabilitiesService {
  private readonly logger = new Logger(ImportPlanCapabilitiesService.name);

  constructor(private readonly pool: AiPoolService) {}

  /** Never throws: an unreadable pool means `ai_plan_enabled: true` (fail-open). */
  async forStore(storeId: number): Promise<ImportPlanCapabilities> {
    return resolveImportPlanCapabilities(await this.aiState(storeId));
  }

  private async aiState(storeId: number): Promise<ImportPlanAiState> {
    try {
      const status = await this.pool.getStatus(storeId);
      const month = status?.windows.find((w) => w.key === 'month');
      if (!month) return { planEnabled: true };
      return { planEnabled: month.tokens_cap > 0 };
    } catch (err) {
      this.logger.warn(
        `IMPORT_PLAN_CAPABILITIES_POOL_UNREADABLE store=${storeId}: ${(err as Error)?.message}`,
      );
      return { planEnabled: true };
    }
  }
}
