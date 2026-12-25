import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../errors';
import {
  resolveCiiu,
  tryResolveTenantFiscalIdentity,
  type MissingFiscalField,
} from '@common/helpers/fiscal-identity.helper';
import {
  FiscalArea,
  FiscalDetectorSignals,
  FiscalStatusBlock,
  FiscalStatusReadResult,
  FiscalStatusSource,
  FiscalStatusState,
  FiscalWizardPrefill,
  FiscalWizardPrefillResolution,
  FiscalWizardStepId,
  isFiscalArea,
  isFiscalWizardStep,
  isDefaultTaxesStepSatisfied,
  isHabilitacionResolution,
  normalizeFiscalStatusBlock,
} from '../interfaces/fiscal-status.interface';
import { FiscalScopeService } from './fiscal-scope.service';
import {
  deriveBalanceGroupRows,
  mappingKeysForOrganization,
} from './data/default-account-mappings.data';
import { mappingCoverage } from '../../domains/store/accounting/account-mappings/account-mapping-plan';
import { salesTaxTypeWhere } from '../../domains/store/taxes/utils/sales-tax-type.util';
import { isNoSalesTaxesApplicable } from './sales-tax-templates.util';
import { FiscalStatusResolverService } from './fiscal-status-resolver.service';
import {
  buildFiscalWizardSequence,
  FISCAL_STATUS_STEP_ORDER,
  REQUIRED_STEPS_BY_FISCAL_AREA,
} from './fiscal-status.wizard-config';

/**
 * Wizard steps that are not data-backed (UI-only gates), excluded when
 * verifying real-data completeness for an area.
 */
const NON_DATA_STEPS: ReadonlySet<FiscalWizardStepId> = new Set<
  FiscalWizardStepId
>(['validation', 'area_selection']);

const FISCAL_AREAS: FiscalArea[] = ['invoicing', 'accounting', 'payroll'];

/** A1 (DT-83): finishing the assistant without any area still blocks. */
export const FINALIZE_WITHOUT_AREAS_MESSAGE =
  'Elige al menos un área para terminar el asistente.';

@Injectable()
export class FiscalStatusService {
  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly resolver: FiscalStatusResolverService,
    private readonly eventEmitter: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  async read(
    organization_id: number,
    store_id?: number | null,
  ): Promise<FiscalStatusReadResult> {
    const client = this.globalPrisma.withoutScope();
    const organization = await client.organizations.findUnique({
      where: { id: organization_id },
      select: { fiscal_scope: true },
    });

    if ((organization?.fiscal_scope ?? 'STORE') === 'STORE' && !store_id) {
      const stores = await client.stores.findMany({
        where: { organization_id, is_active: true },
        select: { id: true, name: true },
        orderBy: { id: 'asc' },
      });
      const store_statuses: FiscalStatusReadResult['store_statuses'] = [];
      for (const store of stores) {
        const status = await this.resolver.getStatusBlock(
          organization_id,
          store.id,
        );
        store_statuses.push({
          store_id: store.id,
          store_name: store.name,
          fiscal_status: status.fiscal_status,
        });
      }
      return {
        organization_id,
        store_id: null,
        fiscal_scope: 'STORE',
        fiscal_status: normalizeFiscalStatusBlock(null),
        store_statuses,
      };
    }

    const resolved = await this.resolver.getStatusBlock(
      organization_id,
      store_id,
    );

    return {
      organization_id,
      store_id: resolved.store_id,
      fiscal_scope: resolved.fiscal_scope,
      fiscal_status: resolved.fiscal_status,
    };
  }

  /**
   * Reads the invoicing fiscal state for a single store directly from
   * `store_settings.settings.fiscal_status.invoicing.state`.
   *
   * Intended for lightweight public/guest paths (ecommerce checkout eligibility)
   * where only `store_id` is known and resolving the organization scope is not
   * required. Bypasses the resolver cache and does not require organization_id.
   *
   * Returns `INACTIVE` when no settings row exists yet.
   */
  async getStoreInvoicingState(
    store_id: number,
  ): Promise<FiscalStatusState> {
    const client = this.globalPrisma.withoutScope();
    const row = await client.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const raw = (row?.settings as any) || {};
    const block = normalizeFiscalStatusBlock(raw.fiscal_status);
    return block.invoicing.state;
  }

  /**
   * Aggregates, in a single read-only pass, all tenant data that the fiscal
   * activation wizard would otherwise ask the user to re-enter. Every source is
   * read defensively: a missing/unresolvable source yields `null` for that
   * field (and the corresponding step is omitted from `satisfied_steps`) so the
   * endpoint tolerates half-configured tenants.
   *
   * Reads are performed directly via the unscoped global client with explicit
   * `organization_id`/`store_id` filters (the same pattern used by
   * {@link checkIrreversibility}) to avoid cross-module coupling and circular
   * dependencies with the scoped domain services.
   */
  async buildWizardPrefill(params: {
    organization_id: number;
    store_id?: number | null;
    selected_areas?: FiscalArea[];
  }): Promise<FiscalWizardPrefill> {
    const client = this.globalPrisma.withoutScope();

    // Resolve scope (fiscal_scope decides whether data is org- or store-bound).
    const resolved = await this.resolver.getStatusBlock(
      params.organization_id,
      params.store_id,
    );
    const organization_id = params.organization_id;
    const store_id = resolved.store_id;
    const fiscal_scope = resolved.fiscal_scope;

    const sources = await this.readWizardSources(
      client,
      organization_id,
      store_id,
      fiscal_scope,
    );
    return this.toWizardPrefill(
      { organization_id, store_id, fiscal_scope },
      sources,
      this.deriveSatisfiedSteps(sources),
    );
  }

  /**
   * QUI-1396 — the wizard prefill and the input of the emission-pending list
   * from ONE read of the sources. The fiscal checklist needs both and used to
   * read everything twice.
   */
  async readChecklistSources(params: {
    organization_id: number;
    store_id?: number | null;
  }) {
    const emission_sources = await this.readEmissionPendingSources(params);
    return {
      prefill: this.toWizardPrefill(
        {
          organization_id: params.organization_id,
          store_id: emission_sources.store_id,
          fiscal_scope: emission_sources.fiscal_scope,
        },
        emission_sources,
        emission_sources.satisfied,
      ),
      emission_sources,
    };
  }

  private toWizardPrefill(
    owner: Pick<
      FiscalWizardPrefill,
      'organization_id' | 'store_id' | 'fiscal_scope'
    >,
    sources: Pick<
      FiscalWizardPrefill,
      | 'legal_data'
      | 'dian_config'
      | 'resolution'
      | 'puc'
      | 'accounting_period'
      | 'default_taxes'
      | 'accounting_mappings'
      | 'initial_inventory'
      | 'payroll_config'
    >,
    satisfied: Set<FiscalWizardStepId>,
  ): FiscalWizardPrefill {
    const { organization_id, store_id, fiscal_scope } = owner;
    return {
      organization_id,
      store_id,
      fiscal_scope,
      legal_data: sources.legal_data,
      dian_config: sources.dian_config,
      resolution: sources.resolution,
      puc: sources.puc,
      accounting_period: sources.accounting_period,
      default_taxes: sources.default_taxes,
      accounting_mappings: sources.accounting_mappings,
      initial_inventory: sources.initial_inventory,
      payroll_config: sources.payroll_config,
      satisfied_steps: FISCAL_STATUS_STEP_ORDER.filter((step) =>
        satisfied.has(step),
      ),
    };
  }

  /**
   * F5-R1 (DT-5): the same wizard sources, plus the internal flags the
   * emission-pending list needs (strict-identity gaps, withholding answer,
   * accounting entity). Read-only; it is the only input of
   * `FiscalEmissionPendingService`, so pending items never recompute what the
   * wizard already reads.
   */
  async readEmissionPendingSources(params: {
    organization_id: number;
    store_id?: number | null;
  }) {
    const client = this.globalPrisma.withoutScope();
    const resolved = await this.resolver.getStatusBlock(
      params.organization_id,
      params.store_id,
    );
    const sources = await this.readWizardSources(
      client,
      params.organization_id,
      resolved.store_id,
      resolved.fiscal_scope,
    );
    return {
      fiscal_scope: resolved.fiscal_scope,
      store_id: resolved.store_id,
      fiscal_status: resolved.fiscal_status,
      satisfied: this.deriveSatisfiedSteps(sources),
      ...sources,
    };
  }

  /**
   * Reads every wizard data source in one read-only pass. Each source is read
   * defensively (a missing/unresolvable source yields `null`), mirroring the
   * tolerance documented on {@link buildWizardPrefill}.
   */
  private async readWizardSources(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    fiscal_scope: 'STORE' | 'ORGANIZATION',
  ): Promise<{
    legal_data: FiscalWizardPrefill['legal_data'];
    /**
     * Internal augmentation produced by `readLegalData` from the SAME
     * `tryResolveTenantFiscalIdentity` call. The strict resolver throws when
     * `legal_name` / `municipality_code` / `department` are missing — those
     * three land here as entries of `MissingFiscalField`. Empty array ⇒
     * the strict resolver would NOT throw, i.e. the identity is complete
     * enough to emit. Kept off the public prefill shape; this is the only
     * consumer (`deriveSatisfiedSteps`).
     */
    legal_data_missing: MissingFiscalField[];
    legal_data_withholding_agent: boolean | null;
    accounting_entity_id: number | null;
    dian_config: FiscalWizardPrefill['dian_config'];
    resolution: FiscalWizardPrefill['resolution'];
    puc: FiscalWizardPrefill['puc'];
    accounting_period: FiscalWizardPrefill['accounting_period'];
    default_taxes: FiscalWizardPrefill['default_taxes'];
    accounting_mappings: FiscalWizardPrefill['accounting_mappings'];
    initial_inventory: FiscalWizardPrefill['initial_inventory'];
    payroll_config: FiscalWizardPrefill['payroll_config'];
  }> {
    // Resolve the fiscal accounting entity ONCE. This is READ-ONLY: it never
    // creates rows and never throws — it returns `null` when the tenant has no
    // fiscal entity yet, so PUC/period reads simply report "not configured".
    // PUC and fiscal periods are owned per accounting entity; counting them by
    // `organization_id` alone reported false positives (org-wide accounts) for
    // a STORE-scoped tenant whose own entity has zero accounts/periods, which
    // made the wizard skip seeding and left activation permanently blocked.
    // See vendix-fiscal-scope.
    //
    // QUI-1396: the reads do not depend on each other (only four need the
    // entity), so they go together, and the settings row is read once.
    const [
      settings,
      dian_config,
      default_taxes,
      [accounting_entity_id, resolution, puc, accounting_period, accounting_mappings],
    ] = await Promise.all([
      this.readScopeSettings(client, organization_id, store_id, fiscal_scope),
      this.readDianConfig(client, organization_id, store_id),
      this.readDefaultTaxes(client, organization_id, store_id),
      this.fiscalScope
        .findFiscalAccountingEntityId({ organization_id, store_id })
        .then((entity_id) =>
          Promise.all([
            entity_id,
            this.readResolution(client, organization_id, store_id, entity_id),
            this.readPuc(client, entity_id),
            this.readAccountingPeriod(client, entity_id),
            this.readAccountingMappings(
              client,
              organization_id,
              fiscal_scope === 'ORGANIZATION' ? null : store_id,
              entity_id,
            ),
          ]),
        ),
    ]);
    const [
      {
        prefill: legal_data,
        missing: legal_data_missing,
        withholding_agent: legal_data_withholding_agent,
      },
      initial_inventory,
      payroll_config,
    ] = await Promise.all([
      this.readLegalData(
        client,
        organization_id,
        store_id,
        fiscal_scope,
        settings,
      ),
      this.readInitialInventory(client, organization_id, settings),
      this.readPayrollConfig(client, settings),
    ]);

    return {
      legal_data,
      // Internal-only augmentation: the strictness flag kept out of the
      // public prefill payload. Populated by `readLegalData` from the SAME
      // `tryResolveTenantFiscalIdentity` call that already powers the
      // prefill, so no extra resolver work is added.
      legal_data_missing,
      legal_data_withholding_agent: legal_data_withholding_agent ?? null,
      accounting_entity_id,
      dian_config,
      resolution,
      puc,
      accounting_period,
      default_taxes,
      accounting_mappings,
      initial_inventory,
      payroll_config,
    };
  }

  /**
   * Pure rule that decides which wizard steps count as *satisfied* (i.e. have
   * real, complete backing data — not merely present). Single source of truth
   * for both {@link buildWizardPrefill} and {@link computeSatisfiedSteps} so the
   * completeness contract cannot diverge between the prefill endpoint and the
   * activation guard.
   */
  private deriveSatisfiedSteps(sources: {
    legal_data: FiscalWizardPrefill['legal_data'];
    legal_data_missing: MissingFiscalField[];
    dian_config: FiscalWizardPrefill['dian_config'];
    resolution: FiscalWizardPrefill['resolution'];
    puc: FiscalWizardPrefill['puc'];
    accounting_period: FiscalWizardPrefill['accounting_period'];
    default_taxes: FiscalWizardPrefill['default_taxes'];
    accounting_mappings: FiscalWizardPrefill['accounting_mappings'];
    initial_inventory: FiscalWizardPrefill['initial_inventory'];
    payroll_config: FiscalWizardPrefill['payroll_config'];
  }): Set<FiscalWizardStepId> {
    const satisfied = new Set<FiscalWizardStepId>();

    // legal_data: requires NIT, DV, the tax regime (explicit guard) AND a
    // complete strict-resolver outcome — i.e. `legal_name`, `municipality_code`
    // and `department` are all present. The strict resolver throws on emission
    // when any of those three is missing; without this mirror, the activation
    // guard would mark the step satisfied and let the wizard finalize, only to
    // have the next DIAN emission throw on `municipality_code` / `department`
    // (those were the missing fields causing the prod defect — the prefill
    // had passed with `nit + nit_dv + tax_regime` only). `legal_data_missing`
    // is reused from the SAME `tryResolveTenantFiscalIdentity` call that
    // produced the prefill, so no extra resolver work is added.
    if (
      sources.legal_data &&
      sources.legal_data.nit &&
      sources.legal_data.nit_dv &&
      sources.legal_data.fiscal_regime &&
      sources.legal_data_missing.length === 0
    ) {
      satisfied.add('legal_data');
    }

    // dian_config: el estado REAL de habilitación es la única fuente de verdad.
    // El paso solo cuenta como satisfecho cuando la config de factura de venta
    // tiene certificado vigente (no vencido; `has_certificate` deriva de
    // `certificate_s3_key`) Y ya está en producción y habilitada
    // (`environment === 'production'` y `enablement_status === 'enabled'`).
    // Así `fiscal_status.invoicing.state` solo puede pasar a ACTIVE cuando el
    // estado real de `dian_configurations` lo respalda; el asistente fiscal ya
    // no es una segunda fuente de verdad.
    if (
      sources.dian_config &&
      sources.dian_config.has_certificate &&
      sources.dian_config.certificate_expiry &&
      new Date(sources.dian_config.certificate_expiry).getTime() > Date.now() &&
      sources.dian_config.environment === 'production' &&
      sources.dian_config.enablement_status === 'enabled'
    ) {
      satisfied.add('dian_config');
    }

    if (sources.puc && sources.puc.exists) {
      satisfied.add('puc');
    }

    if (sources.accounting_period) {
      satisfied.add('accounting_period');
    }

    // At least one sales-tax category, or no sales tax applies to the fiscal
    // entity (H1, impuestos-venta). Shared with the checklist and the
    // emission-pending list.
    if (isDefaultTaxesStepSatisfied(sources.default_taxes)) {
      satisfied.add('default_taxes');
    }

    // r5 H1 — `complete` (see readAccountingMappings), never a row count:
    // the defaults live in code (D4) and are not seeded.
    if (sources.accounting_mappings?.complete) {
      satisfied.add('accounting_mappings');
    }

    // initial_inventory: satisfied SOLELY by the scope-aware
    // `costing_configured` signal (the costing method the wizard step persists
    // per fiscal scope in settings). The legacy org-wide `configured` flag
    // (an `inventory_transactions` count) is NOT scope-safe —
    // `inventory_transactions` has no store column — so it is kept purely
    // informative in the prefill payload and must NOT drive satisfaction on
    // its own, or a sibling store could falsely satisfy the step org-wide.
    if (sources.initial_inventory) {
      if (sources.initial_inventory.costing_configured === true) {
        satisfied.add('initial_inventory');
      }
    }

    // payroll_config: prefer `has_minimal` (the payroll.minimal block the
    // wizard's payroll step persists) and fall back to the legacy
    // `enabled` flag for tenants that explicitly set it. Either signal
    // means the step is done.
    if (sources.payroll_config) {
      if (
        sources.payroll_config.has_minimal === true ||
        sources.payroll_config.enabled === true
      ) {
        satisfied.add('payroll_config');
      }
    }

    return satisfied;
  }

  /**
   * Computes the set of *satisfied* (data-complete) wizard steps for a tenant.
   * Resolves the same scope/sources as {@link buildWizardPrefill} and applies
   * the shared {@link deriveSatisfiedSteps} rule. Used by
   * {@link finalizeActivation} to reject activating areas with incomplete data.
   */
  private async computeSatisfiedSteps(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    fiscal_scope: 'STORE' | 'ORGANIZATION',
  ): Promise<Set<FiscalWizardStepId>> {
    const sources = await this.readWizardSources(
      client,
      organization_id,
      store_id,
      fiscal_scope,
    );
    return this.deriveSatisfiedSteps(sources);
  }

  /**
   * Settings JSON of the fiscal owner: `organization_settings` when
   * fiscal_scope is ORGANIZATION, `store_settings` (by store_id) when STORE.
   */
  private async readScopeSettings(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    fiscal_scope: 'STORE' | 'ORGANIZATION',
  ): Promise<any> {
    const row =
      fiscal_scope === 'ORGANIZATION'
        ? await client.organization_settings.findUnique({
            where: { organization_id },
            select: { settings: true },
          })
        : store_id
          ? await client.store_settings.findUnique({
              where: { store_id },
              select: { settings: true },
            })
          : null;
    return (row?.settings as any) || {};
  }

  private async readLegalData(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    fiscal_scope: 'STORE' | 'ORGANIZATION',
    settings: any,
  ): Promise<{
    prefill: FiscalWizardPrefill['legal_data'];
    missing: MissingFiscalField[];
    /** F5-R10: `fiscal_data.is_withholding_agent`, `null` while unanswered. */
    withholding_agent?: boolean | null;
  }> {
    const [organization, dian, address, store] = await Promise.all([
      client.organizations.findUnique({
        where: { id: organization_id },
        select: { id: true, legal_name: true, tax_id: true, ciiu_code: true },
      }),
      // Fiscal NIT/DV are owned by DIAN configuration (per accounting entity).
      client.dian_configurations.findFirst({
        where: this.tenantWhere(organization_id, store_id),
        orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
        select: { nit: true, nit_dv: true, nit_type: true },
      }),
      // Fiscal address: prefer a store address when scoped to a store, else org.
      client.addresses.findFirst({
        where: store_id
          ? { store_id }
          : { organization_id, store_id: null },
        orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
        select: {
          address_line1: true,
          address_line2: true,
          city: true,
          state_province: true,
          country_code: true,
          postal_code: true,
        },
      }),
      // Column fallback of the CIIU; the organization's comes in its own row.
      fiscal_scope !== 'ORGANIZATION' && store_id
        ? client.stores.findUnique({
            where: { id: store_id },
            select: { ciiu_code: true },
          })
        : null,
    ]);
    if (!organization) {
      // No organization row ⇒ the strict resolver would throw on `legal_name`,
      // so the activation guard MUST see a non-empty `missing` for it to not
      // satisfy the step. Empty `missing` would falsely mark the step complete.
      return { prefill: null, missing: ['legal_name'] };
    }

    // Fiscal data (regime, CIIU, responsibilities, person type) lives in the
    // settings JSON of the fiscal owner (`readScopeSettings`).
    const fiscalData =
      settings.fiscal_data && typeof settings.fiscal_data === 'object'
        ? (settings.fiscal_data as Record<string, unknown>)
        : null;

    const fiscal_regime =
      typeof fiscalData?.tax_regime === 'string' ? fiscalData.tax_regime : null;
    // C7d (r1 H6): el CIIU del dueño fiscal con la regla única (`resolveCiiu`):
    // JSON `ciiu` > `ciiu_code` > columna > legado `ica.ciiu_code`.
    const ciiuColumn =
      fiscal_scope === 'ORGANIZATION'
        ? organization.ciiu_code
        : store_id
          ? store?.ciiu_code
          : null;
    const ciiu = resolveCiiu({
      fiscal_data: fiscalData,
      ciiu_code: ciiuColumn,
      ica_ciiu_code: settings.ica?.ciiu_code,
    });
    const tax_responsibilities =
      Array.isArray(fiscalData?.tax_responsibilities) &&
      fiscalData.tax_responsibilities.every(
        (item: unknown) => typeof item === 'string',
      )
        ? (fiscalData.tax_responsibilities as string[])
        : null;
    // tax_scheme is the DIAN issuer code (O-13/O-15/R-99-PN…), distinct from
    // person_type (NATURAL/JURIDICA). Read it directly; null until the
    // provider-wiring follow-up captures/consumes it.
    const tax_scheme =
      typeof fiscalData?.tax_scheme === 'string' ? fiscalData.tax_scheme : null;

    // Identidad resuelta por el resolvedor único — la ÚNICA fuente — en su
    // variante PERMISIVA, y esto no es negociable aquí: el checklist existe para
    // decirle al tenant QUÉ le falta. Con el resolvedor estricto, un tenant con
    // identidad incompleta recibía un error en lugar de la lista de huecos, y no
    // podía cargar sus datos fiscales porque leerlos lanzaba — huevo y gallina.
    // Ver la nota de asimetría lectura/emisión en `fiscal-identity.helper.ts`.
    //
    // `nit_type` no vive en el contrato ancho del resolvedor porque es un
    // detalle del campo `nit_type` del formulario, no de la identidad derivada.
    // El NIT inicial del resolvedor viene del JSON (fuente única) o de
    // `dian_configurations` — nunca de la columna `organizations.tax_id`,
    // que puede estar vacía o rancia.
    const { identity, missing } = tryResolveTenantFiscalIdentity({
      nit: dian?.nit ?? '',
      fiscal_data: fiscalData ?? null,
      organization: {
        legal_name: organization.legal_name,
      },
    });
    const legal_name = identity.legal_name;
    const tax_id = identity.nit;
    const nit = dian?.nit ?? identity.nit;
    const nit_dv = identity.nit_dv;
    const nit_type =
      (dian?.nit_type ? String(dian.nit_type) : null) ??
      (typeof fiscalData?.nit_type === 'string' ? fiscalData.nit_type : null) ??
      null;
    const person_type =
      typeof fiscalData?.person_type === 'string'
        ? fiscalData.person_type
        : null;

    return {
      prefill: {
        organization_id,
        legal_name,
        tax_id,
        nit,
        nit_dv,
        nit_type,
        person_type,
        fiscal_address: address
          ? {
              address_line1: address.address_line1 ?? null,
              address_line2: address.address_line2 ?? null,
              city: address.city ?? null,
              state: address.state_province ?? null,
              country: address.country_code ?? null,
              postal_code: address.postal_code ?? null,
            }
          : null,
        fiscal_regime,
        ciiu,
        tax_responsibilities,
        tax_scheme,
      },
      // Reuse the SAME resolver call that already powers `legal_name`/NIT/DV
      // resolution. The strict `resolveTenantFiscalIdentity` throws when ANY
      // of `legal_name`/`municipality_code`/`department` is missing — and the
      // activation guard must mirror that contract or it happily marks the
      // step satisfied and lets the wizard finalize, only to have the next
      // DIAN emission throw. Empty array ⇒ strict resolver would not throw.
      missing,
      withholding_agent:
        typeof fiscalData?.is_withholding_agent === 'boolean'
          ? fiscalData.is_withholding_agent
          : null,
    };
  }

  private async readDianConfig(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
  ): Promise<FiscalWizardPrefill['dian_config']> {
    // Lee primero la config de FACTURA DE VENTA (`invoicing`); si no hay,
    // cae a la consulta previa (cualquier tipo) por compatibilidad.
    const tenant_where = this.tenantWhere(organization_id, store_id);
    const query_args = {
      where: tenant_where,
      orderBy: [{ is_default: 'desc' as const }, { id: 'asc' as const }],
      select: {
        id: true,
        name: true,
        nit: true,
        nit_type: true,
        nit_dv: true,
        environment: true,
        operation_mode: true,
        enablement_status: true,
        configuration_type: true,
        is_default: true,
        certificate_s3_key: true,
        certificate_expiry: true,
        certificate_fingerprint: true,
        software_id: true,
        test_set_id: true,
        software_pin_encrypted: true,
        // QUI-679 review fix #5: persisted pointer to the sibling row this
        // config inherited its cert from. NULL means the cert was uploaded
        // directly into THIS row. Nullable self-FK (migración
        // `20260813140000_dian_config_inherited_from`).
        inherited_from_dian_configuration_id: true,
      },
    };
    const config =
      (await client.dian_configurations.findFirst({
        ...query_args,
        where: { ...tenant_where, configuration_type: 'invoicing' },
      })) ?? (await client.dian_configurations.findFirst(query_args));
    if (!config) return null;

    // QUI-679 review fix #5: el banner "este cert viene de tu habilitación
    // de facturación" depende de dos campos en la respuesta del prefill
    // (`inherited_certificate` + `inherited_from`). Antes no existían: el
    // wizard step (`loadInitial()`) reseteaba la señal a `null` y el
    // banner desaparecía apenas el usuario re-abría el wizard.
    //
    // La fuente de verdad es la nueva columna `inherited_from_dian_configuration_id`.
    // Si está poblada Y el cert sigue siendo el mismo (fingerprint match, que
    // descarta el caso "se rotó el cert y la columna quedó en una fuente
    // huérfana"), la fila ES heredada.
    //
    // Si la columna es NULL pero la fila tiene cert, el cert se subió
    // directamente — es el caso histórico y el caso de la fila fuente.
    let inherited_certificate = false;
    let inherited_from: {
      id: number;
      configuration_type: string;
      certificate_expiry: string | null;
    } | null = null;

    if (config.certificate_s3_key && config.inherited_from_dian_configuration_id) {
      const source = await client.dian_configurations.findUnique({
        where: { id: config.inherited_from_dian_configuration_id },
        select: {
          id: true,
          configuration_type: true,
          certificate_expiry: true,
          certificate_fingerprint: true,
        },
      });
      // Fingerprint match: confirma que la fila fuente sigue siendo la
      // dueña real del cert. Una rotación deja el `inherited_from_*` viejo
      // apuntando a una fila que ya no es la fuente (la heredera pasó a
      // tener su propio cert) y entonces NO mostramos el banner.
      if (source && source.certificate_fingerprint === config.certificate_fingerprint) {
        inherited_certificate = true;
        inherited_from = {
          id: source.id,
          configuration_type: String(source.configuration_type),
          certificate_expiry: source.certificate_expiry
            ? source.certificate_expiry.toISOString()
            : null,
        };
      }
    }

    return {
      id: config.id,
      name: config.name,
      nit: config.nit,
      nit_type: String(config.nit_type),
      nit_dv: config.nit_dv ?? null,
      environment: String(config.environment),
      operation_mode: String(config.operation_mode),
      enablement_status: String(config.enablement_status),
      configuration_type: String(config.configuration_type),
      is_default: config.is_default,
      has_certificate: Boolean(config.certificate_s3_key),
      certificate_expiry: config.certificate_expiry
        ? config.certificate_expiry.toISOString()
        : null,
      // Portal identifiers travel verbatim; the PIN never leaves the backend.
      software_id: config.software_id || null,
      test_set_id: config.test_set_id ?? null,
      has_software_pin: Boolean(config.software_pin_encrypted),
      inherited_certificate,
      inherited_from,
    };
  }

  /**
   * Reads the active numbering resolution for the fiscal entity. Prefers a
   * store-scoped row, falling back to the accounting entity, so both
   * fiscal_scope=STORE and fiscal_scope=ORGANIZATION resolve a value.
   *
   * Without a resolution the DIAN test set cannot run (it needs prefix, range
   * and technical key to build the UBL InvoiceControl block), so the wizard
   * surfaces it as prefill instead of silently dropping what the user typed.
   */
  private async readResolution(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    accounting_entity_id: number | null,
  ): Promise<FiscalWizardPrefillResolution | null> {
    const where: Record<string, unknown> = { is_active: true };
    if (store_id !== null) {
      where.store_id = store_id;
    } else if (accounting_entity_id) {
      where.accounting_entity_id = accounting_entity_id;
    } else {
      where.organization_id = organization_id;
    }

    const resolution = await client.invoice_resolutions.findFirst({
      where,
      orderBy: [{ id: 'desc' }],
      select: {
        id: true,
        document_type: true,
        resolution_number: true,
        resolution_date: true,
        prefix: true,
        range_from: true,
        range_to: true,
        current_number: true,
        valid_from: true,
        valid_to: true,
        technical_key: true,
      },
    });
    if (!resolution) return null;

    return {
      id: resolution.id,
      document_type: String(resolution.document_type),
      resolution_number: resolution.resolution_number,
      resolution_date: resolution.resolution_date.toISOString(),
      prefix: resolution.prefix,
      range_from: resolution.range_from,
      range_to: resolution.range_to,
      current_number: resolution.current_number,
      valid_from: resolution.valid_from.toISOString(),
      valid_to: resolution.valid_to.toISOString(),
      // Sólo la PRESENCIA y la longitud. Ver `FiscalWizardPrefillResolution`:
      // este prefill viaja al navegador y la ClTec es el secreto que hashea el
      // CUFE de todas las facturas de esta resolución.
      technical_key_set: (resolution.technical_key ?? '').trim().length > 0,
      technical_key_length: (resolution.technical_key ?? '').trim().length,
      is_habilitacion_range: isHabilitacionResolution(resolution.prefix),
    };
  }

  private async readPuc(
    client: Prisma.TransactionClient,
    accounting_entity_id: number | null,
  ): Promise<FiscalWizardPrefill['puc']> {
    // Scope the PUC count by the tenant's own accounting entity. Without an
    // entity there is no chart of accounts to speak of → not configured.
    if (accounting_entity_id == null) {
      return { exists: false, total_accounts: 0, postable_accounts: 0 };
    }
    const [total_accounts, postable_accounts] = await Promise.all([
      client.chart_of_accounts.count({ where: { accounting_entity_id } }),
      client.chart_of_accounts.count({
        where: { accounting_entity_id, accepts_entries: true },
      }),
    ]);
    return {
      exists: total_accounts > 0,
      total_accounts,
      postable_accounts,
    };
  }

  private async readAccountingPeriod(
    client: Prisma.TransactionClient,
    accounting_entity_id: number | null,
  ): Promise<FiscalWizardPrefill['accounting_period']> {
    // Fiscal periods are owned per accounting entity (the column exists on
    // `fiscal_periods`). Without a resolved entity the period is not
    // configured for this tenant's fiscal scope.
    if (accounting_entity_id == null) return null;
    const period = await client.fiscal_periods.findFirst({
      where: { accounting_entity_id, status: 'open' },
      orderBy: { start_date: 'desc' },
      select: {
        id: true,
        name: true,
        start_date: true,
        end_date: true,
        status: true,
      },
    });
    if (!period) return null;
    return {
      id: period.id,
      name: period.name,
      start_date: period.start_date.toISOString(),
      end_date: period.end_date.toISOString(),
      status: String(period.status),
    };
  }

  private async readDefaultTaxes(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
  ): Promise<FiscalWizardPrefill['default_taxes']> {
    const categories = await client.tax_categories.findMany({
      // A4 (impuestos-venta): legacy withholding categories are not sales
      // taxes; they must not mark the «Impuestos de venta» step as done.
      where: store_id
        ? { store_id, AND: [salesTaxTypeWhere()] }
        : { organization_id, store_id: null, AND: [salesTaxTypeWhere()] },
      select: {
        id: true,
        name: true,
        tax_type: true,
        _count: { select: { tax_rates: true } },
        // Primary (representative) rate: first by priority, then id. Used to
        // expose the real percentage so the wizard can prefill the value
        // instead of only showing the rate count.
        tax_rates: {
          select: { rate: true },
          orderBy: [{ priority: 'asc' }, { id: 'asc' }],
          take: 1,
        },
      },
    });

    const mapped = categories.map(
      (category: {
        id: number;
        name: string;
        tax_type: string | null;
        _count: { tax_rates: number };
        tax_rates: Array<{ rate: unknown }>;
      }) => ({
        id: category.id,
        name: category.name,
        rates: category._count.tax_rates,
        rate:
          category.tax_rates.length > 0
            ? Number(category.tax_rates[0].rate)
            : null,
        tax_type: category.tax_type ? String(category.tax_type) : null,
      }),
    );
    // H1 (impuestos-venta): with no sales-tax category, the step can still be
    // satisfied when the seeder recorded that nothing applies and a live
    // re-resolution confirms it. Same target choice as the query above.
    const no_sales_taxes_applicable =
      mapped.length === 0
        ? await isNoSalesTaxesApplicable(client, {
            store_id: store_id ?? null,
            organization_id: store_id ? null : organization_id,
          })
        : false;

    return {
      total_categories: mapped.length,
      no_sales_taxes_applicable,
      total_rates: mapped.reduce(
        (sum: number, category: { rates: number }) => sum + category.rates,
        0,
      ),
      categories: mapped,
    };
  }

  /**
   * r5 H1 / r8 H8 — the mappings step is complete when every mapping key
   * resolves to a real account of the entity's plan with the same decision
   * the posting engine applies (`mappingCoverage`): the system defaults live
   * in code (D4) and are not seeded, so a new organization with the Vendix
   * PUC is complete without rows. Saved rows no longer complete it by
   * themselves: one row cannot hide 40 concepts going to «Partidas por
   * Clasificar» (`suspense_keys`). Rows are read like the engine does
   * (`AccountMappingService.getMappingRow`): ONE scope, the store's rows for
   * fiscal STORE (`store_id`) or the organization's rows for fiscal
   * ORGANIZATION (`store_id` null), then the system default. A row of the
   * other scope is never read.
   */
  private async readAccountingMappings(
    client: Prisma.TransactionClient,
    organization_id: number,
    store_id: number | null,
    accounting_entity_id: number | null,
  ): Promise<FiscalWizardPrefill['accounting_mappings']> {
    const [mappings, organization]: [
      Array<{
        mapping_key: string;
        origin: string | null;
        account?: { code: string } | null;
      }>,
      { is_platform: boolean } | null,
    ] = await Promise.all([
      client.accounting_account_mappings.findMany({
        where: {
          organization_id,
          store_id: store_id ?? null,
          is_active: true,
        },
        select: {
          mapping_key: true,
          origin: true,
          account: { select: { code: true } },
        },
      }),
      // L11: the platform's own `saas_*` keys only count for the platform org.
      client.organizations.findUnique({
        where: { id: organization_id },
        select: { is_platform: true },
      }),
    ]);
    const is_platform = organization?.is_platform === true;
    // Balance groups (receivables, payables): members take the canonical
    // key's row exactly as `AccountMappingService.getMappingRow` does.
    const { suspense_keys } = await mappingCoverage(
      client,
      organization_id,
      accounting_entity_id,
      deriveBalanceGroupRows(
        mappings.flatMap((m) =>
          m.account?.code
            ? [
                {
                  mapping_key: m.mapping_key,
                  code: m.account.code,
                  origin: m.origin === 'system' ? ('system' as const) : ('user' as const),
                },
              ]
            : [],
        ),
      ),
      is_platform,
    );
    // QUI-1236: the counters use the same keys the coverage requires, so rows
    // of hidden or platform-only keys never add to them.
    const counted_keys = new Set(mappingKeysForOrganization(is_platform));
    const mapped_keys = mappings
      .map((mapping) => mapping.mapping_key)
      .filter((key) => counted_keys.has(key));
    return {
      total: mapped_keys.length,
      mapped_keys,
      suspense_keys,
      complete: accounting_entity_id != null && suspense_keys.length === 0,
    };
  }

  private async readInitialInventory(
    client: Prisma.TransactionClient,
    organization_id: number,
    settings: any,
  ): Promise<FiscalWizardPrefill['initial_inventory']> {
    const initial_transactions = await client.inventory_transactions.count({
      where: { organization_id, type: 'initial' },
    });

    // Costing method lives in the settings JSON of the fiscal owner
    // (`readScopeSettings`). Returns the raw settings value
    // (`weighted_average`/`cpp`/`fifo`) so the frontend maps it to its enum.
    const inventory =
      settings.inventory && typeof settings.inventory === 'object'
        ? (settings.inventory as Record<string, unknown>)
        : null;
    const costing_method =
      typeof inventory?.costing_method === 'string'
        ? inventory.costing_method
        : null;

    // The wizard's initial-inventory step only persists the costing method
    // — it does not create `inventory_transactions` rows (that requires at
    // least one product, which is a separate flow). The activation guard
    // must therefore consider the step complete when the costing method is
    // set, otherwise the wizard would reject the activation forever.
    const costing_configured = costing_method !== null;

    return {
      configured: initial_transactions > 0,
      initial_transactions,
      costing_method,
      costing_configured,
    };
  }

  private async readPayrollConfig(
    client: Prisma.TransactionClient,
    settings: any,
  ): Promise<FiscalWizardPrefill['payroll_config']> {
    const payroll = settings.payroll;
    if (!payroll || typeof payroll !== 'object') {
      return null;
    }

    const defaults = await client.payroll_system_defaults.findFirst({
      where: { is_published: true },
      orderBy: { year: 'desc' },
      select: { year: true },
    });

    // The wizard's payroll step persists `settings.payroll.minimal` (payment
    // frequency + parafiscales) via PUT /payroll/settings — NOT `enabled`.
    // The activation guard must therefore trust `has_minimal` (a `minimal`
    // block with a real `payment_frequency`) instead of the legacy
    // `enabled` flag, or the wizard will reject the activation even after
    // the user picked every required value.
    const minimal =
      payroll.minimal && typeof payroll.minimal === 'object'
        ? (payroll.minimal as Record<string, unknown>)
        : null;
    const minimalFrequency =
      typeof minimal?.payment_frequency === 'string'
        ? minimal.payment_frequency
        : null;
    const has_minimal = minimalFrequency !== null;

    return {
      enabled: payroll.enabled === true,
      config: payroll as Record<string, unknown>,
      defaults_year: defaults?.year ?? null,
      has_minimal,
    };
  }

  private tenantWhere(
    organization_id: number,
    store_id: number | null,
  ): Record<string, unknown> {
    const where: Record<string, unknown> = { organization_id };
    if (store_id) {
      where.store_id = store_id;
    }
    return where;
  }

  async startWizard(params: {
    organization_id: number;
    store_id?: number | null;
    selected_areas: FiscalArea[];
    changed_by_user_id?: number | null;
  }) {
    const selectedAreas = this.normalizeAreas(params.selected_areas);
    if (selectedAreas.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_STATUS_WIZARD_STEP_INVALID,
        'Elige al menos un área fiscal (por ejemplo facturación electrónica) para continuar.',
      );
    }
    const sequence = buildFiscalWizardSequence(selectedAreas);
    const now = new Date().toISOString();

    return this.mutate(
      params.organization_id,
      params.store_id,
      'manual',
      params.changed_by_user_id,
      async (block) => {
        for (const area of selectedAreas) {
          if (block[area].state === 'LOCKED') {
            throw new VendixHttpException(
              ErrorCodes.FISCAL_STATUS_LOCKED,
              `Fiscal area ${area} is locked`,
            );
          }
          block[area] = {
            ...block[area],
            state: 'WIP',
            wizard: {
              selected_areas: selectedAreas,
              step_sequence: sequence,
              current_step: sequence[1] ?? sequence[0] ?? null,
              completed_steps: ['area_selection'],
              step_refs: {
                area_selection: {
                  selected_areas: selectedAreas,
                  completed_at: now,
                },
              },
              step_data: {},
              started_at: block[area].wizard.started_at ?? now,
              updated_at: now,
            },
            updated_at: now,
          };
        }
        return block;
      },
    );
  }

  async markStepCompleted(params: {
    organization_id: number;
    store_id?: number | null;
    step: FiscalWizardStepId;
    ref?: Record<string, unknown>;
    changed_by_user_id?: number | null;
  }) {
    if (!isFiscalWizardStep(params.step)) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_STATUS_WIZARD_STEP_INVALID,
        `Invalid fiscal wizard step: ${String(params.step)}`,
      );
    }
    const now = new Date().toISOString();

    return this.mutate(
      params.organization_id,
      params.store_id,
      'wizard',
      params.changed_by_user_id,
      async (block) => {
        const areas = this.getWizardAreas(block);
        if (areas.length === 0) {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_STATUS_INVALID_TRANSITION,
            'No fiscal wizard is in progress',
          );
        }

        for (const area of areas) {
          const wizard = block[area].wizard;
          if (!wizard.step_sequence.includes(params.step)) {
            throw new VendixHttpException(
              ErrorCodes.FISCAL_STATUS_WIZARD_STEP_INVALID,
              `Step ${params.step} is not part of this wizard`,
            );
          }

          const completed = new Set(wizard.completed_steps);
          completed.add(params.step);
          const completed_steps = wizard.step_sequence.filter((step) =>
            completed.has(step),
          );
          const current_step =
            wizard.step_sequence.find((step) => !completed.has(step)) ?? null;

          block[area] = {
            ...block[area],
            wizard: {
              ...wizard,
              completed_steps,
              current_step,
              step_refs: {
                ...wizard.step_refs,
                [params.step]: {
                  ...(params.ref ?? {}),
                  completed_at: now,
                },
              },
              updated_at: now,
            },
            updated_at: now,
          };
        }
        return block;
      },
    );
  }

  async finalizeActivation(params: {
    organization_id: number;
    store_id?: number | null;
    selected_areas?: FiscalArea[];
    changed_by_user_id?: number | null;
  }) {
    const now = new Date().toISOString();

    // F5-R3 (Q6 = A): missing steps no longer reject the activation. They are
    // computed BEFORE mutating only to flag the areas that end up ACTIVE with
    // pending items (`activated_with_pending`), which is what holds electronic
    // emission until they are completed (F5-R8). LOCKED areas are skipped
    // (legacy continuity, see below).
    const client = this.globalPrisma.withoutScope();
    const resolved = await this.resolver.getStatusBlock(
      params.organization_id,
      params.store_id,
    );
    const targetAreas = params.selected_areas?.length
      ? this.normalizeAreas(params.selected_areas)
      : this.getWizardAreas(resolved.fiscal_status);
    if (targetAreas.length === 0) {
      // A1 (DT-83): one of the three validations that still block.
      throw new VendixHttpException(
        ErrorCodes.FISCAL_STATUS_INVALID_TRANSITION,
        FINALIZE_WITHOUT_AREAS_MESSAGE,
      );
    }

    const satisfied = await this.computeSatisfiedSteps(
      client,
      params.organization_id,
      resolved.store_id,
      resolved.fiscal_scope,
    );

    const missing_steps: Record<string, string[]> = {};
    for (const area of targetAreas) {
      if (resolved.fiscal_status[area].state === 'LOCKED') continue;
      const required = REQUIRED_STEPS_BY_FISCAL_AREA[area].filter(
        (step) => !NON_DATA_STEPS.has(step),
      );
      const missing = required.filter((step) => !satisfied.has(step));
      if (missing.length > 0) {
        missing_steps[area] = missing;
      }
    }

    const result = await this.mutate(
      params.organization_id,
      params.store_id,
      'manual',
      params.changed_by_user_id,
      async (block) => {
        const areas = params.selected_areas?.length
          ? this.normalizeAreas(params.selected_areas)
          : this.getWizardAreas(block);
        if (areas.length === 0) {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_STATUS_INVALID_TRANSITION,
            FINALIZE_WITHOUT_AREAS_MESSAGE,
          );
        }

        for (const area of areas) {
          if (block[area].state === 'LOCKED') continue;
          if (block[area].state !== 'WIP' && block[area].state !== 'INACTIVE') {
            throw new VendixHttpException(
              ErrorCodes.FISCAL_STATUS_INVALID_TRANSITION,
              `Fiscal area ${area} cannot be finalized from ${block[area].state}`,
            );
          }
          block[area] = {
            ...block[area],
            state: 'ACTIVE',
            activated_at: block[area].activated_at ?? now,
            activated_with_pending: Boolean(missing_steps[area]),
            updated_at: now,
            wizard: {
              ...block[area].wizard,
              current_step: null,
              completed_steps: block[area].wizard.step_sequence,
              updated_at: now,
            },
          };
        }
        return block;
      },
    );
    return {
      ...result,
      areas: targetAreas,
      missing_steps,
    };
  }

  async attemptDeactivation(params: {
    organization_id: number;
    store_id?: number | null;
    area: FiscalArea;
    changed_by_user_id?: number | null;
  }) {
    if (!isFiscalArea(params.area)) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_STATUS_INVALID_TRANSITION,
        'Invalid fiscal area',
      );
    }

    const irreversibility = await this.checkIrreversibility(params);
    if (irreversibility.locked) {
      await this.lock({
        ...params,
        reasons: irreversibility.reasons,
        source: 'event',
      });
      throw new VendixHttpException(
        ErrorCodes.FISCAL_STATUS_DEACTIVATION_BLOCKED,
        'Fiscal status cannot be deactivated because fiscal records already exist',
        irreversibility,
      );
    }

    const now = new Date().toISOString();
    return this.mutate(
      params.organization_id,
      params.store_id,
      'manual',
      params.changed_by_user_id,
      async (block) => {
        if (block[params.area].state === 'LOCKED') {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_STATUS_LOCKED,
            'Fiscal status is locked',
          );
        }
        block[params.area] = {
          ...block[params.area],
          state: 'INACTIVE',
          updated_at: now,
          wizard: {
            ...block[params.area].wizard,
            current_step: null,
            updated_at: now,
          },
        };
        return block;
      },
    );
  }

  async checkIrreversibility(params: {
    organization_id: number;
    store_id?: number | null;
    area?: FiscalArea;
  }): Promise<{ locked: boolean; reasons: string[] }> {
    const areas = params.area ? [params.area] : FISCAL_AREAS;
    const client = this.globalPrisma.withoutScope();
    const whereTenant: { organization_id: number; store_id?: number } = {
      organization_id: params.organization_id,
    };
    if (params.store_id) {
      whereTenant.store_id = params.store_id;
    }
    const reasons: string[] = [];

    if (areas.includes('invoicing')) {
      const acceptedInvoices = await client.invoices.count({
        where: {
          ...whereTenant,
          OR: [
            { status: 'accepted' },
            { accepted_at: { not: null } },
            { cufe: { not: null } },
          ],
        },
      });
      if (acceptedInvoices > 0) {
        reasons.push('accepted_invoice_with_cufe');
      }
    }

    if (areas.includes('accounting')) {
      const postedEntries = await client.accounting_entries.count({
        where: { ...whereTenant, status: 'posted' },
      });
      if (postedEntries > 0) {
        reasons.push('posted_accounting_entry');
      }
    }

    if (areas.includes('payroll')) {
      const settledPayroll = await client.payroll_runs.count({
        where: {
          ...whereTenant,
          status: { in: ['accepted', 'paid'] },
        },
      });
      if (settledPayroll > 0) {
        reasons.push('settled_payroll_run');
      }
    }

    return { locked: reasons.length > 0, reasons };
  }

  async lock(params: {
    organization_id: number;
    store_id?: number | null;
    area: FiscalArea;
    reasons: string[];
    source?: FiscalStatusSource;
    changed_by_user_id?: number | null;
  }) {
    const now = new Date().toISOString();
    return this.mutate(
      params.organization_id,
      params.store_id,
      params.source ?? 'event',
      params.changed_by_user_id,
      async (block) => {
        block[params.area] = {
          ...block[params.area],
          state: 'LOCKED',
          locked_reasons: Array.from(
            new Set([...block[params.area].locked_reasons, ...params.reasons]),
          ),
          locked_at: block[params.area].locked_at ?? now,
          updated_at: now,
        };
        return block;
      },
    );
  }

  async applyDetectorSignals(params: {
    organization_id: number;
    store_id?: number | null;
    signals: FiscalDetectorSignals;
  }) {
    const now = new Date().toISOString();
    return this.mutate(
      params.organization_id,
      params.store_id,
      'detector',
      null,
      async (block) => {
        const score = this.scoreSignals(params.signals);
        const signals = {
          ...params.signals,
          score,
          evaluated_at: now,
        };

        for (const area of FISCAL_AREAS) {
          block[area] = {
            ...block[area],
            detector_signals: signals,
            updated_at: now,
          };
        }
        return block;
      },
    );
  }

  private async mutate(
    organization_id: number,
    store_id: number | null | undefined,
    source: FiscalStatusSource,
    changed_by_user_id: number | null | undefined,
    mutator: (block: FiscalStatusBlock) => Promise<FiscalStatusBlock>,
  ) {
    let before: FiscalStatusBlock | null = null;
    let after: FiscalStatusBlock | null = null;
    const result = await this.resolver.writeStatusBlock(
      organization_id,
      store_id,
      async (block) => {
        before = this.cloneBlock(block);
        after = normalizeFiscalStatusBlock(await mutator(block));
        return after;
      },
    );

    if (before && after) {
      await this.writeAuditRows({
        organization_id,
        store_id: result.store_id,
        source,
        changed_by_user_id: changed_by_user_id ?? null,
        before,
        after,
      });
      this.eventEmitter.emit('fiscal_status.changed', {
        organization_id,
        store_id: result.store_id,
        source,
        before,
        after,
      });
    }

    return result;
  }

  private async writeAuditRows(params: {
    organization_id: number;
    store_id: number | null;
    source: FiscalStatusSource;
    changed_by_user_id: number | null;
    before: FiscalStatusBlock;
    after: FiscalStatusBlock;
  }): Promise<void> {
    const client = this.globalPrisma.withoutScope();
    for (const area of FISCAL_AREAS) {
      if (
        JSON.stringify(params.before[area]) ===
        JSON.stringify(params.after[area])
      ) {
        continue;
      }
      await client.fiscal_status_audit_log.create({
        data: {
          organization_id: params.organization_id,
          store_id: params.store_id,
          feature: area,
          from_state: params.before[area].state,
          to_state: params.after[area].state,
          source: params.source,
          before_json: params.before[area] as unknown as Prisma.InputJsonValue,
          after_json: params.after[area] as unknown as Prisma.InputJsonValue,
          changed_by_user_id: params.changed_by_user_id,
        },
      });
    }
  }

  private getWizardAreas(block: FiscalStatusBlock): FiscalArea[] {
    const areas = new Set<FiscalArea>();
    for (const area of FISCAL_AREAS) {
      if (block[area].state === 'WIP') {
        const selected = block[area].wizard.selected_areas.filter(isFiscalArea);
        if (selected.length > 0) {
          selected.forEach((selectedArea) => areas.add(selectedArea));
        } else {
          areas.add(area);
        }
      }
    }
    return Array.from(areas);
  }

  private normalizeAreas(areas: FiscalArea[]): FiscalArea[] {
    return Array.from(new Set(areas.filter(isFiscalArea)));
  }

  private scoreSignals(signals: FiscalDetectorSignals): number {
    return [
      signals.revenue_over_uvt,
      signals.transaction_volume,
      signals.b2b_invoices,
      signals.legal_person,
      signals.active_employees,
    ].filter(Boolean).length;
  }

  private cloneBlock(block: FiscalStatusBlock): FiscalStatusBlock {
    return JSON.parse(JSON.stringify(block));
  }
}
