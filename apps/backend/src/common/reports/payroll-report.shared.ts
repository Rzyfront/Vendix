/**
 * Shared pieces of the three payroll reports (Resumen, Por empleado,
 * Provisiones) used by the store and the organization services and by the
 * XLSX/PDF export, so the screen, the XLSX and the PDF read ONE definition:
 * the same run filter, the same row mapping and the same columns/totals.
 */
import { ReportColumn } from './report-column.types';

/** Runs that count in payroll reports (calculated drafts and cancelled runs do not). */
export const PAYROLL_REPORT_RUN_STATUSES = [
  'approved',
  'paid',
  'sent',
  'accepted',
] as const;

export const PAYROLL_STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  sent: 'Enviada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  paid: 'Pagada',
  cancelled: 'Cancelada',
};

export const PAYROLL_FREQUENCY_LABELS: Record<string, string> = {
  monthly: 'Mensual',
  biweekly: 'Quincenal',
  weekly: 'Semanal',
};

export function payrollStatusLabel(status: string): string {
  return PAYROLL_STATUS_LABELS[status] ?? 'Sin estado';
}

export function payrollFrequencyLabel(frequency: string): string {
  return PAYROLL_FREQUENCY_LABELS[frequency] ?? 'Sin frecuencia';
}

/** `YYYY-MM-DD` of a stored instant (payroll dates are written at UTC midnight). */
export function payrollDay(date: Date | null | undefined): string | null {
  return date ? date.toISOString().split('T')[0] : null;
}

export function payrollPeriodLabel(start: Date, end: Date): string {
  return `${payrollDay(start)} - ${payrollDay(end)}`;
}

/**
 * Filter of the runs that fall in the range. The range is applied to
 * `period_end` (a run belongs to the month it closes), inclusive of both
 * calendar days, so 6 months = the sum of its 6 runs.
 */
export function payrollRunPeriodFilter(
  dateFrom?: string,
  dateTo?: string,
): { period_end?: { gte?: Date; lte?: Date } } {
  if (!dateFrom && !dateTo) return {};
  const period_end: { gte?: Date; lte?: Date } = {};
  if (dateFrom) period_end.gte = new Date(`${dateFrom.slice(0, 10)}T00:00:00.000Z`);
  if (dateTo) period_end.lte = new Date(`${dateTo.slice(0, 10)}T23:59:59.999Z`);
  return { period_end };
}

export interface PayrollProvisionAmounts {
  severance: number;
  severance_interest: number;
  bonus: number;
  vacation: number;
}

const emptyProvisions = (): PayrollProvisionAmounts => ({
  severance: 0,
  severance_interest: 0,
  bonus: 0,
  vacation: 0,
});

/** Adds one run item's provisions JSON into the employee's running sum. */
export function addProvisions(
  acc: PayrollProvisionAmounts | undefined,
  provisions: unknown,
): PayrollProvisionAmounts {
  const total = acc ?? emptyProvisions();
  const p = (provisions ?? {}) as Record<string, unknown>;
  total.severance += Number(p['severance'] ?? 0) || 0;
  total.severance_interest += Number(p['severance_interest'] ?? 0) || 0;
  total.bonus += Number(p['bonus'] ?? 0) || 0;
  total.vacation += Number(p['vacation'] ?? 0) || 0;
  return total;
}

export function buildProvisionRow(
  emp: {
    first_name: string;
    last_name: string;
    hire_date: Date;
    base_salary: unknown;
  },
  provisions: PayrollProvisionAmounts | undefined,
) {
  const p = provisions ?? emptyProvisions();
  return {
    employee_name: `${emp.first_name} ${emp.last_name}`,
    hire_date: emp.hire_date.toISOString().split('T')[0],
    base_salary: Number(emp.base_salary),
    severance: p.severance,
    severance_interest: p.severance_interest,
    bonus: p.bonus,
    vacation: p.vacation,
    total_provisions:
      p.severance + p.severance_interest + p.bonus + p.vacation,
  };
}

export type PayrollReportKind = 'summary' | 'by-employee' | 'provisions';

export interface PayrollReportDefinition {
  title: string;
  filename: string;
  columns: ReportColumn[];
  /** Keys summed in the totals row (same ones the screen footer sums). */
  totalKeys: string[];
}

/** Columns of each report; the screen registry mirrors these headers. */
export const PAYROLL_REPORTS: Record<PayrollReportKind, PayrollReportDefinition> = {
  summary: {
    title: 'Resumen de nómina',
    filename: 'resumen-nomina',
    columns: [
      { key: 'period', header: 'Período', type: 'text', width: 26 },
      { key: 'payroll_number', header: 'No. Nómina', type: 'text' },
      { key: 'status_label', header: 'Estado', type: 'text', width: 14 },
      { key: 'frequency_label', header: 'Frecuencia', type: 'text', width: 14 },
      { key: 'payment_date', header: 'Fecha de pago', type: 'text', width: 14 },
      { key: 'employee_count', header: 'Empleados', type: 'number' },
      { key: 'total_earnings', header: 'Devengado', type: 'currency' },
      { key: 'total_deductions', header: 'Deducciones', type: 'currency' },
      { key: 'employer_costs', header: 'Costos Patronales', type: 'currency' },
      { key: 'net_pay', header: 'Neto', type: 'currency' },
    ],
    totalKeys: [
      'employee_count',
      'total_earnings',
      'total_deductions',
      'employer_costs',
      'net_pay',
    ],
  },
  'by-employee': {
    title: 'Nómina por empleado',
    filename: 'nomina-por-empleado',
    columns: [
      { key: 'employee_name', header: 'Empleado', type: 'text' },
      { key: 'position', header: 'Cargo', type: 'text' },
      { key: 'department', header: 'Departamento', type: 'text' },
      { key: 'payroll_period', header: 'Período', type: 'text', width: 26 },
      { key: 'worked_days', header: 'Días trabajados', type: 'number', width: 12 },
      { key: 'base_salary', header: 'Salario Base', type: 'currency' },
      { key: 'earnings', header: 'Devengado', type: 'currency' },
      { key: 'deductions', header: 'Deducciones', type: 'currency' },
      { key: 'net_pay', header: 'Neto', type: 'currency' },
    ],
    totalKeys: ['earnings', 'deductions', 'net_pay'],
  },
  provisions: {
    title: 'Provisiones laborales',
    filename: 'provisiones-laborales',
    columns: [
      { key: 'employee_name', header: 'Empleado', type: 'text' },
      { key: 'base_salary', header: 'Salario Base', type: 'currency' },
      { key: 'severance', header: 'Cesantías', type: 'currency' },
      { key: 'severance_interest', header: 'Int. Cesantías', type: 'currency' },
      { key: 'bonus', header: 'Prima', type: 'currency' },
      { key: 'vacation', header: 'Vacaciones', type: 'currency' },
      { key: 'total_provisions', header: 'Total Provisiones', type: 'currency' },
    ],
    totalKeys: [
      'severance',
      'severance_interest',
      'bonus',
      'vacation',
      'total_provisions',
    ],
  },
};

/** Totals row of the exports: the sum of `totalKeys` over the screen rows. */
export function payrollTotals(
  kind: PayrollReportKind,
  rows: Record<string, unknown>[],
): Record<string, unknown> {
  const definition = PAYROLL_REPORTS[kind];
  const totals: Record<string, unknown> = {};
  definition.columns.forEach((col, index) => {
    if (definition.totalKeys.includes(col.key)) {
      totals[col.key] = rows.reduce((s, r) => s + (Number(r[col.key]) || 0), 0);
    } else if (index === 0) {
      totals[col.key] = 'Total';
    }
  });
  return totals;
}

// ─── FV6 · TV6 (+ fix1): centro de costo ─────────────────────────────────

/**
 * Grupos de gasto de la nómina (`employees.cost_center`, enum de tres
 * valores): la causación elige con él la cuenta 51/52/72
 * (`AutoEntryService.resolvePayrollCostCenterLine`). Desde FV6 fix1 cada
 * tienda tiene su tabla `cost_centers` y cada centro pertenece a un grupo.
 */
export const COST_CENTER_KEYS = ['administrative', 'sales', 'operational'] as const;
export type CostCenterKey = (typeof COST_CENTER_KEYS)[number];

export const COST_CENTER_LABELS: Record<CostCenterKey, string> = {
  administrative: 'Administrativo',
  sales: 'Ventas',
  operational: 'Operativo',
};

/** Grupo PUC de gasto o costo al que va la nómina de cada grupo. */
export const COST_CENTER_PUC_GROUPS: Record<CostCenterKey, string> = {
  administrative: '51 · Gastos operacionales de administración',
  sales: '52 · Gastos operacionales de ventas',
  operational: '72 · Mano de obra directa (costo de producción)',
};

/** Código del centro sembrado de cada grupo (misma lista que la migración). */
const SEEDED_CODE: Record<CostCenterKey, string> = {
  administrative: 'ADM',
  sales: 'VEN',
  operational: 'OPE',
};

/** Igual que la causación: un empleado sin centro de costo cuenta como administrativo. */
export function costCenterOf(value: unknown): CostCenterKey {
  return (COST_CENTER_KEYS as readonly string[]).includes(String(value))
    ? (value as CostCenterKey)
    : 'administrative';
}

export const PAYROLL_COST_CENTER_REPORT: PayrollReportDefinition = {
  title: 'Nómina por centro de costo',
  filename: 'nomina-por-centro-de-costo',
  columns: [
    { key: 'code', header: 'Código', type: 'text', width: 10 },
    { key: 'cost_center', header: 'Centro de costo', type: 'text', width: 24 },
    { key: 'puc_group', header: 'Grupo PUC', type: 'text', width: 44 },
    { key: 'employees', header: 'Empleados', type: 'number' },
    { key: 'earnings', header: 'Devengado', type: 'currency' },
    { key: 'deductions', header: 'Deducciones', type: 'currency' },
    { key: 'net_pay', header: 'Neto', type: 'currency' },
    { key: 'employer_costs', header: 'Costos Patronales', type: 'currency' },
    { key: 'total_cost', header: 'Costo total', type: 'currency' },
  ],
  totalKeys: ['employees', 'earnings', 'deductions', 'net_pay', 'employer_costs', 'total_cost'],
};

/** Centro de costo tal como se muestra (código y nombre, nunca id). */
export interface CostCenterRef {
  code: string;
  name: string;
  kind: unknown;
}

export interface CostCenterReportItem {
  employee_id: number;
  /** Grupo del empleado (`employees.cost_center`). */
  cost_center: unknown;
  /** Centro de la tienda del empleado; `null` en empleados sin centro. */
  center?: CostCenterRef | null;
  total_earnings: unknown;
  total_deductions: unknown;
  total_employer_costs: unknown;
  net_pay: unknown;
}

/** Centro de un ítem: el suyo o, sin centro, el sembrado de su grupo. */
function centerOf(item: CostCenterReportItem): { code: string; name: string; kind: CostCenterKey } {
  if (item.center?.code) {
    return { code: item.center.code, name: item.center.name, kind: costCenterOf(item.center.kind) };
  }
  const kind = costCenterOf(item.cost_center);
  return { code: SEEDED_CODE[kind], name: COST_CENTER_LABELS[kind], kind };
}

/**
 * Filas del reporte por centro de costo: los MISMOS ítems liquidados de
 * «Nómina por empleado» agrupados por el centro del empleado. Devengado,
 * deducciones y neto suman lo mismo que esa pantalla; los costos patronales,
 * lo mismo que el «Resumen de nómina». Primero los centros de la tienda
 * (`centers`, también los que no tienen nómina) y después cualquier otro
 * centro con nómina; sin `centers`, los tres sembrados.
 */
export function buildCostCenterRows(
  items: CostCenterReportItem[],
  centers?: CostCenterRef[] | null,
) {
  type Acc = {
    code: string;
    name: string;
    kind: CostCenterKey;
    employees: Set<number>;
    earnings: number;
    deductions: number;
    net_pay: number;
    employer_costs: number;
  };
  const acc = new Map<string, Acc>();
  const open = (center: { code: string; name: string; kind: CostCenterKey }) => {
    let row = acc.get(center.code);
    if (!row) {
      row = { ...center, employees: new Set(), earnings: 0, deductions: 0, net_pay: 0, employer_costs: 0 };
      acc.set(center.code, row);
    }
    return row;
  };
  const base =
    centers && centers.length > 0
      ? centers.map((c) => ({ code: c.code, name: c.name, kind: costCenterOf(c.kind) }))
      : COST_CENTER_KEYS.map((kind) => ({ code: SEEDED_CODE[kind], name: COST_CENTER_LABELS[kind], kind }));
  base.forEach(open);
  for (const item of items) {
    const row = open(centerOf(item));
    row.employees.add(item.employee_id);
    row.earnings += Number(item.total_earnings) || 0;
    row.deductions += Number(item.total_deductions) || 0;
    row.net_pay += Number(item.net_pay) || 0;
    row.employer_costs += Number(item.total_employer_costs) || 0;
  }
  return [...acc.values()].map((row) => ({
    code: row.code,
    cost_center: row.name,
    puc_group: COST_CENTER_PUC_GROUPS[row.kind],
    employees: row.employees.size,
    earnings: row.earnings,
    deductions: row.deductions,
    net_pay: row.net_pay,
    employer_costs: row.employer_costs,
    total_cost: row.earnings + row.employer_costs,
  }));
}

/** Fila de totales del reporte por centro de costo (suma de `totalKeys`). */
export function costCenterTotals(rows: Record<string, unknown>[]): Record<string, unknown> {
  const totals: Record<string, unknown> = { code: 'Total' };
  for (const key of PAYROLL_COST_CENTER_REPORT.totalKeys) {
    totals[key] = rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
  }
  return totals;
}
