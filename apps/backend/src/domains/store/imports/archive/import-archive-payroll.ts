import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { headerSignature } from '../classify/cascade/signatures';
import type { ImportUnsupportedKind } from '../contracts/imports-contract';
import { IMPORT_TARGET_READ_PERMISSIONS } from '../reports/import-report-permissions';

/** Read permissions of the payroll module a kept original may ask for (§18.2). */
const EMPLOYEES_READ = IMPORT_TARGET_READ_PERMISSIONS.employees[0];
const PAYROLL_RUNS_READ = 'store:payroll:runs:read';
const PAYROLL_KIND: ImportUnsupportedKind = 'payroll_history';

/** Headers only a list of employees has. */
const EMPLOYEE_HEADER = /\b(salario|sueldo|eps|arl|cesantias|fondo de pension(es)?|fondo pension(es)?)\b/;

/** A table of the file, whichever import it was read for. */
export interface ImportArchiveTable {
  target_key: string | null;
  unsupported_kind: string | null;
  column_map: unknown;
}

function headersOf(columnMap: unknown): string[] {
  if (!Array.isArray(columnMap)) return [];
  return (columnMap as { header?: unknown }[]).flatMap((c) => (typeof c?.header === 'string' ? [c.header] : []));
}

/**
 * What a download of the whole file asks for besides `archive:read`: the read
 * permission of employees and/or payroll if one of its tables was recognized
 * as such. The headers count too, because «Cambiar de módulo» erases what the
 * table was recognized as and the salaries are still in the file.
 *
 * u6-21a adds `is_payroll` (hidden sheets) to this same rule.
 */
export function importArchivePayrollPermissions(tables: readonly ImportArchiveTable[]): string[] {
  const needed = new Set<string>();
  for (const table of tables) {
    const headers = headersOf(table.column_map);
    if (table.unsupported_kind === PAYROLL_KIND || headerSignature(headers)?.kind === PAYROLL_KIND) {
      needed.add(PAYROLL_RUNS_READ);
    } else if (table.target_key === 'employees' || headers.some((h) => EMPLOYEE_HEADER.test(headerKey(h)))) {
      needed.add(EMPLOYEES_READ);
    }
  }
  return [...needed];
}
