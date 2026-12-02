import { Injectable, Optional } from '@nestjs/common';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import { definitionHasAiNodes } from '../definitions/workflow-definitions.service';

/**
 * QUI-1094 flow-level gate of the AI nodes. A flow with at least one AI node
 * starts (by any trigger) only while the store plan has the switch
 * `ai_workflow_nodes_enabled`; the flow and its nodes are kept untouched, so
 * it works again as soon as the store is back on a plan with the switch.
 *
 * The switch is resolved by `PlanFeatureGateService` (QUI-1092): only an
 * explicit `false` blocks; `true`, `null` (trial, exclusive access, legacy)
 * and any error allow. Publish, switch on, test and the AI step itself are
 * gated by QUI-1092 in their own services.
 */
@Injectable()
export class WorkflowAiPlanService {
  constructor(@Optional() private readonly planFeatures?: PlanFeatureGateService) {
    warnIfPlanFeatureGateMissing(planFeatures, WorkflowAiPlanService.name);
  }

  /** `false` only when the plan in force has the switch off. */
  async aiNodesAllowed(storeId: number): Promise<boolean> {
    if (!this.planFeatures) return true;
    return this.planFeatures.isEnabled('ai_workflow_nodes', storeId);
  }

  /** True when the flow has AI nodes and the plan has the switch off. */
  async isLocked(storeId: number, definition: unknown): Promise<boolean> {
    if (!definitionHasAiNodes(definition)) return false;
    return !(await this.aiNodesAllowed(storeId));
  }

  /** 403 `PLAN_MODULE_NOT_INCLUDED` (paywall) for a flow with AI nodes. */
  async assertDefinitionAllowed(storeId: number, definition: unknown): Promise<void> {
    if (!this.planFeatures || !definitionHasAiNodes(definition)) return;
    await this.planFeatures.assertIncludes('ai_workflow_nodes', storeId);
  }
}
