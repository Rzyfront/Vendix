import { Injectable } from '@nestjs/common';

import {
  IcaService as StoreIcaService,
  IcaReportWarning,
} from '../../store/taxes/ica.service';
import {
  IcaRatesQueryDto,
  IcaCalculateDto,
  IcaReportQueryDto,
} from '../../store/taxes/dto';

import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';

const round2 = (value: number) => Math.round(value * 100) / 100;

export interface IcaReportPending {
  code: 'establishment.municipality';
  store_name: string;
  message: string;
}

/** One declaration row: a municipality with the detail of its stores. */
export interface IcaMunicipalityRow {
  municipality_code: string;
  municipality: string;
  rate_per_mil: number;
  base: number;
  ica_amount: number;
  invoice_count: number;
  stores: Array<{
    store_name: string;
    base: number;
    ica_amount: number;
    rate_per_mil: number;
    invoice_count: number;
  }>;
}

/**
 * Org-native ICA municipal service. Mirrors the store-side `IcaService`
 * (`/api/store/taxes/ica`) so the ORG_ADMIN frontend can read rates,
 * resolve/calculate ICA, and pull consolidated reports under its own domain
 * without duplicating any tax logic.
 *
 * Scope model (see `vendix-fiscal-scope`):
 *
 * - ICA municipal `rates` come from a GLOBAL reference table
 *   (`ica_municipal_rates`), not a store/org-scoped one. `findAllRates` and
 *   `calculateICA` therefore delegate straight to the store service — they
 *   need no store/tenant pin.
 * - `resolve` (a store's effective rate from its address + CIIU) and `report`
 *   (per-store aggregation of `invoice_taxes`) are inherently per-store. We
 *   resolve the effective fiscal scope:
 *     - `fiscal_scope=STORE` (or an explicit `store_id`) → delegate to the
 *       store service via `runWithStoreContext(store_id, …)`.
 *     - `fiscal_scope=ORGANIZATION` with no `store_id` → iterate every active
 *       store of the org and aggregate per-store results (sum totals, concat
 *       the municipality breakdown).
 */
@Injectable()
export class OrgIcaService {
  constructor(
    private readonly orgScope: OrgAccountingScopeService,
    private readonly storeIca: StoreIcaService,
  ) {}

  /**
   * Global rate catalogue lookup. No store/tenant context required — the
   * underlying table is org-agnostic, so we call the store service directly.
   */
  async findAllRates(query: IcaRatesQueryDto) {
    return this.storeIca.findAllRates(query);
  }

  /**
   * Global rate calculation. No store/tenant context required.
   */
  async calculateICA(dto: IcaCalculateDto) {
    return this.storeIca.calculateICA(
      dto.amount,
      dto.municipality_code,
      dto.ciiu_code,
    );
  }

  /**
   * Resolve the effective ICA rate.
   *
   * - STORE fiscal scope (or an explicit `store_id`) → resolve that store's
   *   rate (same single source as the report and the declaration).
   * - ORGANIZATION fiscal scope with no `store_id` → resolve per active store
   *   and return `stores[]`. A store that cannot be resolved (no municipality,
   *   no rate, SIMPLE regime) is marked with a readable `status`/`note` and
   *   never empties the rest.
   */
  async resolveStoreIcaRate(store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    if (scope.fiscal_scope === 'STORE' || scope.store_id != null) {
      const resolved = await this.orgScope.runWithStoreContext(
        scope.store_id!,
        () => this.storeIca.resolveStoreIcaRate(),
      );
      return {
        scope: 'STORE' as const,
        store_id: scope.store_id!,
        rate: resolved,
      };
    }

    const store_ids = await this.orgScope.getStoreIdsForOrg();
    const stores = await Promise.all(
      store_ids.map(async (id) => {
        try {
          const ica = await this.storeIca.resolveStoreIcaContext(id);
          return {
            store_id: id,
            store_name: ica.store_name,
            status: ica.status,
            municipality_code: ica.municipality_code,
            ciiu_code: ica.ciiu_code,
            rate: ica.rate,
            note: ica.note,
          };
        } catch {
          return {
            store_id: id,
            store_name: null,
            status: 'UNAVAILABLE' as const,
            municipality_code: null,
            ciiu_code: null,
            rate: null,
            note: 'No se pudo resolver la tarifa ICA de esta tienda.',
          };
        }
      }),
    );

    return {
      scope: 'ORGANIZATION' as const,
      organization_id: scope.organization_id,
      stores,
    };
  }

  /**
   * ICA report by period.
   *
   * - STORE fiscal scope (or an explicit `store_id`) → delegate the per-store
   *   `getIcaReport`.
   * - ORGANIZATION fiscal scope with no `store_id` → run the per-store report
   *   for every active store (each in its own child context) and group the
   *   result by municipality: stores of the same municipality add up to ONE
   *   declaration row (`municipalities[]`) with per-store detail by name. A
   *   store without municipality goes to `pending` (`establishment.municipality`);
   *   a failing store adds a warning and never empties the rest. Existing
   *   fields (`breakdown`, `warnings`, totals) are kept.
   */
  async getIcaReport(query: IcaReportQueryDto, store_id_filter?: number) {
    const scope = await this.orgScope.resolveEffectiveFiscalScope({
      store_id_filter,
    });

    if (scope.fiscal_scope === 'STORE' || scope.store_id != null) {
      const report = await this.orgScope.runWithStoreContext(
        scope.store_id!,
        () => this.storeIca.getIcaReport(query.period),
      );
      return {
        scope: 'STORE' as const,
        store_id: scope.store_id!,
        ...report,
      };
    }

    const store_ids = await this.orgScope.getStoreIdsForOrg();

    // `runWithStoreContext` runs each callback in its own child context
    // (T7.0), so the per-store reports can run concurrently.
    const per_store = await Promise.all(
      store_ids.map(async (id) => {
        let store_name: string | null = null;
        let status: string | null = null;
        let context_municipality: string | null = null;
        try {
          const ica = await this.storeIca.resolveStoreIcaContext(id);
          store_name = ica.store_name;
          status = ica.status;
          context_municipality = ica.municipality_code;
        } catch {
          // The report below decides what to show; the name stays unknown.
        }
        try {
          const report = await this.orgScope.runWithStoreContext(id, () =>
            this.storeIca.getIcaReport(query.period),
          );
          return { id, store_name, status, context_municipality, report };
        } catch {
          return { id, store_name, status, context_municipality, report: null };
        }
      }),
    );

    const municipality_filter = query.municipality_code?.trim() || undefined;
    const breakdown: Array<Record<string, unknown>> = [];
    const warnings: IcaReportWarning[] = [];
    const pending: IcaReportPending[] = [];
    const municipalities = new Map<string, IcaMunicipalityRow>();
    let date_range: { start: string; end: string } | undefined;
    let report_base = 0;
    let report_ica = 0;
    let report_invoices = 0;
    let simple_count = 0;
    let simple_note: string | null = null;

    for (const item of per_store) {
      if (!item.report) {
        warnings.push({ code: 'ICA_STORE_UNAVAILABLE', store_id: item.id });
        continue;
      }
      const { report } = item;
      date_range = report.date_range;
      warnings.push(...report.warnings);
      report_base += report.total_base;
      report_ica += report.total_ica;
      report_invoices += report.invoice_count;

      if (report.ica_not_applicable) {
        simple_count += 1;
        simple_note = report.note ?? simple_note;
      }
      if (item.status === 'PENDING_MUNICIPALITY') {
        const name = item.store_name ?? 'sin nombre';
        pending.push({
          code: 'establishment.municipality',
          store_name: name,
          message: `La tienda ${name} no tiene municipio fiscal; complétalo para calcular su ICA`,
        });
      }

      for (const entry of report.breakdown) {
        const code = String(entry.municipality_code ?? '');
        if (municipality_filter && code !== municipality_filter) continue;
        breakdown.push({
          ...entry,
          store_id: item.id,
          store_name: item.store_name,
        });
        let row = municipalities.get(code);
        if (!row) {
          row = {
            municipality_code: code,
            municipality: entry.municipality,
            rate_per_mil: entry.rate_per_mil,
            base: 0,
            ica_amount: 0,
            invoice_count: 0,
            stores: [],
          };
          municipalities.set(code, row);
        }
        row.base += entry.base;
        row.ica_amount += entry.ica_amount;
        row.invoice_count += entry.invoice_count;
        row.stores.push({
          store_name: item.store_name ?? '',
          base: entry.base,
          ica_amount: entry.ica_amount,
          rate_per_mil: entry.rate_per_mil,
          invoice_count: entry.invoice_count,
        });
      }
    }

    const rows = [...municipalities.values()].map((row) => ({
      ...row,
      base: round2(row.base),
      ica_amount: round2(row.ica_amount),
    }));
    // Unfiltered totals keep the per-store report totals; with a municipality
    // filter they are recomputed from the rows that remain.
    const total_base = municipality_filter
      ? round2(rows.reduce((sum, r) => sum + r.base, 0))
      : round2(report_base);
    const total_ica = municipality_filter
      ? round2(rows.reduce((sum, r) => sum + r.ica_amount, 0))
      : round2(report_ica);
    const invoice_count = municipality_filter
      ? rows.reduce((sum, r) => sum + r.invoice_count, 0)
      : report_invoices;
    const all_simple = store_ids.length > 0 && simple_count === store_ids.length;

    return {
      scope: 'ORGANIZATION' as const,
      organization_id: scope.organization_id,
      period: query.period,
      date_range,
      total_base,
      total_ica,
      invoice_count,
      breakdown,
      municipalities: rows,
      pending,
      ica_not_applicable: all_simple,
      note: all_simple ? simple_note : null,
      warnings,
      stores: store_ids,
    };
  }
}
