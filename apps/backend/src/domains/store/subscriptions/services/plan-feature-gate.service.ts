import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  PLAN_FEATURE_SWITCH,
  PlanFeature,
  PlanSwitches,
  planModuleFamily,
} from '../../../../common/access/plan-modules';
import {
  CurrentPlan,
  PlanAccessService,
  PlanModuleDenial,
  upgradeUrl,
} from './plan-access.service';

/** Message of the 403 per feature; `options` is « : Plan A · Plan B» or ''. */
const DENIAL_MESSAGES: Record<
  PlanFeature,
  (planName: string, options: string) => string
> = {
  ai_workflow_nodes: (planName, options) =>
    `Tu plan ${planName} no incluye los flujos automatizados impulsados con IA (nodos de IA y Vex en el editor de flujos). Tus flujos se conservan y sus pasos de IA quedan en pausa; para publicarlos o ejecutarlos, cambia a un plan que los incluya${options}.`,
  vex_editor: (planName, options) =>
    `Tu plan ${planName} no incluye Vex en los editores de diseño de apps, páginas y flujos. Para diseñar con Vex, cambia a un plan que lo incluya${options}.`,
  auto_accounting: (planName, options) =>
    `Tu plan ${planName} no incluye la contabilidad automática. Puedes seguir registrando tus asientos a mano; para que se generen solos, cambia a un plan que la incluya${options}.`,
  auto_payment_validation: (planName, options) =>
    `Tu plan ${planName} no incluye la validación automática de pagos con IA. Puedes seguir usando «Solo indicador»; para que Vendix valide los pagos solo, cambia a un plan que la incluya${options}.`,
};

/**
 * QUI-1092: consumers inject `PlanFeatureGateService` with `@Optional()`, so a
 * wiring mistake would silently turn the gate into fail-open. Each consumer
 * calls this from its constructor to leave a visible warning at boot.
 */
export function warnIfPlanFeatureGateMissing(
  gate: PlanFeatureGateService | undefined | null,
  owner: string,
): void {
  if (gate) return;
  new Logger(owner).warn(
    `PlanFeatureGateService is not injected in ${owner}: plan switches are not enforced here (fail-open).`,
  );
}

/**
 * QUI-1092: backend gate of the plan switches (`PLAN_FEATURE_SWITCH`). Same
 * pattern as `PlanEmissionGateService`:
 *   - switch `true`  → allowed.
 *   - switch `false` → 403 `PLAN_MODULE_NOT_INCLUDED` with `reason` = the
 *                      feature; `details` carries the usual paywall payload
 *                      (sellable plans with the switch on).
 *   - switch `null` or plan not resolvable → allowed (fail-open; the
 *     subscription gate owns "no plan / unpaid").
 * The feature is never hidden: only its use is refused.
 */
@Injectable()
export class PlanFeatureGateService {
  private readonly logger = new Logger(PlanFeatureGateService.name);

  constructor(private readonly planAccess: PlanAccessService) {}

  /**
   * `false` only when the plan in force of the store has the switch off.
   * Never throws: any failure resolving the plan answers `true`.
   */
  async isEnabled(
    feature: PlanFeature,
    storeId: number | null | undefined,
  ): Promise<boolean> {
    return (await this.resolve(feature, storeId)).enabled;
  }

  /**
   * Organization-level events (no store): union rule of
   * `PlanAccessService.switchesForOrganization`, the switch restricts only
   * when EVERY active store of the organization has it off. Never throws.
   */
  async isEnabledForOrganization(
    feature: PlanFeature,
    organizationId: number | null | undefined,
  ): Promise<boolean> {
    if (!organizationId) return true;
    try {
      const switches = await this.planAccess.switchesForOrganization(
        Number(organizationId),
      );
      return switches[PLAN_FEATURE_SWITCH[feature]] !== false;
    } catch (error) {
      this.logger.warn(
        `plan feature gate fail-open feature=${feature} organization=${organizationId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return true;
    }
  }

  /** Throws `PLAN_MODULE_NOT_INCLUDED` (403) when the switch is off. */
  async assertIncludes(
    feature: PlanFeature,
    storeId: number | null | undefined,
  ): Promise<void> {
    return this.assertIncludesAll([feature], storeId);
  }

  /**
   * QUI-1522, STRICT variant for features that move money: only an explicit
   * `true` grants. No plan, an undefined switch or a failure resolving the
   * plan answer `false`. Never throws.
   */
  async isGranted(
    feature: PlanFeature,
    storeId: number | null | undefined,
  ): Promise<boolean> {
    const { switches } = await this.resolveSwitches([feature], storeId);
    return switches?.[PLAN_FEATURE_SWITCH[feature]] === true;
  }

  /** Same 403 as `assertIncludes`, with the strict rule of `isGranted`. */
  async assertGranted(
    feature: PlanFeature,
    storeId: number | null | undefined,
  ): Promise<void> {
    const { switches, current } = await this.resolveSwitches([feature], storeId);
    if (switches?.[PLAN_FEATURE_SWITCH[feature]] === true) return;
    await this.deny(feature, storeId, current);
  }

  /** Names of the plans on sale that include the feature, without repeating cycles. */
  async planNamesWith(feature: PlanFeature): Promise<string[]> {
    return this.offerNames(await this.denialFor(feature, null));
  }

  private offerNames(denial: PlanModuleDenial): string[] {
    return [
      ...new Set(denial.required_plans.map((offer) => offer.name).filter(Boolean)),
    ];
  }

  /**
   * Several switches with ONE plan lookup: throws the 403 of the first
   * feature, in the given order, whose switch is off (QUI-1094: «Diseñar con
   * Vex» in workflows needs `ai_workflow_nodes` and `vex_editor`). Same
   * fail-open rules as `assertIncludes`.
   */
  async assertIncludesAll(
    features: readonly PlanFeature[],
    storeId: number | null | undefined,
  ): Promise<void> {
    if (!features.length) return;
    const { switches, current } = await this.resolveSwitches(features, storeId);
    const feature = features.find(
      (candidate) => switches?.[PLAN_FEATURE_SWITCH[candidate]] === false,
    );
    if (!feature) return;
    await this.deny(feature, storeId, current);
  }

  private async deny(
    feature: PlanFeature,
    storeId: number | null | undefined,
    current: CurrentPlan | null,
  ): Promise<never> {
    const denial = await this.denialFor(feature, current);
    const names = this.offerNames(denial);
    const options = names.length ? `: ${names.join(' · ')}` : '';
    this.logger.log(
      `PLAN_FEATURE_BLOCKED feature=${feature} store=${storeId} plan=${current?.code ?? 'n/a'}`,
    );
    throw new VendixHttpException(
      ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
      DENIAL_MESSAGES[feature](current?.name ?? 'actual', options),
      { ...denial, reason: feature },
    );
  }

  private async resolve(
    feature: PlanFeature,
    storeId: number | null | undefined,
  ): Promise<{ enabled: boolean; current: CurrentPlan | null }> {
    const { switches, current } = await this.resolveSwitches([feature], storeId);
    return {
      enabled: switches?.[PLAN_FEATURE_SWITCH[feature]] !== false,
      current,
    };
  }

  /** `switches: null` = no store or plan not resolvable (fail-open). */
  private async resolveSwitches(
    features: readonly PlanFeature[],
    storeId: number | null | undefined,
  ): Promise<{ switches: PlanSwitches | null; current: CurrentPlan | null }> {
    if (!storeId) return { switches: null, current: null };
    try {
      return await this.planAccess.switchesForStore(Number(storeId));
    } catch (error) {
      this.logger.warn(
        `plan feature gate fail-open feature=${features.join(',')} store=${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { switches: null, current: null };
    }
  }

  /** A failure reading the offers degrades the payload, never the decision. */
  private async denialFor(
    feature: PlanFeature,
    current: CurrentPlan | null,
  ): Promise<PlanModuleDenial> {
    try {
      return await this.planAccess.featureDenial(feature, current);
    } catch (error) {
      this.logger.warn(
        `plan feature denial offers unavailable feature=${feature}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        module: feature,
        module_name: planModuleFamily(feature)?.name ?? null,
        current_plan: current,
        required_plans: [],
        upgrade_url: upgradeUrl(feature, null),
      };
    }
  }
}
