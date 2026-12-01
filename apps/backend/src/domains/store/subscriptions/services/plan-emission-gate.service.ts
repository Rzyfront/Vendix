import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { planModuleFamily } from '../../../../common/access/plan-modules';
import {
  CurrentPlan,
  PlanAccessService,
  PlanModuleDenial,
  upgradeUrl,
} from './plan-access.service';

/** Families whose EMISSION the plan can stop (QUI-680). */
export type PlanEmissionFamily = 'invoicing' | 'payroll';

export interface PlanEmissionContext {
  organization_id?: number | null;
  store_id?: number | null;
}

/**
 * Plan gate of the EMISSION of electronic documents (QUI-680, QUI-680b).
 *
 * Business rule: there is no "fiscal" switch per plan. The fiscal onboarding
 * (DIAN configuration, test set, resolutions, fiscal data, chart of accounts,
 * account mappings, fiscal periods, payroll settings) is open on every plan,
 * and a sale (POS, payment) is never blocked. The ONLY thing the plan stops is
 * emitting: electronic invoicing documents (`invoicing`) and electronic
 * payroll (`payroll`).
 *
 * QUI-680b: who emits is PLAN CONFIGURATION, not the module matrix and not
 * code. One field of the plan, `subscription_plans.electronic_emission_enabled`
 * (editable from the super-admin panel), covers both families:
 *   - `true`  → emits.
 *   - `false` → 403 `PLAN_MODULE_NOT_INCLUDED` with `reason: 'emission'`.
 *   - `null`  → not defined: never restricts (plans outside the matrix:
 *               acceso-exclusivo, trial, promotional, legacy).
 * `family` only picks the message and the paywall copy. The paywall offers are
 * the sellable plans configured with `true`.
 *
 * Scope of the flag (QUI-680b review, option a): it decides ONLY the emission.
 * Access to the Invoicing and Payroll screens/endpoints is still governed by
 * the plan module matrix (`plan_module_rules` via `PlanAccessGuard`). So a
 * matrix plan set to `true` emits from the sale flow (POS, checkout), but to
 * emit from the Invoicing/Payroll screens it must also include those modules.
 *
 * Always on: it does NOT read `AccessGateModeService` (audit/enforce). The
 * module paywall rolls out in audit mode, but this check is the one thing the
 * plan blocks by business decision, so it applies from day one.
 *
 * Fail-open: when the plan cannot be resolved (no plan, internal DB/Redis
 * error) the emission goes through, like the rest of the plan layer; the
 * subscription gate owns "no plan / unpaid".
 */
@Injectable()
export class PlanEmissionGateService {
  private readonly logger = new Logger(PlanEmissionGateService.name);

  constructor(private readonly planAccess: PlanAccessService) {}

  /**
   * Throws `PLAN_MODULE_NOT_INCLUDED` (403) when the plan in force is
   * configured not to emit (`electronic_emission_enabled = false`). `details` is the usual `PlanModuleDenial` plus
   * `reason: 'emission'`, so the paywall can tell it apart from a module lock.
   */
  async assertIncludes(
    family: PlanEmissionFamily,
    context: PlanEmissionContext,
  ): Promise<void> {
    const store_id = context.store_id != null ? Number(context.store_id) : null;
    const organization_id =
      context.organization_id != null ? Number(context.organization_id) : null;
    if (!store_id && !organization_id) return;

    // Only the plan resolution is fail-open: the denial below must propagate.
    let current: CurrentPlan | null = null;
    let blocked: boolean;
    try {
      if (store_id) {
        const emission = await this.planAccess.emissionForStore(store_id);
        current = emission.current;
        blocked = emission.enabled === false;
      } else {
        blocked = await this.planAccess.emissionBlockedForOrganization(
          organization_id as number,
        );
      }
    } catch (error) {
      this.logger.warn(
        `plan emission gate fail-open family=${family} store=${store_id} org=${organization_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    if (!blocked) return;

    const denial = await this.denialFor(family, current);
    const plan_names = [
      ...new Set(denial.required_plans.map((offer) => offer.name).filter(Boolean)),
    ];
    const plan_name = current?.name ?? 'actual';
    const options = plan_names.length ? `: ${plan_names.join(' · ')}` : '';
    const message =
      family === 'invoicing'
        ? `Tu plan ${plan_name} no incluye la emisión de documentos electrónicos (facturas, notas crédito y débito, documento soporte y documento equivalente POS). Puedes dejar lista tu configuración de facturación; para emitir, cambia a un plan que la incluya${options}.`
        : `Tu plan ${plan_name} no incluye la nómina electrónica. Puedes dejar lista tu configuración; para transmitirla a la DIAN, cambia a un plan que la incluya${options}.`;

    this.logger.log(
      `PLAN_EMISSION_BLOCKED family=${family} store=${store_id} org=${organization_id} plan=${current?.code ?? 'n/a'}`,
    );
    throw new VendixHttpException(ErrorCodes.PLAN_MODULE_NOT_INCLUDED, message, {
      ...denial,
      reason: 'emission',
    });
  }

  /**
   * Paywall payload. The plan already said "blocked", so a failure reading the
   * offers degrades the payload (no offers) instead of letting the emission go.
   */
  private async denialFor(
    family: PlanEmissionFamily,
    current: CurrentPlan | null,
  ): Promise<PlanModuleDenial> {
    try {
      return await this.planAccess.emissionDenial(family, current);
    } catch (error) {
      this.logger.warn(
        `plan emission denial offers unavailable family=${family}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        module: family,
        module_name: planModuleFamily(family)?.name ?? null,
        current_plan: current,
        required_plans: [],
        upgrade_url: upgradeUrl(family, null),
      };
    }
  }
}
