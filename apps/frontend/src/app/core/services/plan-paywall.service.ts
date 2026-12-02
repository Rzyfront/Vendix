import { Injectable, Injector, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { AccessGateService, CurrentPlan, PlanOffer } from './access-gate.service';
import { PLAN_CATALOG_ROUTE, PlanLock } from './menu-filter.service';
import {
  PLAN_FEATURE_SWITCH,
  type PlanFeature,
  planModuleFamily,
} from '../../shared/constants/plan-modules';

/** `details` of the backend `403 PLAN_MODULE_NOT_INCLUDED`. */
export interface PlanModuleDenialDetails {
  module?: string;
  current_plan?: CurrentPlan | null;
  required_plans?: PlanOffer[];
  upgrade_url?: string;
}

/**
 * Upgrade paywall of the plan (odd/tasks/planes-matriz-accesos.md §3).
 *
 * QUI-1092: no plan hides or blocks a module; the paywall opens only when the
 * user USES a feature whose plan switch is off (emission, AI workflow nodes,
 * Vex in the design editors). Two entry points feed the same `PlanLock` shape, built
 * from backend data so the copy never comes from a local list:
 *   - `requireFeature(feature)`: before the action, from the access-gate
 *     switches (`plan.switches`, `plan.switch_offers`). Always opens.
 *   - `showFromApi(details)`: the HTTP interceptor on the backend 403
 *     `PLAN_MODULE_NOT_INCLUDED`, once per family and session; later refusals
 *     get a short notice (`show` returns `false`).
 */
@Injectable({ providedIn: 'root' })
export class PlanPaywallService {
  private readonly router = inject(Router);
  // Resolved on use: building the paywall must not pull HttpClient/NgRx in.
  private readonly injector = inject(Injector);
  private readonly shown = new Set<string>();

  readonly lock = signal<PlanLock | null>(null);
  readonly isOpen = computed(() => this.lock() !== null);

  /** Opens the paywall unless this module family already had it this session. */
  show(lock: PlanLock): boolean {
    const id = lock.family?.id ?? lock.key;
    if (this.shown.has(id)) return false;
    this.shown.add(id);
    this.lock.set(lock);
    return true;
  }

  /** Same as `show`, from the 403 payload of the API. */
  showFromApi(details: PlanModuleDenialDetails | null | undefined): boolean {
    const key = details?.module;
    if (!key) return false;
    const offers = Array.isArray(details?.required_plans)
      ? details.required_plans
      : [];
    const currentPlan = details?.current_plan ?? null;
    const recommended =
      offers.find((offer) => offer.cycle === currentPlan?.cycle) ??
      offers[0] ??
      null;
    return this.show({
      key,
      family: planModuleFamily(key),
      currentPlan,
      offers,
      recommended,
      upgradeUrl:
        details?.upgrade_url && details.upgrade_url.startsWith(PLAN_CATALOG_ROUTE)
          ? details.upgrade_url
          : `${PLAN_CATALOG_ROUTE}?from=${encodeURIComponent(key)}`,
    });
  }

  /**
   * QUI-1092: `true` when the plan in force includes `feature` (switch on or
   * not defined). Otherwise opens the upgrade paywall with the plans that
   * include it and returns `false`. Callers gate the USE (a click), never the
   * rendering: the feature always stays visible. The backend checks the same
   * switch, so a stale panel still ends in the paywall through the 403.
   */
  requireFeature(feature: PlanFeature): boolean {
    const lock = this.featureLock(feature);
    if (!lock) return true;
    this.shown.add(lock.family?.id ?? lock.key);
    this.lock.set(lock);
    return false;
  }

  /** Lock of a feature whose plan switch is off; `null` when it is included. */
  featureLock(feature: PlanFeature): PlanLock | null {
    const accessGate = this.injector.get(AccessGateService);
    const switchKey = PLAN_FEATURE_SWITCH[feature];
    if (accessGate.planSwitch(switchKey) !== false) return null;
    const offers = [...(accessGate.planSwitchOffers()[switchKey] ?? [])];
    const currentPlan = accessGate.currentPlan();
    const recommended =
      offers.find((offer) => offer.cycle === currentPlan?.cycle) ??
      offers[0] ??
      null;
    const params = new URLSearchParams();
    if (recommended) {
      params.set('plan', recommended.code);
      params.set('cycle', recommended.cycle);
    }
    params.set('from', feature);
    return {
      key: feature,
      family: planModuleFamily(feature),
      currentPlan,
      offers,
      recommended,
      upgradeUrl: `${PLAN_CATALOG_ROUTE}?${params.toString()}`,
    };
  }

  /** Short copy for a repeated refusal: "X no está incluido … Disponible en …". */
  notice(lock: PlanLock): string {
    const name = lock.family?.name ?? 'Este módulo';
    const plans = [...new Set(lock.offers.map((offer) => offer.name))];
    return plans.length
      ? `${name} no está incluido en tu plan. Disponible en ${plans.join(' · ')}.`
      : `${name} no está incluido en tu plan.`;
  }

  close(): void {
    this.lock.set(null);
  }

  goToPlans(): void {
    const target = this.lock()?.upgradeUrl ?? PLAN_CATALOG_ROUTE;
    this.close();
    this.router.navigateByUrl(target);
  }
}
