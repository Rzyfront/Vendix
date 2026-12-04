import { ReportAccountRow } from '../../../interfaces/accounting.interface';

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  asset: 'Activo',
  liability: 'Pasivo',
  equity: 'Patrimonio',
  revenue: 'Ingreso',
  income: 'Ingreso',
  expense: 'Gasto',
  cost: 'Costo',
  cost_of_sales: 'Costo de ventas',
  production_cost: 'Costo de producción',
  memorandum: 'Cuenta de orden',
  memorandum_debit: 'Cuenta de orden deudora',
  memorandum_credit: 'Cuenta de orden acreedora',
};

const SECTION_LABELS: Record<string, string> = {
  asset: 'Activo',
  liability: 'Pasivo',
  equity: 'Patrimonio',
  revenue: 'Ingreso',
  operating_expense: 'Gasto',
  cost_of_sales: 'Costo de ventas',
  production_cost: 'Costo de producción',
  memorandum: 'Cuenta de orden',
};

/** Spanish label for a report row; never exposes the raw enum value. */
export function accountTypeLabel(
  row: Pick<ReportAccountRow, 'account_type' | 'section'>,
): string {
  return (
    SECTION_LABELS[row.section] ??
    ACCOUNT_TYPE_LABELS[row.account_type] ??
    'Otra'
  );
}

/** Stable track key: synthetic rows have no account_id. */
export function accountRowKey(row: ReportAccountRow): string {
  return `${row.account_id ?? 'syn'}|${row.account_code}|${row.account_name}`;
}
