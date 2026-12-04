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
   *   for every active store, SEQUENTIALLY (the store context is a shared
   *   mutable per request), and aggregate. A store that fails or is pending
   *   adds a warning with its readable name and never empties the rest.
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

    let total_base = 0;
    let total_ica = 0;
    let invoice_count = 0;
    const breakdown: Array<Record<string, unknown>> = [];
    const warnings: IcaReportWarning[] = [];
    let date_range: { start: string; end: string } | undefined;

    for (const id of store_ids) {
      try {
        const report = await this.orgScope.runWithStoreContext(id, () =>
          this.storeIca.getIcaReport(query.period),
        );
        total_base += report.total_base;
        total_ica += report.total_ica;
        invoice_count += report.invoice_count;
        date_range = report.date_range;
        for (const entry of report.breakdown) {
          breakdown.push({ ...entry, store_id: id });
        }
        warnings.push(...report.warnings);
      } catch {
        warnings.push({ code: 'ICA_STORE_UNAVAILABLE', store_id: id });
      }
    }

    return {
      scope: 'ORGANIZATION' as const,
      organization_id: scope.organization_id,
      period: query.period,
      date_range,
      total_base: Math.round(total_base * 100) / 100,
      total_ica: Math.round(total_ica * 100) / 100,
      invoice_count,
      breakdown,
      warnings,
      stores: store_ids,
    };
  }
}
