import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { AccessGateMode } from '../../../../common/access/access-audit.types';
import {
  PlanOffer,
  PlanSwitchesService,
  undefinedSwitches,
} from '../../../../common/access/plan-switches.service';
import {
  PLAN_FEATURE_SWITCH,
  PLAN_SWITCH_KEYS,
  PlanFeature,
  PlanSwitchKey,
  PlanSwitches,
  planModuleFamily,
} from '../../../../common/access/plan-modules';
import { SubscriptionResolverService } from './subscription-resolver.service';
import { TRIAL_MIRROR_AI_SWITCH_KEYS } from '../types/trial-mirror';

/** Panel route of the plan catalog; the paywall CTA preselects plan/cycle. */
export const PLAN_CATALOG_ROUTE = '/admin/subscription/plans';

export interface CurrentPlan {
  code: string;
  name: string;
  cycle: string | null;
}

/**
 * Plan layer of `GET /{store|organization}/access-gate`.
 *
 * QUI-1092: no plan hides or blocks a module, so `blocked` and
 * `required_plans` are always empty (kept for clients that still read them).
 * The plan only reports its switches (`switches`, names in
 * `PLAN_SWITCH_KEYS`) and, per switch, the sellable plans that have it on
 * (`switch_offers`), so the panel can open the paywall without a round trip.
 */
export interface PlanGateState {
  mode: AccessGateMode;
  current_plan: CurrentPlan | null;
  /** @deprecated QUI-1092: always empty, no plan blocks a module. */
  blocked: string[];
  /** @deprecated QUI-1092: always empty. */
  required_plans: Record<string, PlanOffer[]>;
  /** Switches of the plan in force; `null` = not defined, never restricts. */
  switches: PlanSwitches;
  /** Sellable plans with each switch on, cheapest first. */
  switch_offers: Record<PlanSwitchKey, PlanOffer[]>;
}

/** `details` of `403 PLAN_MODULE_NOT_INCLUDED` (emission and switches). */
export interface PlanModuleDenial {
  module: string;
  module_name: string | null;
  current_plan: CurrentPlan | null;
  required_plans: PlanOffer[];
  upgrade_url: string;
}

export function upgradeUrl(
  moduleKey: string,
  offer: Pick<PlanOffer, 'code' | 'cycle'> | null,
): string {
  const params = new URLSearchParams();
  if (offer) {
    params.set('plan', offer.code);
    params.set('cycle', offer.cycle);
  }
  params.set('from', moduleKey);
  return `${PLAN_CATALOG_ROUTE}?${params.toString()}`;
}

/**
 * Plan layer of the access gate.
 *
 * The plan in force is resolved exactly as the AI gate does
 * (`SubscriptionResolverService`: trial → `plan_id`, otherwise the paid plan;
 * promotions and partner overrides only reshape AI caps, never the plan
 * identity). A store without a resolvable plan is never restricted here: the
 * subscription gate owns "no plan / unpaid".
 *
 * QUI-1092: the module matrix is retired; the plan is read only through its
 * switches (`PlanSwitchesService`). Organization panel: a switch restricts
 * only when EVERY active store of the organization has it off (union rule).
 */
@Injectable()
export class PlanAccessService {
  private readonly logger = new Logger(PlanAccessService.name);

  constructor(
    private readonly resolver: SubscriptionResolverService,
    private readonly switches: PlanSwitchesService,
    private readonly globalPrisma: GlobalPrismaService,
  ) {}

  async currentPlanForStore(storeId: number): Promise<CurrentPlan | null> {
    try {
      const resolved = await this.resolver.resolveSubscription(storeId);
      if (!resolved.found || !resolved.planCode) return null;
      const known = await this.switches.planByCode(resolved.planCode);
      if (known) {
        return { code: known.code, name: known.name, cycle: known.cycle };
      }
      const row = await this.globalPrisma.subscription_plans.findUnique({
        where: { code: resolved.planCode },
        select: { code: true, name: true, billing_cycle: true },
      });
      return row
        ? { code: row.code, name: row.name, cycle: row.billing_cycle }
        : { code: resolved.planCode, name: resolved.planCode, cycle: null };
    } catch (error) {
      // Fail-open: an unresolvable plan never restricts.
      this.logger.warn(
        `plan resolve failed for store=${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /** Every switch of the plan in force of a store (all `null` without plan). */
  async switchesForStore(storeId: number): Promise<{
    current: CurrentPlan | null;
    switches: PlanSwitches;
  }> {
    const current = await this.currentPlanForStore(storeId);
    if (!current) return { current, switches: undefinedSwitches() };
    const switches = await this.switches.switchesFor(current.code);
    // A trial reflects Vendix Impulsa ONLY for the AI switches (R31, R34).
    // Every other switch (electronic emission, automatic accounting) stays
    // the trial plan's own: the mirror must never take away a function a
    // trial store already uses (release #1519 P0-1).
    const mirrorCode = await this.capabilityPlanCode(storeId);
    if (mirrorCode && mirrorCode !== current.code) {
      const mirror = await this.switches.switchesFor(mirrorCode);
      for (const key of TRIAL_MIRROR_AI_SWITCH_KEYS) {
        switches[key] = mirror[key];
      }
    }
    return { current, switches };
  }

  /**
   * cuotas-ia-planes S9 (R31, R34): the plan whose AI switches apply. A trial
   * reflects Vendix Impulsa; any other plan is itself. `null` falls back to
   * the plan in force.
   */
  private async capabilityPlanCode(storeId: number): Promise<string | null> {
    try {
      const resolved = await this.resolver.resolveSubscription(storeId);
      return resolved.capabilityPlanCode ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Organization union rule: a switch restricts (`false`) only when EVERY
   * active store has it `false`; one store with it on, undefined or
   * unresolvable keeps it open (`null`).
   */
  async switchesForOrganization(organizationId: number): Promise<PlanSwitches> {
    const stores = await this.globalPrisma.stores.findMany({
      where: { organization_id: organizationId, is_active: true },
      select: { id: true },
    });
    const result = undefinedSwitches();
    if (!stores.length) return result;
    const perStore = await Promise.all(
      stores.map(async (store) => (await this.switchesForStore(store.id)).switches),
    );
    for (const key of PLAN_SWITCH_KEYS) {
      if (perStore.every((switches) => switches[key] === false)) {
        result[key] = false;
      } else if (perStore.some((switches) => switches[key] === true)) {
        result[key] = true;
      }
    }
    return result;
  }

  /**
   * F6 (R9 · DT-73): the plan of each active store of the organization, so
   * the organization panel evaluates the plan notice with the plan of the
   * store chosen in its establishment selector (never the union above).
   * Fail-open per store: an unresolvable plan comes back with `null`
   * switches, which never restrict.
   */
  async storesPlanState(
    organizationId: number | null | undefined,
  ): Promise<
    Array<{
      store_id: number;
      store_name: string;
      current_plan: CurrentPlan | null;
      switches: PlanSwitches;
    }>
  > {
    if (!organizationId) return [];
    const stores = await this.globalPrisma.stores.findMany({
      where: { organization_id: organizationId, is_active: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return Promise.all(
      stores.map(async (store) => {
        const { current, switches } = await this.switchesForStore(store.id).catch(
          (error: unknown) => {
            this.logger.warn(
              `store plan failed for store=${store.id}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            return { current: null, switches: undefinedSwitches() };
          },
        );
        return {
          store_id: store.id,
          store_name: store.name,
          current_plan: current,
          switches,
        };
      }),
    );
  }

  /**
   * QUI-680b: emission capability of the plan in force of a store, read from
   * the plan configuration (`electronic_emission_enabled`). `enabled` is
   * `null` when the store has no resolvable plan or the plan leaves it
   * undefined: never restricts.
   */
  async emissionForStore(storeId: number): Promise<{
    current: CurrentPlan | null;
    enabled: boolean | null;
  }> {
    const { current, switches } = await this.switchesForStore(storeId);
    return { current, enabled: switches.electronic_emission_enabled };
  }

  /**
   * QUI-680b, organization fiscal scope: emission is blocked only when EVERY
   * active store of the organization has a plan configured not to emit
   * (`false`).
   */
  async emissionBlockedForOrganization(
    organizationId: number,
  ): Promise<boolean> {
    const switches = await this.switchesForOrganization(organizationId);
    return switches.electronic_emission_enabled === false;
  }

  /**
   * Payload of the emission 403: the offers are the sellable plans configured
   * to emit.
   */
  async emissionDenial(
    family: string,
    current: CurrentPlan | null,
  ): Promise<PlanModuleDenial> {
    return this.denialWith(
      family,
      current,
      await this.switches.offersWith('electronic_emission_enabled'),
    );
  }

  /** QUI-1092: payload of the 403 of a switch that is off. */
  async featureDenial(
    feature: PlanFeature,
    current: CurrentPlan | null,
  ): Promise<PlanModuleDenial> {
    return this.denialWith(
      feature,
      current,
      await this.switches.offersWith(PLAN_FEATURE_SWITCH[feature]),
    );
  }

  async storeState(storeId: number | null | undefined): Promise<PlanGateState> {
    if (!storeId) return this.state(null, undefinedSwitches());
    const { current, switches } = await this.switchesForStore(storeId);
    return this.state(current, switches);
  }

  async organizationState(
    organizationId: number | null | undefined,
  ): Promise<PlanGateState> {
    if (!organizationId) return this.state(null, undefinedSwitches());
    return this.state(null, await this.switchesForOrganization(organizationId));
  }

  private denialWith(
    key: string,
    current: CurrentPlan | null,
    offers: PlanOffer[],
  ): PlanModuleDenial {
    const preferred =
      offers.find((offer) => offer.cycle === current?.cycle) ??
      offers[0] ??
      null;
    return {
      module: key,
      module_name: planModuleFamily(key)?.name ?? null,
      current_plan: current,
      required_plans: offers,
      upgrade_url: upgradeUrl(key, preferred),
    };
  }

  private async state(
    current: CurrentPlan | null,
    switches: PlanSwitches,
  ): Promise<PlanGateState> {
    const offers = await Promise.all(
      PLAN_SWITCH_KEYS.map(
        async (key) => [key, await this.switches.offersWith(key)] as const,
      ),
    );
    return {
      mode: 'audit',
      current_plan: current,
      blocked: [],
      required_plans: {},
      switches,
      switch_offers: Object.fromEntries(offers) as Record<
        PlanSwitchKey,
        PlanOffer[]
      >,
    };
  }
}
