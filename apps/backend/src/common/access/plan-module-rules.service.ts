import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  PlanModuleRule,
  planBlockedModules,
  requiredPlanCodes,
} from './plan-modules';

/** Public catalog data of a plan that includes a module (paywall offer). */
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
  /** `subscription_plans.electronic_emission_enabled` (QUI-680b, tri-state). */
  emission: boolean | null;
}

interface Snapshot {
  rules: PlanModuleRule[];
  plans: Map<string, PlanRow>;
  loadedAt: number;
}

/** The table is tiny (dozens of rows) and read on every gated request. */
export const PLAN_RULES_CACHE_TTL_MS = 60_000;

/**
 * Reads `plan_module_rules` plus the public data of every plan and answers the
 * pure questions of `plan-modules.ts`: which modules a plan lacks and which
 * sellable plans include a module. It also answers the EMISSION question
 * (QUI-680b), which is plan configuration, not matrix:
 * `subscription_plans.electronic_emission_enabled`. In-memory snapshot per
 * process, refreshed every minute or on `invalidate()` (plans.service calls it
 * on every plan write).
 *
 * DB failure: keeps the last good snapshot; with none, behaves as an empty
 * matrix (nothing blocked). The plan layer must never take the panel down.
 */
@Injectable()
export class PlanModuleRulesService {
  private readonly logger = new Logger(PlanModuleRulesService.name);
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

  async blockedModules(planCode: string | null | undefined): Promise<string[]> {
    const { rules } = await this.load();
    return planBlockedModules(planCode, rules);
  }

  /**
   * Sellable plans (active, not archived, not promotional) that include `key`,
   * cheapest first.
   */
  async offersFor(key: string): Promise<PlanOffer[]> {
    const { rules, plans } = await this.load();
    return requiredPlanCodes(key, rules)
      .map((code) => plans.get(code))
      .filter((row): row is PlanRow => !!row && row.sellable)
      .sort((a, b) => a.price - b.price || a.sort_order - b.sort_order)
      .map(({ code, name, price, currency, cycle }) => ({
        code,
        name,
        price,
        currency,
        cycle,
      }));
  }

  /**
   * QUI-680b: emission capability of a plan, straight from its configuration.
   * `true` emits, `false` does not, `null` = not defined (or unknown plan):
   * never restricts.
   */
  async emissionEnabled(
    planCode: string | null | undefined,
  ): Promise<boolean | null> {
    if (!planCode) return null;
    const { plans } = await this.load();
    return plans.get(planCode)?.emission ?? null;
  }

  /**
   * Plans the customer can buy (active, not archived, not promotional and
   * `resellable`, same as the store catalog) configured to emit
   * (`electronic_emission_enabled = true`), cheapest first. Emission paywall.
   */
  async emissionOffers(): Promise<PlanOffer[]> {
    const { plans } = await this.load();
    return [...plans.values()]
      .filter(
        (row) => row.sellable && row.resellable && row.emission === true,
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

  /** Public data of one plan code, if it exists. */
  async planByCode(code: string | null | undefined): Promise<PlanOffer | null> {
    if (!code) return null;
    const { plans } = await this.load();
    const row = plans.get(code);
    if (row) {
      const { code: c, name, price, currency, cycle } = row;
      return { code: c, name, price, currency, cycle };
    }
    return null;
  }

  private async load(now: number = Date.now()): Promise<Snapshot> {
    if (this.snapshot && now - this.snapshot.loadedAt < PLAN_RULES_CACHE_TTL_MS) {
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
          `plan_module_rules unavailable, plan layer allows everything: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return (
          this.snapshot ?? { rules: [], plans: new Map(), loadedAt: now }
        );
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async read(now: number): Promise<Snapshot> {
    const [rows, planRows] = await Promise.all([
      this.globalPrisma.plan_module_rules.findMany({
        select: { module_key: true, mode: true, plan: { select: { code: true } } },
      }),
      // Every plan, not only the ones with rules: emission is plan
      // configuration and plans outside the matrix may carry it too.
      this.globalPrisma.subscription_plans.findMany({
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
        },
      }),
    ]);
    const rules: PlanModuleRule[] = rows.map((row) => ({
      plan_code: row.plan.code,
      module_key: row.module_key,
      mode: row.mode,
    }));
    const plans = new Map<string, PlanRow>();
    for (const plan of planRows) {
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
        emission: plan.electronic_emission_enabled ?? null,
      });
    }
    return { rules, plans, loadedAt: now };
  }
}
