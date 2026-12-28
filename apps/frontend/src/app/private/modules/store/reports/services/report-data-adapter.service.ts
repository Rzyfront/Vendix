import { Injectable } from '@angular/core';
import {
  ReportColumn,
  ReportDefinition,
  ReportAdaptedData,
  ReportFooterTotal,
  ReportType,
} from '../interfaces/report.interface';

interface NormalizedResponse {
  data: any[];
  meta?: Record<string, any>;
}

@Injectable({ providedIn: 'root' })
export class ReportDataAdapterService {

  /**
   * QUI-543 — columnas de la tabla en pantalla: `previewColumns` en su orden
   * (las llaves que no existan en `columns` se ignoran) o, si el reporte no lo
   * declara, todas. El export no pasa por aquí: el backend emite todas.
   */
  previewColumns(report: ReportDefinition): ReportColumn[] {
    const keys = report.previewColumns;
    if (!keys || keys.length === 0) return report.columns;
    const byKey = new Map(report.columns.map((c) => [c.key, c] as const));
    return keys
      .map((key) => byKey.get(key))
      .filter((c): c is ReportColumn => c !== undefined);
  }

  /**
   * QUI-543 — footer del preview: una entrada por columna visible con `footer`
   * cuyo total llegó en `summaryData` (los totales del rango que envía el
   * backend en `meta.totals`, la misma fuente que la fila TOTAL del XLSX).
   */
  previewFooter(
    report: ReportDefinition,
    summaryData: Record<string, any> | null,
  ): ReportFooterTotal[] {
    if (!summaryData) return [];
    return this.previewColumns(report)
      .filter((c) => c.footer && summaryData[c.key] != null)
      .map((c) => ({
        key: c.key,
        header: c.header,
        type: c.type,
        value: Number(summaryData[c.key]),
      }))
      .filter((f) => !Number.isNaN(f.value));
  }

  /**
   * Adapts raw backend response to the format expected by the frontend,
   * using the report definition to determine the correct strategy.
   */
  adapt(rawData: any, report: ReportDefinition): ReportAdaptedData {
    // Custom transformers for reports with non-standard response shapes
    if (report.id === 'profit-loss') {
      return this.adaptProfitLoss(rawData);
    }
    if (report.id === 'balance-sheet') {
      return this.adaptBalanceSheet(rawData);
    }
    if (report.id === 'income-statement') {
      return this.adaptIncomeStatement(rawData);
    }
    if (report.id === 'customer-summary') {
      return this.adaptCustomerSummary(rawData);
    }
    if (report.id === 'aging-report') {
      return this.adaptAgingReport(rawData);
    }
    if (report.id === 'accounts-payable-aging') {
      return this.adaptAccountsPayableAging(rawData);
    }

    if (report.rowsPath) {
      const container =
        rawData?.data?.[report.rowsPath] !== undefined ? rawData.data : rawData;
      const nested = container?.[report.rowsPath];
      if (Array.isArray(nested)) {
        // QUI-627: el `summary` hermano de las filas trae los totales ya
        // calculados por el backend (no se pueden sumar de las filas). Antes se
        // descartaba y las stats del reporte quedaban vacías. Sólo viaja
        // `summary`: los demás hermanos siguen fuera para no cambiar las stats
        // que otros reportes calculan desde sus filas.
        const summary = container?.summary;
        rawData =
          summary && typeof summary === 'object' && !Array.isArray(summary)
            ? { data: nested, meta: { summary } }
            : { data: nested };
      }
    }

    const normalized = this.normalizeResponse(rawData);
    const reportType = this.resolveType(report, normalized);

    switch (reportType) {
      case 'summary':
        return this.adaptSummary(normalized);
      case 'list':
        return this.adaptList(normalized, report);
      case 'nested':
        return this.adaptNested(normalized);
      default:
        return { data: normalized.data, meta: normalized.meta };
    }
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  /**
   * Normalizes any backend response shape into a consistent { data, meta } structure.
   */
  private normalizeResponse(raw: any): NormalizedResponse {
    if (Array.isArray(raw)) {
      return { data: raw };
    }

    if (raw == null || typeof raw !== 'object') {
      return { data: [] };
    }

    if (Array.isArray(raw.data)) {
      const { data, ...rest } = raw;
      // Flatten: if backend returned { data, meta: { pagination } }, extract pagination directly
      const meta = rest.meta && typeof rest.meta === 'object' && !Array.isArray(rest.meta)
        ? rest.meta
        : Object.keys(rest).length ? rest : undefined;
      return { data, meta };
    }

    // raw.data is a plain object (not array) — treat as a single summary row
    if (raw.data != null && typeof raw.data === 'object') {
      const { data, ...rest } = raw;
      const meta = rest.meta && typeof rest.meta === 'object' && !Array.isArray(rest.meta)
        ? rest.meta
        : Object.keys(rest).length ? rest : undefined;
      return { data: [data], meta };
    }

    // No .data property — likely a bare summary object
    return { data: [raw] };
  }

  /**
   * Determines the effective report type: explicit from definition or auto-detected.
   */
  private resolveType(report: ReportDefinition, normalized: NormalizedResponse): ReportType {
    if (report.type) {
      return report.type;
    }

    // Auto-detect: single-row response with non-scalar values is a summary
    if (normalized.data.length === 1 && this.detectSummary(normalized.data[0])) {
      return 'summary';
    }

    return 'list';
  }

  /**
   * A response is a summary if it's a plain object with multiple numeric/string keys
   * (not a typical tabular row with a clear entity identifier).
   */
  private detectSummary(row: any): boolean {
    if (row == null || typeof row !== 'object' || Array.isArray(row)) {
      return false;
    }

    const keys = Object.keys(row);
    if (keys.length === 0) {
      return false;
    }

    const primitiveCount = keys.filter(k => {
      const v = row[k];
      return v === null || v === undefined || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
    }).length;

    return primitiveCount >= 2;
  }

  private adaptSummary(normalized: NormalizedResponse): ReportAdaptedData {
    const rawSummary = normalized.data[0] || {};

    // For reports with a nested array of OBJECTS (e.g., category_breakdown,
    // trial-balance accounts, tax-summary breakdown), use that as tabular data.
    // Otherwise keep the normalized data rows for the table.
    // QUI-696: a primitive array (e.g., purchases `committed_states`) is
    // metadata, not tabular rows — using it painted one empty row per element
    // while the cards showed data. An empty array still yields an empty table.
    const arrayKey = Object.keys(rawSummary).find((k) => {
      const value = rawSummary[k];
      if (!Array.isArray(value)) return false;
      if (value.length === 0) return true;
      const first = value[0];
      return typeof first === 'object' && first !== null && !Array.isArray(first);
    });
    const tableData = arrayKey ? rawSummary[arrayKey] : normalized.data;

    // Build summaryData from non-array, non-object primitives
    const summaryData: Record<string, any> = {};
    for (const [key, value] of Object.entries(rawSummary)) {
      if (!Array.isArray(value) && typeof value !== 'object') {
        summaryData[key] = value;
      } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        // Flatten nested objects (e.g., counts_by_state) into summary
        for (const [subKey, subValue] of Object.entries(value)) {
          summaryData[`${key}_${subKey}`] = subValue;
        }
      }
    }

    return {
      data: tableData,
      isSummary: true,
      summaryData,
      meta: normalized.meta,
    };
  }

  private adaptList(normalized: NormalizedResponse, report: ReportDefinition): ReportAdaptedData {
    const keyMapping = report.keyMapping;
    const trackKey = report.trackKey;

    let mappedRows = keyMapping
      ? this.applyKeyMapping(normalized.data, keyMapping)
      : normalized.data;

    if (trackKey) {
      mappedRows = this.ensureRowId(mappedRows, trackKey);
    }

    let summaryData = this.extractSummaryFromMeta(normalized);
    if (!summaryData || Object.keys(summaryData).length === 0) {
      summaryData = this.computeSummaryFromRows(mappedRows, report);
    }

    return { data: mappedRows, meta: normalized.meta, summaryData };
  }

  private adaptNested(normalized: NormalizedResponse): ReportAdaptedData {
    let summaryData = this.extractSummaryFromMeta(normalized);
    if (!summaryData || Object.keys(summaryData).length === 0) {
      summaryData = this.computeSummaryFromRows(normalized.data);
    }
    return { data: normalized.data, meta: normalized.meta, summaryData };
  }

  /**
   * Extracts summaryData from the normalized meta object.
   * Backend often sends aggregated values alongside list data:
   *   { data: [...], meta: { total_sales: 500, order_count: 30 } }
   *   { data: [...], meta: { totals: { total_sales: 500 } } }
   *   { data: [...], total_sales: 500, order_count: 30 }
   */
  private extractSummaryFromMeta(normalized: NormalizedResponse): Record<string, any> | undefined {
    const meta = normalized.meta;
    if (!meta || typeof meta !== 'object') return undefined;

    const summaryData: Record<string, any> = {};

    // Check for nested totals/summary in meta (e.g., meta.totals, meta.summary)
    const nestedKeys = ['totals', 'summary', 'stats', 'aggregates'];
    for (const nk of nestedKeys) {
      if (meta[nk] && typeof meta[nk] === 'object' && !Array.isArray(meta[nk])) {
        Object.assign(summaryData, meta[nk]);
      }
    }

    // Also extract primitive values directly from meta
    for (const [key, value] of Object.entries(meta)) {
      if (!Array.isArray(value) && typeof value !== 'object') {
        summaryData[key] = value;
      }
    }

    // Los demás objetos de `meta` se conservan bajo su propia clave. Antes sólo
    // sobrevivían los primitivos y las cuatro claves aplanadas de arriba: todo
    // otro objeto se descartaba sin dejar rastro. Así, la cobertura de costo que
    // el backend sí manda (`meta.cost_coverage`) no llegaba a la vista y una
    // valuación parcial se leía como si fuera completa.
    for (const [key, value] of Object.entries(meta)) {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !nestedKeys.includes(key)
      ) {
        summaryData[key] = value;
      }
    }

    return Object.keys(summaryData).length > 0 ? summaryData : undefined;
  }

  /**
   * Computes summaryData from data rows when the backend doesn't provide
   * aggregate totals in the meta. Sums all numeric fields from the rows
   * and adds a `_count` for row-count based stats.
   */
  private computeSummaryFromRows(rows: any[], report?: ReportDefinition): Record<string, any> | undefined {
    if (!rows || rows.length === 0) return undefined;

    const summaryData: Record<string, any> = { _count: rows.length };

    // Only aggregate columns whose definition declares HOW they aggregate via
    // `footer`. Blindly summing every numeric field produced nonsense stats
    // (summing IDs, unit prices, percentages, averages). Without a report
    // definition we cannot know what is summable, so we emit only the count.
    const aggregatable = (report?.columns ?? []).filter(
      (c) => c.footer && c.type !== 'percentage',
    );

    for (const col of aggregatable) {
      const numeric = rows
        .map((row) => Number(row[col.key]))
        .filter((n) => !Number.isNaN(n));
      if (numeric.length === 0) continue;

      switch (col.footer) {
        case 'sum':
          summaryData[col.key] = numeric.reduce((sum, n) => sum + n, 0);
          break;
        case 'average':
          summaryData[col.key] =
            numeric.reduce((sum, n) => sum + n, 0) / numeric.length;
          break;
        case 'count':
          summaryData[col.key] = numeric.length;
          break;
      }
    }

    return Object.keys(summaryData).length > 1 ? summaryData : undefined;
  }

  /**
   * Renames properties on each row according to the mapping:
   * { 'backend_key': 'frontend_key' } => row.backend_key becomes row.frontend_key
   */
  private applyKeyMapping(rows: any[], mapping: Record<string, string>): any[] {
    if (!mapping || Object.keys(mapping).length === 0) {
      return rows;
    }

    return rows.map(row => {
      const mapped: Record<string, any> = {};

      // 1) Copy through only the keys the mapping does NOT rename, so a raw key
      //    can never survive under a name the mapping also targets.
      for (const [key, value] of Object.entries(row)) {
        if (!(key in mapping)) {
          mapped[key] = value;
        }
      }

      // 2) Apply the mapping last so renamed values deterministically win any
      //    collision with a pre-existing raw key of the same target name.
      for (const [sourceKey, targetKey] of Object.entries(mapping)) {
        if (sourceKey in row) {
          mapped[targetKey] = row[sourceKey];
        }
      }

      return mapped;
    });
  }

  /**
   * Ensures each row has a unique _rowId derived from the trackKey field,
   * falling back to an index-based id when the key is missing.
   */
  private ensureRowId(rows: any[], trackKey: string): any[] {
    return rows.map((row, index) => {
      if (row[trackKey] != null && row._rowId == null) {
        return { ...row, _rowId: String(row[trackKey]) };
      }
      if (row._rowId == null) {
        return { ...row, _rowId: `row-${index}` };
      }
      return row;
    });
  }

  // ── Custom report transformers ────────────────────────────────────────────

  /**
   * Transforms the profit-loss nested object into flat rows with sections
   * for the nested-report component.
   */
  private adaptProfitLoss(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;
    const rows: any[] = [];

    // Revenue section
    if (d.revenue) {
      rows.push({ section: 'Ingresos', concept: 'Ingresos Brutos', amount: Number(d.revenue.gross_revenue || 0) });
      // Present the row whenever the field is present (including 0) — a truthy
      // check silently dropped legitimate zero values, misrepresenting the P&L.
      if (d.revenue.discounts != null) rows.push({ section: 'Ingresos', concept: 'Descuentos', amount: -Number(d.revenue.discounts || 0) });
      if (d.revenue.shipping_revenue != null) rows.push({ section: 'Ingresos', concept: 'Envios', amount: Number(d.revenue.shipping_revenue || 0) });
      rows.push({ section: 'Ingresos', concept: 'Ingresos Netos', amount: Number(d.revenue.net_revenue || 0), is_total: true });
    }

    // Costs section
    if (d.costs) {
      rows.push({ section: 'Costos', concept: 'Costo de Mercancía Vendida', amount: Number(d.costs.cost_of_goods_sold || 0) });
      rows.push({ section: 'Costos', concept: 'Utilidad Bruta', amount: Number(d.costs.gross_profit || 0), is_total: true, percentage: d.costs.gross_margin });
    }

    // Refunds section
    if (d.refunds && Number(d.refunds.total_refunds || 0) > 0) {
      rows.push({ section: 'Devoluciones', concept: 'Total Devoluciones', amount: -Number(d.refunds.total_refunds || 0) });
    }

    // Operating expenses
    if (d.operating_expenses != null) {
      rows.push({ section: 'Gastos Operativos', concept: 'Gastos Operativos', amount: Number(d.operating_expenses || 0) });
    }

    // Bottom line
    if (d.bottom_line) {
      rows.push({ section: 'Resultado Final', concept: 'Utilidad Neta', amount: Number(d.bottom_line.net_profit || 0), is_total: true, percentage: d.bottom_line.net_margin });
    }

    const summaryData: Record<string, any> = {
      gross_revenue: Number(d.revenue?.gross_revenue || 0),
      cogs: Number(d.costs?.cost_of_goods_sold || 0),
      net_profit: Number(d.bottom_line?.net_profit || 0),
      net_margin: d.bottom_line?.net_margin ?? 0,
    };

    // Estos dos grupos traen filas que ya son total: su encabezado dice lo mismo
    // que la tarjeta, no la suma de las filas (QUI-1418).
    const sectionTotals: Record<string, number> = {
      Ingresos: summaryData['gross_revenue'],
      Costos: summaryData['cogs'],
    };
    for (const row of rows) {
      if (row.section in sectionTotals) row.section_total = sectionTotals[row.section];
    }

    return { data: rows, meta: undefined, summaryData };
  }

  /**
   * Transforms the accounts-payable-aging buckets response into a summary.
   */
  private adaptAccountsPayableAging(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;
    const summaryData: Record<string, any> = {
      current: Number(d.buckets?.current || 0),
      days_1_30: Number(d.buckets?.days_1_30 || 0),
      days_31_60: Number(d.buckets?.days_31_60 || 0),
      days_61_90: Number(d.buckets?.days_61_90 || 0),
      days_91_120: Number(d.buckets?.days_91_120 || 0),
      days_120_plus: Number(d.buckets?.days_120_plus || 0),
      total: Number(d.total || 0),
      record_count: Number(d.record_count || 0),
    };
    return { data: d.top_suppliers || [], isSummary: true, summaryData, meta: undefined };
  }

  private adaptBalanceSheet(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;
    const rows: any[] = [];

    const addSection = (section: string, accounts: any[], total: number) => {
      for (const a of accounts) {
        rows.push({
          section,
          account_code: a.account_code || '',
          account_name: a.account_name || '',
          balance: Number(a.signed_balance ?? a.balance ?? 0),
        });
      }
      rows.push({ section, account_code: '', account_name: `Total ${section}`, balance: Number(total || 0), is_total: true });
    };

    if (d.assets) addSection('Activos', d.assets.accounts || [], d.assets.total || 0);
    if (d.liabilities) addSection('Pasivos', d.liabilities.accounts || [], d.liabilities.total || 0);
    if (d.equity) addSection('Patrimonio', d.equity.accounts || [], d.equity.total || 0);

    const summaryData: Record<string, any> = {
      total_assets: Number(d.assets?.total || 0),
      total_liabilities: Number(d.liabilities?.total || 0),
      total_equity: Number(d.equity?.total || 0),
    };

    return { data: rows, meta: undefined, summaryData };
  }

  private adaptIncomeStatement(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;
    const rows: any[] = [];

    const addSection = (section: string, accounts: any[], total: number) => {
      for (const a of accounts) {
        rows.push({
          section,
          account_code: a.account_code || '',
          account_name: a.account_name || '',
          balance: Number(a.signed_balance ?? a.balance ?? 0),
        });
      }
      rows.push({ section, account_code: '', account_name: `Total ${section}`, balance: Number(total || 0), is_total: true });
    };

    if (d.revenue) addSection('Ingresos', d.revenue.accounts || [], d.revenue.total || 0);
    if (d.expenses) addSection('Gastos', d.expenses.accounts || [], d.expenses.total || 0);

    if (d.net_income !== undefined) {
      rows.push({ section: 'Resultado', account_code: '', account_name: 'Utilidad Neta', balance: Number(d.net_income || 0), is_total: true });
    }

    const summaryData: Record<string, any> = {
      total_revenue: Number(d.revenue?.total || 0),
      total_costs: Number(d.expenses?.total || 0),
      net_income: Number(d.net_income || 0),
    };

    return { data: rows, meta: undefined, summaryData };
  }

  private adaptAgingReport(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;
    const buckets = d.buckets || {};

    // Build per-customer rows. Read each bucket from the customer record when the
    // backend provides it; hardcoding 0 discarded real per-customer aging detail
    // and left every bucket column empty regardless of the data.
    const rows: any[] = (d.top_customers || []).map((c: any) => ({
      customer_name: c.customer_name,
      current: Number(c.current || 0),
      days_1_30: Number(c.days_1_30 || 0),
      days_31_60: Number(c.days_31_60 || 0),
      days_61_90: Number(c.days_61_90 || 0),
      over_90: Number(c.over_90 ?? c.days_91_120 ?? 0) + Number(c.days_120_plus || 0),
      total: Number(c.total || 0),
    }));

    const summaryData: Record<string, any> = {
      current: Number(buckets.current || 0),
      days_1_30: Number(buckets.days_1_30 || 0),
      days_31_60: Number(buckets.days_31_60 || 0),
      days_61_90: Number(buckets.days_61_90 || 0),
      days_91_120: Number(buckets.days_91_120 || 0),
      days_120_plus: Number(buckets.days_120_plus || 0),
      total: Number(d.total || 0),
    };

    return { data: rows, isSummary: true, summaryData, meta: undefined };
  }

  /**
   * Transforms the customer-summary flat object into metric/value/change rows.
   */
  private adaptCustomerSummary(raw: any): ReportAdaptedData {
    const d = raw?.data ?? raw;

    const metrics: Record<string, string> = {
      total_customers: 'Total Clientes',
      active_customers: 'Clientes Activos',
      new_customers: 'Clientes Nuevos',
      inactive_customers: 'Clientes Inactivos',
      average_spend: 'Gasto Promedio',
      new_customers_growth: 'Crecimiento Nuevos',
      returning_customers: 'Clientes Recurrentes',
      churn_rate: 'Tasa de Abandono',
    };

    const rows: any[] = [];
    const summaryData: Record<string, any> = {};

    for (const [key, label] of Object.entries(metrics)) {
      if (d[key] !== undefined) {
        rows.push({ metric: label, value: d[key], change: null });
        summaryData[key] = d[key];
      }
    }

    // Also pick up any extra keys not in the known metrics
    for (const [key, value] of Object.entries(d)) {
      if (!metrics[key] && typeof value !== 'object' && !Array.isArray(value)) {
        rows.push({ metric: key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()), value, change: null });
        summaryData[key] = value;
      }
    }

    return { data: rows, isSummary: true, summaryData, meta: undefined };
  }
}
