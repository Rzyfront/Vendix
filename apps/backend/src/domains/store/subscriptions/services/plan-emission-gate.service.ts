import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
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
 * Plan gate of the EMISSION of electronic documents (QUI-680).
 *
 * Business rule: there is no "fiscal" switch per plan. The fiscal onboarding
 * (DIAN configuration, test set, resolutions, fiscal data) is open on every
 * plan, and a sale (POS, payment) is never blocked. The ONLY thing the plan
 * stops is emitting what it does not include: electronic invoicing documents
 * (`invoicing`) and electronic payroll (`payroll`).
 *
 * Always on: it does NOT read `AccessGateModeService` (audit/enforce). The
 * module paywall rolls out in audit mode, but this check is the one thing the
 * plan blocks by business decision, so it applies from day one.
 *
 * Fail-open: when the plan cannot be resolved (internal DB/Redis error) the
 * emission goes through, like the rest of the plan layer. A store or
 * organization whose plan is outside the matrix (empty `blocked`) is never
 * blocked here; the subscription gate owns "no plan / unpaid".
 */
@Injectable()
export class PlanEmissionGateService {
  private readonly logger = new Logger(PlanEmissionGateService.name);

  constructor(private readonly planAccess: PlanAccessService) {}

  /**
   * Throws `PLAN_MODULE_NOT_INCLUDED` (403) when the plan in force does not
   * include `family`. `details` is the usual `PlanModuleDenial` plus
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
    let blocked: string[];
    try {
      if (store_id) {
        ({ current, blocked } = await this.planAccess.blockedForStore(store_id));
      } else {
        blocked = await this.planAccess.blockedForOrganization(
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

    if (!blocked.includes(family)) return;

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
      return await this.planAccess.denial(family, current);
    } catch (error) {
      this.logger.warn(
        `plan emission denial offers unavailable family=${family}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        module: family,
        module_name: null,
        current_plan: current,
        required_plans: [],
        upgrade_url: upgradeUrl(family, null),
      };
    }
  }
}
