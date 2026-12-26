import { resolveUvt } from '@common/services/uvt-resolver';
import {
  localYear,
  resolveStoreTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import { isDefaultTaxesStepSatisfied } from '@common/interfaces/fiscal-status.interface';
import {
  EmissionPendingByFamily,
  FiscalEmissionPendingService,
  PendingFamily,
  PendingItem,
} from '@common/services/fiscal-emission-pending.service';

export interface FiscalConfigChecklistItem {
  key: string;
  label: string;
  complete: boolean;
  detail: string;
  /**
   * Semantic navigation key — the frontend maps it to a concrete route. Empty
   * when the merchant has nothing to do: the item is shown as a plain notice.
   */
  link_hint: string;
  /**
   * Severity of the requirement:
   * - `blocker`: a hard requirement of an *active* fiscal area (fiscal
   *   identity, DIAN/PUC/period/mappings/invoice-resolution while their area
   *   is active). Missing it prevents operating fiscally.
   * - `required`: still needed for a complete setup but not a hard blocker.
   */
  severity: 'blocker' | 'required';
  /**
   * Present only when the item is incomplete and has a clear destination.
   * `navigate` is the wizard step id / route (mirrors `link_hint`).
   */
  action?: { label: string; navigate: string };
}

export interface FiscalConfigChecklist {
  completion_pct: number;
  items: FiscalConfigChecklistItem[];
  /** F5-R2 (DT-5): what is still missing, per family — one list for every screen. */
  emission_pending: EmissionPendingByFamily;
}

/**
 * Read-only fiscal configuration checklist for the Centro Fiscal.
 *
 * Re-uses the wizard prefill ({@link FiscalStatusService.readChecklistSources}) as the single source
 * of truth for everything the activation wizard already verifies (identity,
 * DIAN, PUC, period, taxes, mappings, payroll) and only adds the read-only
 * counters the wizard does not cover: active withholding concepts, active
 * invoice resolutions and the current-year UVT value.
 *
 * Conditional items (`withholding_concepts`, `payroll_config`) depend on the
 * tenant's fiscal_status: when the related fiscal area (accounting / payroll)
 * is INACTIVE they are reported as not-applicable — kept in the array with
 * `complete = true` and an explanatory `detail` — so the completion
 * percentage never penalizes areas the tenant has not opted into.
 */
@Injectable()
export class FiscalConfigChecklistService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalStatus: FiscalStatusService,
    private readonly pending: FiscalEmissionPendingService,
  ) {}

  /** F5-R1: pending items of one family, from the single source. */
  emissionPending(
    context: Pick<FiscalOperationsContext, 'organization_id' | 'store_id'>,
    family: PendingFamily,
  ): Promise<PendingItem[]> {
    return this.pending.emissionPending(
      { organization_id: context.organization_id, store_id: context.store_id },
      family,
    );
  }

  async build(context: FiscalOperationsContext): Promise<FiscalConfigChecklist> {
    const { organization_id, store_id, accounting_entity_id } = context;
    const client = this.prisma.withoutScope();
    const currentYear = localYear(
      new Date(),
      await resolveStoreTimezoneOrDefault(client, store_id),
    );
    const entityScope = {
      OR: [
        { accounting_entity_id: null },
        { accounting_entity_id },
      ],
    };

    // QUI-1396: one read of the wizard sources feeds the checklist, the areas'
    // state and the pending list.
    const sources = this.fiscalStatus.readChecklistSources({
      organization_id,
      store_id,
    });

    const [
      { prefill, emission_sources: status },
      withholdingCount,
      resolutionCount,
      uvt,
      emission_pending,
    ] = await Promise.all([
        sources,
        client.withholding_concepts.count({
          where: { organization_id, is_active: true, ...entityScope },
        }),
        client.invoice_resolutions.count({
          where: { accounting_entity_id, is_active: true },
        }),
        resolveUvt(client, {
          organization_id,
          year: currentYear,
          accounting_entity_id,
        }),
        this.pending.all({ organization_id, store_id }, () =>
          sources.then((s) => s.emission_sources),
        ),
      ]);

    const uvtComplete = Boolean(uvt && !uvt.is_fallback);
    const accountingActive =
      status.fiscal_status.accounting.state !== 'INACTIVE';
    const payrollActive = status.fiscal_status.payroll.state !== 'INACTIVE';
    const invoicingActive =
      status.fiscal_status.invoicing.state !== 'INACTIVE';

    const identityComplete = Boolean(
      prefill.legal_data?.nit &&
        prefill.legal_data?.nit_dv &&
        prefill.legal_data?.fiscal_regime,
    );
    // Única fuente de verdad: la misma regla que usa el asistente fiscal
    // (certificado vigente + producción + habilitada).
    const dianComplete = prefill.satisfied_steps.includes('dian_config');
    const dianCertificateValid = Boolean(
      prefill.dian_config?.has_certificate &&
        prefill.dian_config?.certificate_expiry &&
        new Date(prefill.dian_config.certificate_expiry).getTime() >
          Date.now(),
    );
    const pucComplete = Boolean(prefill.puc?.exists);
    const periodComplete = Boolean(prefill.accounting_period);
    // Same rule as the activation guard (H1): categories, or no sales tax
    // applies to the fiscal entity.
    const taxesComplete = isDefaultTaxesStepSatisfied(prefill.default_taxes);
    const noSalesTaxes =
      (prefill.default_taxes?.total_categories ?? 0) === 0 &&
      prefill.default_taxes?.no_sales_taxes_applicable === true;
    const mappingsComplete = Boolean(prefill.accounting_mappings?.complete);
    const payrollComplete = Boolean(
      prefill.payroll_config?.has_minimal || prefill.payroll_config?.enabled,
    );

    const items: FiscalConfigChecklistItem[] = [
      {
        key: 'fiscal_identity',
        label: 'Identidad fiscal',
        complete: identityComplete,
        detail: identityComplete
          ? `NIT ${prefill.legal_data!.nit}-${prefill.legal_data!.nit_dv}, régimen ${prefill.legal_data!.fiscal_regime}`
          : 'Faltan NIT, dígito de verificación o régimen tributario',
        link_hint: 'settings/fiscal',
        // Fiscal identity is the base requirement for every fiscal area.
        severity: 'blocker',
        action: this.actionFor(
          identityComplete,
          'Completar identidad',
          'settings/fiscal',
        ),
      },
      {
        key: 'dian_config',
        label: 'Configuración DIAN',
        complete: dianComplete,
        detail: dianComplete
          ? `Factura electrónica en producción · certificado vigente hasta ${prefill.dian_config?.certificate_expiry}`
          : !prefill.dian_config?.has_certificate
            ? 'Falta cargar el certificado digital DIAN'
            : !dianCertificateValid
              ? 'El certificado digital está vencido'
              : 'La habilitación DIAN aún no está en producción: termina el asistente "Activar facturación electrónica"',
        link_hint: 'fiscal/dian',
        // The DIAN certificate is a hard requirement only while invoicing is
        // an active area.
        severity: invoicingActive ? 'blocker' : 'required',
        action: this.actionFor(
          dianComplete,
          'Activar facturación electrónica',
          'fiscal/dian',
        ),
      },
      {
        key: 'puc',
        label: 'Catálogo de cuentas (PUC)',
        complete: pucComplete,
        detail: pucComplete
          ? `${prefill.puc!.total_accounts} cuentas (${prefill.puc!.postable_accounts} imputables)`
          : 'No hay cuentas contables creadas',
        link_hint: 'accounting/chart-of-accounts',
        severity: accountingActive ? 'blocker' : 'required',
        action: this.actionFor(
          pucComplete,
          'Crear cuentas',
          'accounting/chart-of-accounts',
        ),
      },
      {
        key: 'accounting_period',
        label: 'Período contable abierto',
        complete: periodComplete,
        detail: periodComplete
          ? `Período abierto: ${prefill.accounting_period!.name}`
          : 'No existe un período fiscal abierto',
        link_hint: 'accounting/periods',
        severity: accountingActive ? 'blocker' : 'required',
        action: this.actionFor(
          periodComplete,
          'Abrir período',
          'accounting/periods',
        ),
      },
      {
        key: 'default_taxes',
        label: 'Impuestos de venta configurados',
        complete: taxesComplete,
        detail: noSalesTaxes
          ? 'Tu RUT no tiene impuestos de venta que cobrar (sin IVA, INC ni ICA municipal)'
          : taxesComplete
            ? `${prefill.default_taxes!.total_categories} categorías y ${prefill.default_taxes!.total_rates} tarifas`
            : 'No hay categorías de impuestos de venta configuradas',
        link_hint: 'taxes',
        severity: 'required',
        action: this.actionFor(
          taxesComplete,
          'Configurar impuestos de venta',
          'taxes',
        ),
      },
      {
        key: 'accounting_mappings',
        label: 'Cuentas para contabilizar automáticamente',
        complete: mappingsComplete,
        detail: this.mappingsDetail(prefill),
        link_hint: 'accounting/mappings',
        severity: accountingActive ? 'blocker' : 'required',
        action: this.actionFor(
          mappingsComplete,
          'Configurar mapeos',
          'accounting/mappings',
        ),
      },
      this.conditionalItem({
        key: 'withholding_concepts',
        label: 'Conceptos de retención',
        severity: 'required',
        actionLabel: 'Configurar retenciones',
        applicable: accountingActive,
        complete: withholdingCount > 0,
        completeDetail: `${withholdingCount} conceptos de retención activos`,
        incompleteDetail: 'No hay conceptos de retención activos',
        notApplicableDetail:
          'No aplica: el área contable está inactiva en fiscal_status',
        link_hint: 'fiscal/withholding',
      }),
      {
        key: 'invoice_resolution',
        label: 'Resolución de facturación activa',
        complete: resolutionCount > 0,
        detail:
          resolutionCount > 0
            ? `${resolutionCount} resoluciones activas`
            : 'No hay resoluciones de facturación activas',
        link_hint: 'invoicing/resolutions',
        // The invoicing resolution is a hard requirement only while invoicing
        // is an active area.
        severity: invoicingActive ? 'blocker' : 'required',
        action: this.actionFor(
          resolutionCount > 0,
          'Crear resolución',
          'invoicing/resolutions',
        ),
      },
      {
        key: 'uvt_current_year',
        label: `Valor de la UVT ${currentYear} (unidad tributaria)`,
        complete: uvtComplete,
        detail: !uvt
          ? `No hay valor UVT registrado para ${currentYear}`
          : uvt.is_fallback
            ? `Falta la UVT ${currentYear}: se está usando la de ${uvt.year_used} (${uvt.value}). Vendix la carga para todas las tiendas; no tienes que registrarla.`
            : `UVT ${currentYear}: ${uvt.value}${uvt.source === 'official' ? ' (valor oficial DIAN)' : ' (valor propio de la organización)'}`,
        // Con la del año anterior en uso es solo un aviso: invitar a registrarla
        // dejaría un valor propio provisional que después taparía al oficial.
        link_hint: uvt?.is_fallback ? '' : 'fiscal/uvt',
        severity: 'required',
        action: this.actionFor(uvt !== null, 'Registrar UVT', 'fiscal/uvt'),
      },
      this.conditionalItem({
        key: 'payroll_config',
        label: 'Configuración de nómina',
        severity: 'required',
        actionLabel: 'Configurar nómina',
        applicable: payrollActive,
        complete: payrollComplete,
        completeDetail: 'Configuración mínima de nómina registrada',
        incompleteDetail:
          'Falta la configuración mínima de nómina (frecuencia de pago)',
        notApplicableDetail:
          'No aplica: el área de nómina está inactiva en fiscal_status',
        link_hint: 'payroll/settings',
      }),
    ];

    const completed = items.filter((item) => item.complete).length;
    return {
      completion_pct: Math.round((completed / items.length) * 100),
      items,
      emission_pending,
    };
  }

  /**
   * Conditional item rule: when the backing fiscal area is inactive the item
   * stays in the array as not-applicable (`complete = true` + explanatory
   * detail) so the frontend can render it greyed-out and the percentage is
   * not penalized. Documented choice over removing it from the array — the
   * UI keeps a stable, predictable set of keys.
   */
  private conditionalItem(params: {
    key: string;
    label: string;
    severity: 'blocker' | 'required';
    actionLabel: string;
    applicable: boolean;
    complete: boolean;
    completeDetail: string;
    incompleteDetail: string;
    notApplicableDetail: string;
    link_hint: string;
  }): FiscalConfigChecklistItem {
    if (!params.applicable) {
      // Not-applicable items are reported complete (never penalized) and carry
      // no action — there is nothing for the operator to do.
      return {
        key: params.key,
        label: params.label,
        complete: true,
        detail: params.notApplicableDetail,
        link_hint: params.link_hint,
        severity: params.severity,
      };
    }
    return {
      key: params.key,
      label: params.label,
      complete: params.complete,
      detail: params.complete
        ? params.completeDetail
        : params.incompleteDetail,
      link_hint: params.link_hint,
      severity: params.severity,
      action: this.actionFor(
        params.complete,
        params.actionLabel,
        params.link_hint,
      ),
    };
  }

  /**
   * Builds the `action` for an item: only present when the item is incomplete
   * (there is something to do). `navigate` mirrors the item's `link_hint`.
   */
  /** r5 H1 — what the engine does, not a row count. */
  private mappingsDetail(
    prefill: Awaited<ReturnType<FiscalStatusService['buildWizardPrefill']>>,
  ): string {
    const mappings = prefill.accounting_mappings;
    if (mappings?.complete) {
      return mappings.total > 0
        ? `${mappings.total} mapeos guardados`
        : 'Las cuentas del sistema existen en tu plan de cuentas';
    }
    if (!prefill.puc?.exists) return 'Primero crea el plan de cuentas';
    const pending = mappings?.suspense_keys.length ?? 0;
    return `${pending} concepto(s) sin cuenta válida en tu plan: sus asientos van a Partidas por Clasificar`;
  }

  private actionFor(
    complete: boolean,
    label: string,
    navigate: string,
  ): { label: string; navigate: string } | undefined {
    return complete ? undefined : { label, navigate };
  }
}
