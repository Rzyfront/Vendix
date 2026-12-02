import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WorkflowDefinitionV1 } from '@common/workflows/contract';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  CurrentPlan,
  PlanAccessService,
  PlanModuleDenial,
  upgradeUrl,
} from '../../subscriptions/services/plan-access.service';

/**
 * `subscription_plans.feature_matrix` key of the plan switch «Flujos
 * Automatizados impulsados con IA». One switch governs both the AI nodes of
 * Flows and Vex inside the flow editor.
 */
export const AI_WORKFLOW_NODES_FEATURE_KEY = 'flujos-automatizados-impulsados-con-ia';

/** `details.module` / `details.reason` of the 403 (paywall key). */
export const AI_WORKFLOW_NODES_MODULE = 'ai_workflow_nodes';
const PAYWALL_MODULE_NAME = 'Nodos de IA en flujos';

const CACHE_TTL_MS = 60_000;

interface PlanFlagsRow {
  code: string;
  name: string;
  price: number;
  currency: string;
  cycle: string;
  sellable: boolean;
  /** Inputs of `resolveAiWorkflowNodesFlag` (the trial rule needs the store). */
  source: { feature_matrix: unknown; is_ai_plan: unknown };
}

export interface WorkflowAiPlanCapabilities {
  /**
   * The plan in force has «Flujos Automatizados impulsados con IA»: AI nodes
   * and Vex in the flow editor. `null` = unknown (no plan resolved, no plan
   * row, trial plan without the key, or an error): allowed. Only `false`
   * blocks.
   */
  ai_workflow_nodes_enabled: boolean | null;
  current_plan: CurrentPlan | null;
  /** Sellable plans with the switch on, cheapest first (paywall). */
  required_plans: PlanModuleDenial['required_plans'];
  upgrade_url: string;
}

/** True when any stage of the flow is an AI node. */
export function definitionHasAiNodes(
  definition: Pick<WorkflowDefinitionV1, 'stages'> | null | undefined,
): boolean {
  return (definition?.stages ?? []).some(
    (stage) => stage?.type === 'ai' || !!stage?.ai,
  );
}

/**
 * Value of the AI workflow switch for the plan in force. `null` means unknown
 * and never blocks; only `false` does.
 *  - No plan row → `null`.
 *  - `feature_matrix` lists the key → its `enabled` (only `false` is off).
 *  - Trial plan without the key → `null`.
 *  - Otherwise (resolved plan without the key) → `is_ai_plan`.
 */
export function resolveAiWorkflowNodesFlag(
  row: Record<string, unknown> | null | undefined,
  opts: { trial?: boolean } = {},
): boolean | null {
  if (!row) return null;
  const matrix = Array.isArray(row.feature_matrix) ? row.feature_matrix : [];
  const entry = matrix.find(
    (item): item is Record<string, unknown> =>
      !!item &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).key === AI_WORKFLOW_NODES_FEATURE_KEY,
  );
  if (entry) return entry.enabled !== false;
  if (opts.trial) return null;
  return row.is_ai_plan === true;
}

/**
 * QUI-1094 plan gate of the AI nodes of Flows. A flow with at least one AI
 * node runs only while the store plan has «Nodos de IA en flujos»: otherwise
 * it cannot be published, switched on, started (by any trigger) nor run its AI
 * steps. The flow and its nodes are kept untouched, so it works again as soon
 * as the store is back on a plan with the switch.
 *
 * Fail-open: only an explicit `false` blocks. A store whose plan cannot be
 * resolved, a plan without a row, a trial without the key or any error reads
 * `null` (allowed), like the rest of the plan layer.
 */
@Injectable()
export class WorkflowAiPlanService {
  private readonly logger = new Logger(WorkflowAiPlanService.name);
  private cache: { rows: Map<string, PlanFlagsRow>; at: number } | null = null;

  constructor(
    private readonly planAccess: PlanAccessService,
    private readonly globalPrisma: GlobalPrismaService,
  ) {}

  async capabilities(storeId: number): Promise<WorkflowAiPlanCapabilities> {
    const [{ plan: current, trial }, plans] = await Promise.all([
      this.planAccess.currentPlanStateForStore(storeId),
      this.plans(),
    ]);
    const row = current ? plans.get(current.code) : undefined;
    const required_plans = [...plans.values()]
      .filter((p) => p.sellable && resolveAiWorkflowNodesFlag(p.source) === true)
      .sort((a, b) => a.price - b.price)
      .map(({ code, name, price, currency, cycle }) => ({ code, name, price, currency, cycle }));
    const preferred =
      required_plans.find((p) => p.cycle === current?.cycle) ?? required_plans[0] ?? null;
    return {
      ai_workflow_nodes_enabled: resolveAiWorkflowNodesFlag(row?.source, { trial }),
      current_plan: current,
      required_plans,
      upgrade_url: upgradeUrl(AI_WORKFLOW_NODES_MODULE, preferred),
    };
  }

  /**
   * The AI switch of the store: `false` blocks; `true` and `null` (unknown,
   * including errors) allow. Consumers must compare with `=== false`.
   */
  async aiNodesAllowed(storeId: number): Promise<boolean | null> {
    try {
      return (await this.capabilities(storeId)).ai_workflow_nodes_enabled;
    } catch (error) {
      this.logger.warn(
        `AI nodes plan gate fail-open store=${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /** True when the flow has AI nodes and the plan lacks the switch. */
  async isLocked(
    storeId: number,
    definition: Pick<WorkflowDefinitionV1, 'stages'> | null | undefined,
  ): Promise<boolean> {
    if (!definitionHasAiNodes(definition)) return false;
    return (await this.aiNodesAllowed(storeId)) === false;
  }

  /** 403 `PLAN_MODULE_NOT_INCLUDED` (paywall) for a locked flow. */
  async assertDefinitionAllowed(
    storeId: number,
    definition: Pick<WorkflowDefinitionV1, 'stages'> | null | undefined,
    flowName?: string | null,
  ): Promise<void> {
    if (!(await this.isLocked(storeId, definition))) return;
    throw await this.denial(storeId, flowName);
  }

  async denial(storeId: number, flowName?: string | null): Promise<VendixHttpException> {
    let caps: WorkflowAiPlanCapabilities | null = null;
    try {
      caps = await this.capabilities(storeId);
    } catch {
      caps = null;
    }
    const plan = caps?.current_plan?.name ?? 'actual';
    const flow = flowName ? `El flujo «${flowName}» tiene` : 'Este flujo tiene';
    const offers = [...new Set((caps?.required_plans ?? []).map((p) => p.name))];
    const options = offers.length ? `: ${offers.join(' · ')}` : '';
    const denial: PlanModuleDenial = {
      module: AI_WORKFLOW_NODES_MODULE,
      module_name: PAYWALL_MODULE_NAME,
      current_plan: caps?.current_plan ?? null,
      required_plans: caps?.required_plans ?? [],
      upgrade_url: caps?.upgrade_url ?? upgradeUrl(AI_WORKFLOW_NODES_MODULE, null),
    };
    return new VendixHttpException(
      ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
      `${flow} nodos de IA y tu plan ${plan} no los incluye, así que queda inactivo. No se borró nada: mejora tu plan${options} para activarlo.`,
      { ...denial, reason: AI_WORKFLOW_NODES_MODULE },
    );
  }

  /** Every plan with its switches; tiny table, cached for one minute. */
  private async plans(now = Date.now()): Promise<Map<string, PlanFlagsRow>> {
    if (this.cache && now - this.cache.at < CACHE_TTL_MS) return this.cache.rows;
    const rows = (await this.globalPrisma.subscription_plans.findMany({
      select: {
        code: true,
        name: true,
        base_price: true,
        currency: true,
        billing_cycle: true,
        state: true,
        archived_at: true,
        is_promotional: true,
        resellable: true,
        is_ai_plan: true,
        feature_matrix: true,
      },
    })) as unknown as Array<Record<string, unknown>>;
    const map = new Map<string, PlanFlagsRow>();
    for (const row of rows) {
      const code = String(row.code);
      map.set(code, {
        code,
        name: String(row.name ?? code),
        price: Number(row.base_price ?? 0),
        currency: String(row.currency ?? ''),
        cycle: String(row.billing_cycle ?? ''),
        sellable:
          row.state === 'active' &&
          !row.archived_at &&
          !row.is_promotional &&
          row.resellable !== false,
        source: { feature_matrix: row.feature_matrix, is_ai_plan: row.is_ai_plan },
      });
    }
    this.cache = { rows: map, at: now };
    return map;
  }
}
