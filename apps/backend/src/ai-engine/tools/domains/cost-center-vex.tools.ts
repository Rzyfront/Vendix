import { randomUUID } from 'node:crypto';
import type { RegisteredTool, ToolExecutionContext } from '../interfaces/tool.interface';
import type { PayrollReportsService } from '../../../domains/store/reports/payroll/payroll-reports.service';
import type { PayrollReportsExportService } from '../../../domains/store/reports/payroll/payroll-reports-export.service';
import type { S3Service } from '../../../common/services/s3.service';
import {
  COST_CENTER_LABELS,
  COST_CENTER_PUC_GROUPS,
  PAYROLL_COST_CENTER_REPORT,
  costCenterTotals,
} from '../../../common/reports/payroll-report.shared';

/**
 * FV6 · TV6 (R1, R12 · RV1.1) — Vex y el centro de costo, dentro de la tienda.
 *
 * El modelo real: el centro de costo es el campo fijo `employees.cost_center`
 * (Administrativo, Ventas, Operativo). No existe una tabla de centros de
 * costo, así que no hay nada que crear ni editar: `create_cost_center` y
 * `update_cost_center` quedan pendientes de la decisión de Rafael (pregunta
 * en el resultado de FV6). Lo que existe se consulta y se exporta:
 *
 *  - `list_cost_centers` (N0): los tres centros, su grupo PUC por defecto y
 *    los empleados activos de cada uno.
 *  - `get_cost_center_report` (N0): la nómina liquidada por centro de costo,
 *    con los mismos ítems de Reportes > Nómina > «Nómina por empleado».
 *  - `export_cost_center_report` (N0): el mismo reporte en Excel, con hoja
 *    «Filtros», sin tarjeta.
 *
 * Nada de ids internos en lo que ve la persona (DT-68).
 */

export interface CostCenterVexToolDeps {
  payrollReports: Pick<PayrollReportsService, 'getPayrollByCostCenter' | 'getCostCenterHeadcount'>;
  payrollReportsExport: Pick<PayrollReportsExportService, 'exportByCostCenter'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
}

/** `EmployeesController` (lista de empleados, donde se ve el centro de costo). */
const PERM_EMPLOYEES_READ = 'store:payroll:employees:read';
/** `ReportsController` (`store/reports/payroll/*`). */
const PERM_REPORTS_READ = 'store:payroll:read';

const LINK_TTL_SECONDS = 15 * 60;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DELIVERY_NOTE =
  'Muestra el archivo con vex_render_file pasando s3_key y file_name (nunca download_url: vence en 15 minutos). No describas cifras que no leíste; los totales de arriba son los del archivo.';
const FIXED_NOTE =
  'Los centros de costo son fijos (Administrativo, Ventas y Operativo) y se asignan a cada empleado en Nómina > Empleados. Por ahora no se pueden crear, renombrar ni borrar centros de costo: si la persona lo pide, díselo así y no lo intentes con otra herramienta.';
const REPORT_NOTE =
  'Cada empleado cuenta en el centro de costo que tiene hoy en Nómina > Empleados. Solo entran nóminas aprobadas, enviadas, aceptadas o pagadas, por la fecha de fin del período, igual que Reportes > Nómina.';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const moneyFormat = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});
function money(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? moneyFormat.format(n) : '(vacío)';
}

function describeError(error: any): string {
  const detail = error?.response?.message ?? error?.message ?? String(error);
  return Array.isArray(detail) ? detail.join('; ') : String(detail);
}

const guard =
  (
    fn: (args: Record<string, any>, context: ToolExecutionContext) => Promise<Record<string, any>>,
  ) =>
  async (args: Record<string, any>, context: ToolExecutionContext): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify({ error: describeError(error) });
    }
  };

function storeContextError(context: ToolExecutionContext): string | null {
  return context?.organization_id && context?.store_id
    ? null
    : 'Sin tienda en contexto: el centro de costo se consulta desde Vex siempre dentro de una tienda.';
}

function cleanDay(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Rango opcional AAAA-MM-DD; error legible si está mal escrito o invertido. */
function readRange(
  args: Record<string, any>,
): { ok: true; date_from?: string; date_to?: string } | { ok: false; error: string } {
  const date_from = cleanDay(args.date_from);
  const date_to = cleanDay(args.date_to);
  for (const value of [date_from, date_to]) {
    if (value && !ISO_DAY.test(value)) return { ok: false, error: 'Las fechas van como AAAA-MM-DD.' };
  }
  if (date_from && date_to && date_from > date_to) {
    return { ok: false, error: 'La fecha «desde» es posterior a la fecha «hasta».' };
  }
  return { ok: true, date_from, date_to };
}

function periodLabel(date_from?: string, date_to?: string): string {
  if (date_from && date_to) return `${date_from} a ${date_to}`;
  if (date_from) return `Desde ${date_from}`;
  if (date_to) return `Hasta ${date_to}`;
  return 'Todos los períodos';
}

/** Fila legible para el chat: cifras en pesos, con los encabezados de la pantalla. */
function readableRow(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const column of PAYROLL_COST_CENTER_REPORT.columns) {
    const value = row[column.key];
    if (value === undefined) continue;
    out[column.header] = column.type === 'currency' ? money(value) : value;
  }
  return out;
}

const RANGE_PARAMETERS = {
  type: 'object',
  properties: {
    date_from: { type: 'string', description: 'AAAA-MM-DD (opcional), por la fecha de fin del período de la nómina.' },
    date_to: { type: 'string', description: 'AAAA-MM-DD (opcional), por la fecha de fin del período de la nómina.' },
  },
} as const;

export function createCostCenterVexTools(deps: CostCenterVexToolDeps): RegisteredTool[] {
  return [
    // ─── list_cost_centers (N0) ──────────────────────────────────────────
    {
      name: 'list_cost_centers',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Lista los centros de costo de la tienda (Administrativo, Ventas y Operativo), el grupo PUC al que va por defecto la nómina de cada uno y cuántos empleados activos tiene cada centro de costo. Los centros de costo son fijos: no se pueden crear ni renombrar.',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: [PERM_EMPLOYEES_READ],
      handler: guard(async (_args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const headcount = await deps.payrollReports.getCostCenterHeadcount();
        return {
          cost_centers: headcount.map((row) => ({
            name: COST_CENTER_LABELS[row.cost_center],
            puc_group: COST_CENTER_PUC_GROUPS[row.cost_center],
            active_employees: row.active_employees,
          })),
          note: FIXED_NOTE,
        };
      }),
    },

    // ─── get_cost_center_report (N0) ─────────────────────────────────────
    {
      name: 'get_cost_center_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Reporte de nómina por centro de costo: por cada centro de costo (Administrativo, Ventas, Operativo), empleados, devengado, deducciones, neto, costos patronales y costo total, con rango de fechas opcional por el fin del período. Usa las mismas nóminas de Reportes > Nómina, así devengado, deducciones y neto suman lo mismo que «Nómina por empleado».',
      parameters: RANGE_PARAMETERS,
      requiredPermissions: [PERM_REPORTS_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const range = readRange(args);
        if (!range.ok) return { error: range.error };
        const rows = await deps.payrollReports.getPayrollByCostCenter(range.date_from, range.date_to);
        const totals = costCenterTotals(rows);
        if (!Number(totals.employees)) {
          return {
            report: PAYROLL_COST_CENTER_REPORT.title,
            period: periodLabel(range.date_from, range.date_to),
            empty: true,
            message: 'No hay nóminas aprobadas o pagadas en ese rango.',
          };
        }
        return {
          report: PAYROLL_COST_CENTER_REPORT.title,
          period: periodLabel(range.date_from, range.date_to),
          rows: rows.map(readableRow),
          totals: readableRow(totals),
          note: REPORT_NOTE,
        };
      }),
    },

    // ─── export_cost_center_report (N0, exportación) ─────────────────────
    {
      name: 'export_cost_center_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Descarga en Excel el reporte de nómina por centro de costo (las mismas cifras de get_cost_center_report), con hoja «Filtros» y fila de totales. Rango de fechas opcional por el fin del período. Sin confirmación; úsala solo cuando la persona pide descargar o exportar.',
      parameters: RANGE_PARAMETERS,
      requiredPermissions: [PERM_REPORTS_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const range = readRange(args);
        if (!range.ok) return { error: range.error };
        const file = await deps.payrollReportsExport.exportByCostCenter({
          date_from: range.date_from,
          date_to: range.date_to,
        });
        const key = `vex-exports/stores/${context.store_id}/${randomUUID()}-${file.filename}`;
        await deps.s3.uploadFile(file.buffer, key, XLSX_MIME);
        const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
          downloadName: file.filename,
        });
        return {
          report: PAYROLL_COST_CENTER_REPORT.title,
          format: 'Excel',
          period: periodLabel(range.date_from, range.date_to),
          file_name: file.filename,
          s3_key: key,
          download_url,
          rows: file.row_count ?? null,
          totals: readableRow(file.totals ?? {}),
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },
  ];
}
