import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WorkflowDefinitionV1 } from '@common/workflows/contract';
import { planLineForCode } from '../../../../common/access/plan-modules';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  CurrentPlan,
  PlanAccessService,
  PlanModuleDenial,
  upgradeUrl,
} from '../../subscriptions/services/plan-access.service';

/** Plan switches of QUI-1092 (columns of `subscription_plans`). */
export const AI_WORKFLOW_NODES_FLAG = 'ai_workflow_nodes_enabled';
export const VEXI_EDITOR_FLAG = 'vexi_editor_enabled';
type PlanFlag = typeof AI_WORKFLOW_NODES_FLAG | typeof VEXI_EDITOR_FLAG;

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
  ai_workflow_nodes_enabled: boolean;
  vexi_editor_enabled: boolean;
}

export interface WorkflowAiPlanCapabilities {
  /** The plan in force has «Nodos de IA en flujos». */
  ai_nodes_enabled: boolean;
  /** The plan in force has «Vexi integrada en los editores». */
  vexi_editor_enabled: boolean;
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
 * Value of a plan switch, read TOLERANTLY: until the column exists (QUI-1092)
 * or while it is unset, only the IA Business line has it, which is the same
 * criterion the column will carry.
 */
export function resolvePlanFlag(
  row: Record<string, unknown>,
  flag: PlanFlag,
): boolean {
  const value = row[flag];
  if (typeof value === 'boolean') return value;
  return planLineForCode(String(row.code ?? ''))?.id === 'ia_business';
}

/**
 * QUI-1094 plan gate of the AI nodes of Flows. A flow with at least one AI
 * node runs only while the store plan has «Nodos de IA en flujos»: otherwise
 * it cannot be published, switched on, started (by any trigger) nor run its AI
 * steps. The flow and its nodes are kept untouched, so it works again as soon
 * as the store is back on a plan with the switch.
 *
 * Fail-open on infrastructure errors (like the rest of the plan layer); a
 * store whose plan cannot be resolved has no switch.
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
    const [current, plans] = await Promise.all([
      this.planAccess.currentPlanForStore(storeId),
      this.plans(),
    ]);
    const row = current ? plans.get(current.code) : undefined;
    const fallback = (flag: PlanFlag) =>
      current ? resolvePlanFlag({ code: current.code }, flag) : false;
    const required_plans = [...plans.values()]
      .filter((p) => p.sellable && p.ai_workflow_nodes_enabled)
      .sort((a, b) => a.price - b.price)
      .map(({ code, name, price, currency, cycle }) => ({ code, name, price, currency, cycle }));
    const preferred =
      required_plans.find((p) => p.cycle === current?.cycle) ?? required_plans[0] ?? null;
    return {
      ai_nodes_enabled: row ? row.ai_workflow_nodes_enabled : fallback(AI_WORKFLOW_NODES_FLAG),
      vexi_editor_enabled: row ? row.vexi_editor_enabled : fallback(VEXI_EDITOR_FLAG),
      current_plan: current,
      required_plans,
      upgrade_url: upgradeUrl(AI_WORKFLOW_NODES_MODULE, preferred),
    };
  }

  /** Whether the store may run AI nodes. Fail-open on errors. */
  async aiNodesAllowed(storeId: number): Promise<boolean> {
    try {
      return (await this.capabilities(storeId)).ai_nodes_enabled;
    } catch (error) {
      this.logger.warn(
        `AI nodes plan gate fail-open store=${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return true;
    }
  }

  /** True when the flow has AI nodes and the plan lacks the switch. */
  async isLocked(
    storeId: number,
    definition: Pick<WorkflowDefinitionV1, 'stages'> | null | undefined,
  ): Promise<boolean> {
    if (!definitionHasAiNodes(definition)) return false;
    return !(await this.aiNodesAllowed(storeId));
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
    const details: PlanModuleDenial & { reason: string } = {
      module: AI_WORKFLOW_NODES_MODULE,
      module_name: PAYWALL_MODULE_NAME,
      current_plan: caps?.current_plan ?? null,
      required_plans: caps?.required_plans ?? [],
      upgrade_url: caps?.upgrade_url ?? upgradeUrl(AI_WORKFLOW_NODES_MODULE, null),
      reason: AI_WORKFLOW_NODES_MODULE,
    };
    return new VendixHttpException(
      ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
      `${flow} nodos de IA y tu plan ${plan} no los incluye, así que queda inactivo. No se borró nada: mejora tu plan${options} para activarlo.`,
      details,
    );
  }

  /** Every plan with its switches; tiny table, cached for one minute. */
  private async plans(now = Date.now()): Promise<Map<string, PlanFlagsRow>> {
    if (this.cache && now - this.cache.at < CACHE_TTL_MS) return this.cache.rows;
    // No `select`: the QUI-1092 columns may not exist yet in this schema, and
    // reading every column picks them up as soon as they do.
    const rows = (await this.globalPrisma.subscription_plans.findMany()) as unknown as Array<
      Record<string, unknown>
    >;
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
        ai_workflow_nodes_enabled: resolvePlanFlag(row, AI_WORKFLOW_NODES_FLAG),
        vexi_editor_enabled: resolvePlanFlag(row, VEXI_EDITOR_FLAG),
      });
    }
    this.cache = { rows: map, at: now };
    return map;
  }
}
