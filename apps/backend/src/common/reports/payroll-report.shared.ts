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
