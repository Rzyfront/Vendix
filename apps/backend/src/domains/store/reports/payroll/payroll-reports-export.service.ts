import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { buildReportBuffer } from '../../../../common/reports/report-builder';
import { buildReportPdf } from '../../../../common/reports/report-pdf';
import { buildReportFilename } from '../../../../common/reports/report-response.util';
import {
  PAYROLL_COST_CENTER_REPORT,
  PAYROLL_REPORTS,
  costCenterTotals,
  PayrollReportKind,
  payrollTotals,
} from '../../../../common/reports/payroll-report.shared';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  assertReportHasRows,
  buildFiltersSheet,
  buildRangedReportFilename,
  ReportExportContext,
} from '../../../../common/reports/report-export';
import { PayrollReportsService } from './payroll-reports.service';

export type PayrollExportFormat = 'xlsx' | 'pdf';

export interface PayrollExportFile {
  buffer: Buffer;
  filename: string;
  /** FV3 · TV3: the totals row written in the file (= screen) and its row count. */
  totals?: Record<string, unknown>;
  row_count?: number;
}

/**
 * XLSX y PDF de los tres reportes de nómina. Las filas salen de
 * {@link PayrollReportsService} — la misma consulta de la pantalla — y los
 * totales son la suma de esas filas, así pantalla = XLSX = PDF.
 */
@Injectable()
export class PayrollReportsExportService {
  constructor(
    private readonly reports: PayrollReportsService,
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  async export(
    kind: PayrollReportKind,
    format: PayrollExportFormat,
    query: { date_from?: string; date_to?: string },
  ): Promise<PayrollExportFile> {
    const definition = PAYROLL_REPORTS[kind];
    const rows = await this.load(kind, query.date_from, query.date_to);
    const totals = payrollTotals(kind, rows);
    const context = RequestContextService.getContext();
    const tz = context?.store_id
      ? await resolveStoreTimezone(this.prisma, context.store_id)
      : undefined;
    const generatedAt = new Date();
    const filename = buildReportFilename(definition.filename, {
      date: generatedAt,
      tz,
      extension: format,
    });

    if (format === 'xlsx') {
      const sheets = [
        {
          name: definition.title,
          columns: definition.columns,
          rows,
          totals,
          tz,
        },
      ];
      const ctx: ReportExportContext = {
        title: definition.title,
        tz: tz ?? DEFAULT_STORE_TIMEZONE,
        range: query,
        dayOnly: true,
      };
      assertReportHasRows(sheets);
      const buffer = await buildReportBuffer({
        sheets: [...sheets, buildFiltersSheet(ctx)],
      });
      return {
        buffer,
        filename: buildRangedReportFilename(definition.filename, ctx),
        totals,
        row_count: rows.length,
      };
    }

    const buffer = await buildReportPdf({
      title: definition.title,
      company: await this.resolveCompany(),
      period: this.periodLabel(query.date_from, query.date_to),
      filters: [],
      generatedAt,
      tz,
      columns: definition.columns,
      rows,
      totals,
    });
    return { buffer, filename, totals, row_count: rows.length };
  }

  /**
   * FV6 · TV6: XLSX de «Nómina por centro de costo» con hoja «Filtros».
   * Las filas salen de {@link PayrollReportsService.getPayrollByCostCenter}
   * y los totales son la suma de esas filas.
   */
  async exportByCostCenter(query: {
    date_from?: string;
    date_to?: string;
  }): Promise<PayrollExportFile> {
    const definition = PAYROLL_COST_CENTER_REPORT;
    const rows = await this.reports.getPayrollByCostCenter(query.date_from, query.date_to);
    const totals = costCenterTotals(rows);
    const context = RequestContextService.getContext();
    const tz = context?.store_id
      ? await resolveStoreTimezone(this.prisma, context.store_id)
      : undefined;
    const generatedAt = new Date();
    const filename = buildReportFilename(definition.filename, {
      date: generatedAt,
      tz,
      extension: 'xlsx',
    });
    const company = await this.resolveCompany();
    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Filtros',
          tz,
          columns: [
            { key: 'filter', header: 'Filtro', type: 'text', width: 30 },
            { key: 'value', header: 'Valor', type: 'text', width: 70 },
          ],
          rows: [
            { filter: 'Reporte', value: definition.title },
            { filter: 'Empresa', value: company.name ?? '' },
            { filter: 'NIT', value: company.tax_id ?? '' },
            { filter: 'Período', value: this.periodLabel(query.date_from, query.date_to) },
            {
              filter: 'Nóminas incluidas',
              value: 'Aprobadas, enviadas, aceptadas y pagadas (por fecha de fin del período)',
            },
            {
              filter: 'Centro de costo',
              value: 'El que tiene hoy cada empleado en Nómina > Empleados',
            },
            { filter: 'Origen', value: 'Exportado desde Vex' },
          ],
        },
        {
          name: 'Centro de costo',
          columns: definition.columns,
          rows,
          totals,
          tz,
        },
      ],
    });
    return { buffer, filename, totals, row_count: rows.length };
  }

  private load(kind: PayrollReportKind, from?: string, to?: string) {
    switch (kind) {
      case 'summary':
        return this.reports.getPayrollSummary(from, to);
      case 'by-employee':
        return this.reports.getPayrollByEmployee(from, to);
      default:
        return this.reports.getPayrollProvisions(from, to);
    }
  }

  private periodLabel(from?: string, to?: string): string {
    const fmt = (d: string) => {
      const [y, m, day] = d.slice(0, 10).split('-');
      return `${day}/${m}/${y}`;
    };
    if (from && to) return `${fmt(from)} - ${fmt(to)}`;
    if (from) return `Desde ${fmt(from)}`;
    if (to) return `Hasta ${fmt(to)}`;
    return 'Todos los períodos';
  }

  /** Empresa y NIT del encabezado: entidad fiscal vigente, si no la tienda u organización. */
  private async resolveCompany(): Promise<{ name: string | null; tax_id: string | null }> {
    const context = RequestContextService.getContext();
    if (!context?.organization_id) return { name: null, tax_id: null };
    const scope = await this.fiscalScope.getFiscalScope(context.organization_id);
    const entityId = await this.fiscalScope.findFiscalAccountingEntityId({
      organization_id: context.organization_id,
      store_id: scope === 'STORE' ? (context.store_id ?? null) : null,
    });
    const entity = entityId
      ? await this.fiscalScope.findAccountingEntityDescription(entityId)
      : null;
    if (entity?.name || entity?.tax_id) {
      return { name: entity.name ?? null, tax_id: entity.tax_id ?? null };
    }
    if (scope === 'STORE' && context.store_id) {
      const store = await this.prisma.stores.findFirst({
        where: { id: context.store_id },
        select: { name: true, legal_name: true, tax_id: true, tax_id_dv: true },
      });
      if (store) {
        return {
          name: store.legal_name || store.name,
          tax_id: store.tax_id
            ? store.tax_id_dv
              ? `${store.tax_id}-${store.tax_id_dv}`
              : store.tax_id
            : null,
        };
      }
    }
    const org = await this.prisma.organizations.findFirst({
      where: { id: context.organization_id },
      select: { name: true, legal_name: true, tax_id: true },
    });
    return {
      name: org ? org.legal_name || org.name : null,
      tax_id: org?.tax_id ?? null,
    };
  }
}
