import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  PLAN_SWITCH_KEYS,
  PlanSwitchKey,
  PlanSwitches,
  aiWorkflowNodesFromFeatureMatrix,
} from './plan-modules';

/** Public catalog data of a plan offered in the paywall. */
export interface PlanOffer {
  code: string;
  name: string;
  price: number;
  currency: string;
  cycle: string;
}

interface PlanRow extends PlanOffer {
  sellable: boolean;
  /** `subscription_plans.resellable`: offered in the customer catalog. */
  resellable: boolean;
  sort_order: number;
  switches: PlanSwitches;
}

interface Snapshot {
  plans: Map<string, PlanRow>;
  loadedAt: number;
}

/** Plans are a few dozen rows, read on every gated use. */
export const PLAN_SWITCHES_CACHE_TTL_MS = 60_000;

/** Every switch `null` ("not defined"): what an unknown plan answers. */
export function undefinedSwitches(): PlanSwitches {
  return Object.fromEntries(
    PLAN_SWITCH_KEYS.map((key) => [key, null]),
  ) as PlanSwitches;
}

/**
 * QUI-1092: the switches of every plan (`PLAN_SWITCH_KEYS`, edited from
 * Super Admin → Planes) and the plans the customer can buy with a switch on
 * (paywall offers). `electronic_emission_enabled`, `vex_editor_enabled`,
 * `auto_accounting_enabled` and `auto_payment_validation_enabled` are columns of `subscription_plans`;
 * `ai_workflow_nodes_enabled` is derived from the existing `feature_matrix`
 * key `flujos-automatizados-impulsados-con-ia`
 * (`aiWorkflowNodesFromFeatureMatrix`), never from a column.
 *
 * Replaces `PlanModuleRulesService`: the `plan_module_rules` matrix is no
 * longer read (no plan hides or blocks a module). In-memory snapshot per
 * process, refreshed every minute or on `invalidate()` (plans.service calls it
 * on every plan write).
 *
 * DB failure: keeps the last good snapshot; with none, every switch is
 * `null` (never restricts). The plan layer must never take the panel down.
 */
@Injectable()
export class PlanSwitchesService {
  private readonly logger = new Logger(PlanSwitchesService.name);
  private snapshot: Snapshot | null = null;
  private inflight: Promise<Snapshot> | null = null;

  constructor(private readonly globalPrisma: GlobalPrismaService) {}

  /**
   * Drops THIS process's snapshot only. Other replicas and the worker
   * (`vendix_backend_worker`) keep their copy until the 60 s TTL expires, so a
   * plan change from the super-admin panel can take up to 1 min to apply there.
   */
  invalidate(): void {
    this.snapshot = null;
  }

  /** Every switch of a plan; all `null` for an unknown plan. */
  async switchesFor(planCode: string | null | undefined): Promise<PlanSwitches> {
    if (!planCode) return undefinedSwitches();
    const { plans } = await this.load();
    return { ...(plans.get(planCode)?.switches ?? undefinedSwitches()) };
  }

  /** One switch of a plan: `true`, `false` or `null` (never restricts). */
  async switchValue(
    planCode: string | null | undefined,
    key: PlanSwitchKey,
  ): Promise<boolean | null> {
    return (await this.switchesFor(planCode))[key];
  }

  /** QUI-680b: emission capability of a plan (`electronic_emission_enabled`). */
  async emissionEnabled(
    planCode: string | null | undefined,
  ): Promise<boolean | null> {
    return this.switchValue(planCode, 'electronic_emission_enabled');
  }

  /**
   * Plans the customer can buy (active, not archived, not promotional and
   * `resellable`, same as the store catalog) with `key` on, cheapest first.
   */
  async offersWith(key: PlanSwitchKey): Promise<PlanOffer[]> {
    const { plans } = await this.load();
    return [...plans.values()]
      .filter(
        (row) => row.sellable && row.resellable && row.switches[key] === true,
      )
      .sort((a, b) => a.price - b.price || a.sort_order - b.sort_order)
      .map(({ code, name, price, currency, cycle }) => ({
        code,
        name,
        price,
        currency,
        cycle,
      }));
  }

  /** Emission paywall offers (`electronic_emission_enabled = true`). */
  async emissionOffers(): Promise<PlanOffer[]> {
    return this.offersWith('electronic_emission_enabled');
  }

  /** Public data of one plan code, if it exists. */
  async planByCode(code: string | null | undefined): Promise<PlanOffer | null> {
    if (!code) return null;
    const { plans } = await this.load();
    const row = plans.get(code);
    if (!row) return null;
    const { code: c, name, price, currency, cycle } = row;
    return { code: c, name, price, currency, cycle };
  }

  private async load(now: number = Date.now()): Promise<Snapshot> {
    if (
      this.snapshot &&
      now - this.snapshot.loadedAt < PLAN_SWITCHES_CACHE_TTL_MS
    ) {
      return this.snapshot;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.read(now)
      .then((snapshot) => {
        this.snapshot = snapshot;
        return snapshot;
      })
      .catch((error) => {
        this.logger.warn(
          `plan switches unavailable, nothing is restricted: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return this.snapshot ?? { plans: new Map(), loadedAt: now };
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async read(now: number): Promise<Snapshot> {
    const rows = await this.globalPrisma.subscription_plans.findMany({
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
        sort_order: true,
        electronic_emission_enabled: true,
        feature_matrix: true,
        vex_editor_enabled: true,
        auto_accounting_enabled: true,
        auto_payment_validation_enabled: true,
      },
    });
    const plans = new Map<string, PlanRow>();
    for (const plan of rows) {
      plans.set(plan.code, {
        code: plan.code,
        name: plan.name,
        price: Number(plan.base_price),
        currency: plan.currency,
        cycle: plan.billing_cycle,
        sellable:
          plan.state === 'active' && !plan.archived_at && !plan.is_promotional,
        resellable: plan.resellable,
        sort_order: plan.sort_order,
        switches: {
          electronic_emission_enabled: plan.electronic_emission_enabled ?? null,
          ai_workflow_nodes_enabled: aiWorkflowNodesFromFeatureMatrix(
            plan.feature_matrix,
            plan.code,
          ),
          vex_editor_enabled: plan.vex_editor_enabled ?? null,
          auto_accounting_enabled: plan.auto_accounting_enabled ?? null,
          auto_payment_validation_enabled:
            plan.auto_payment_validation_enabled ?? null,
        },
      });
    }
    return { plans, loadedAt: now };
  }
}
