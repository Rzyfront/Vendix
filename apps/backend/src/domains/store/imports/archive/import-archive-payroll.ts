import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { BULK_ENTITY_PROFILES } from '../../bulk-import/services/bulk-column-mapper.service';
import { DEFERRED_CHOICE_PREFIX, UNSUPPORTED_CHOICE_PREFIX } from '../classify/cascade/classifier-level';
import { headerSignature } from '../classify/cascade/signatures';
import type { ImportUnsupportedKind } from '../contracts/imports-contract';
import { IMPORT_TARGET_READ_PERMISSIONS } from '../reports/import-report-permissions';

/** Read permissions of the payroll module a kept original may ask for (§18.2). */
const EMPLOYEES_READ = IMPORT_TARGET_READ_PERMISSIONS.employees[0];
const PAYROLL_RUNS_READ = 'store:payroll:runs:read';
const EMPLOYEES = 'employees';
const PAYROLL_KIND: ImportUnsupportedKind = 'payroll_history';

/** Words only the headers of a list of employees have. */
const EMPLOYEE_HEADER =
  /\b(salario|sueldo|salary|eps|arl|afp|cesantias|fondo (de )?pension(es)?|caja (de )?compensacion)\b/;
/** Names of the salary and the pension that are loose words inside a longer header («Precio básico»). */
const EMPLOYEE_HEADERS: ReadonlySet<string> = new Set(
  (['base_salary', 'pension_fund'] as const).flatMap((field) =>
    BULK_ENTITY_PROFILES.employees.synonyms[field].map((name) => headerKey(name)),
  ),
);

/** A table of the file, whichever import it was read for. */
export interface ImportArchiveTable {
  target_key: string | null;
  /** What it was recognized as while its module is not open yet: then `target_key` is null and there are no columns. */
  deferred_kind: string | null;
  unsupported_kind: string | null;
  /** Set aside without its columns (a hidden sheet), and they were of employees or payroll. */
  is_payroll?: boolean;
  column_map: unknown;
}

/** A `target` card of those tables, obsolete ones too: what each analysis recognized and what the person chose. */
export interface ImportArchiveTargetCard {
  suggested: unknown;
  chosen: unknown;
}

function headersOf(columnMap: unknown): string[] {
  if (!Array.isArray(columnMap)) return [];
  return (columnMap as { header?: unknown }[]).flatMap((c) => (typeof c?.header === 'string' ? [c.header] : []));
}

const isEmployeeHeader = (header: string): boolean => {
  const key = headerKey(header);
  return EMPLOYEE_HEADERS.has(key) || EMPLOYEE_HEADER.test(key);
};

const isPayroll = (headers: readonly string[]): boolean => headerSignature(headers)?.kind === PAYROLL_KIND;

/** `import_tables.is_payroll`: the headers of a table nobody classifies are of employees or payroll. */
export function hasPayrollHeaders(headers: readonly string[]): boolean {
  return isPayroll(headers) || headers.some(isEmployeeHeader);
}

/** The modules or kinds a card names. A guess the analysis was not sure of recognizes nothing. */
function recognizedBy(card: ImportArchiveTargetCard): unknown[] {
  const suggested = card.suggested as { value?: unknown; details?: { reason?: unknown } | null } | null;
  const chosen = card.chosen as { value?: unknown } | null;
  return [suggested?.details?.reason === 'low_confidence' ? null : suggested?.value, chosen?.value];
}

/**
 * What a download of the whole file asks for besides `archive:read`: the read
 * permission of employees and/or payroll if one of its tables was recognized
 * as such. «Cambiar de módulo» erases that from the table while the salaries
 * are still in the file, so its cards and its headers count too.
 *
 * `is_payroll` (hidden sheets, u6-21a) does not say which of the two it was:
 * it asks for both.
 */
export function importArchivePayrollPermissions(
  tables: readonly ImportArchiveTable[],
  cards: readonly ImportArchiveTargetCard[] = [],
): string[] {
  const needed = new Set<string>();
  for (const table of tables) {
    const headers = headersOf(table.column_map);
    const payroll = table.unsupported_kind === PAYROLL_KIND || isPayroll(headers);
    if (payroll || table.is_payroll) needed.add(PAYROLL_RUNS_READ);
    if (
      table.is_payroll ||
      table.target_key === EMPLOYEES ||
      table.deferred_kind === EMPLOYEES ||
      (!payroll && headers.some(isEmployeeHeader))
    ) {
      needed.add(EMPLOYEES_READ);
    }
  }
  for (const value of cards.flatMap(recognizedBy)) {
    if (value === EMPLOYEES || value === `${DEFERRED_CHOICE_PREFIX}${EMPLOYEES}`) needed.add(EMPLOYEES_READ);
    if (value === `${UNSUPPORTED_CHOICE_PREFIX}${PAYROLL_KIND}`) needed.add(PAYROLL_RUNS_READ);
  }
  return [...needed];
}
