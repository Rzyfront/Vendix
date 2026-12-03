import { Injectable, Logger, Optional } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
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
 * Scope of the flag: it decides ONLY the emission. Since QUI-1092 no plan
 * blocks the Invoicing or Payroll screens/endpoints (the module matrix is
 * retired), so this flag is the only plan check on those modules.
 *
 * Always on: it does NOT read `AccessGateModeService` (audit/enforce).
 *
 * Fail-open: when the plan cannot be resolved (no plan, internal DB/Redis
 * error) the emission goes through, like the rest of the plan layer; the
 * subscription gate owns "no plan / unpaid".
 *
 * EXCEPTION — Vendix Factura API partners (S16; K5, K7, K10): a store of an
 * organization with `account_type = 'API_PARTNER'` emits ONLY with its own
 * subscription `active`, on a plan with `is_api_plan = true` and with
 * `current_period_end` strictly in the future. No grace state emits, a
 * super-admin activation does not bypass it, and that branch is FAIL-CLOSED:
 * any read error denies. Every other account keeps the rule above unchanged.
 * Configuring (DIAN, test set, keys, data) never passes through here.
 */
@Injectable()
export class PlanEmissionGateService {
  private readonly logger = new Logger(PlanEmissionGateService.name);

  constructor(
    private readonly planAccess: PlanAccessService,
    // Optional so the specs that build the gate with `new` (and contexts
    // without Prisma) keep the pre-S16 behaviour. In the app it is always set.
    @Optional() private readonly prisma?: GlobalPrismaService,
    @Optional() private readonly now: () => Date = () => new Date(),
  ) {}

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

    if (await this.isApiPartner(store_id, organization_id)) {
      await this.assertApiPartnerPaid(family, store_id, organization_id);
      return;
    }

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
   * `true` when the emitting tenant belongs to an `API_PARTNER` organization.
   * Fail-closed: if the account type cannot be read we cannot prove the tenant
   * is NOT a partner, so the emission is denied (S16: never open on failure).
   */
  private async isApiPartner(
    store_id: number | null,
    organization_id: number | null,
  ): Promise<boolean> {
    if (!this.prisma) return false;
    try {
      let accountType: string | null | undefined;
      if (organization_id) {
        const org = await this.prisma.organizations.findUnique({
          where: { id: organization_id },
          select: { account_type: true },
        });
        accountType = org?.account_type;
      } else if (store_id) {
        const store = await this.prisma.stores.findUnique({
          where: { id: store_id },
          select: { organizations: { select: { account_type: true } } },
        });
        accountType = store?.organizations?.account_type;
      }
      return (accountType as string | null | undefined) === 'API_PARTNER';
    } catch (error) {
      this.logger.warn(
        `API_PARTNER emission gate fail-closed (account type unreadable) store=${store_id} org=${organization_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new VendixHttpException(ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED);
    }
  }

  /**
   * S16: the partner's store emits only with its API-plan subscription paid
   * and in force. `current_period_end` is compared against the clock, so the
   * cut happens at the exact due instant even if the state machine has not
   * run yet (K5). Any read error denies (fail-closed).
   */
  private async assertApiPartnerPaid(
    family: PlanEmissionFamily,
    store_id: number | null,
    organization_id: number | null,
  ): Promise<void> {
    const deny = (
      code:
        | typeof ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED
        | typeof ErrorCodes.API_PLAN_SUBSCRIPTION_EXPIRED,
      why: string,
    ): never => {
      this.logger.log(
        `API_PARTNER_EMISSION_BLOCKED family=${family} store=${store_id} org=${organization_id} reason=${why}`,
      );
      throw new VendixHttpException(code);
    };

    // A partner emits per merchant (store); nothing is emitted at organization
    // level on its behalf.
    if (!store_id) {
      return deny(ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED, 'no_store');
    }

    let sub: {
      state: string;
      current_period_end: Date | null;
      plan: { is_api_plan: boolean } | null;
    } | null;
    try {
      sub = await this.prisma!.store_subscriptions.findUnique({
        where: { store_id },
        select: {
          state: true,
          current_period_end: true,
          plan: { select: { is_api_plan: true } },
        },
      });
    } catch (error) {
      this.logger.warn(
        `API_PARTNER emission gate fail-closed store=${store_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return deny(ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED, 'read_error');
    }

    if (!sub || sub.plan?.is_api_plan !== true) {
      return deny(ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED, 'no_api_plan');
    }
    const end = sub.current_period_end ? new Date(sub.current_period_end) : null;
    const inForce = !!end && end.getTime() > this.now().getTime();
    if (!inForce) {
      return deny(ErrorCodes.API_PLAN_SUBSCRIPTION_EXPIRED, `expired:${sub.state}`);
    }
    if (sub.state !== 'active') {
      return deny(ErrorCodes.API_PLAN_SUBSCRIPTION_REQUIRED, `state:${sub.state}`);
    }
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
