import { DEFERRED_CHOICE_PREFIX, UNSUPPORTED_CHOICE_PREFIX } from '../classify/cascade/classifier-level';
import { SETTLED_PAYROLL, headerSignature, isEmployeeHeader, mayHoldStaffAdvances, namesPayroll } from '../classify/cascade/signatures';
import type { ImportUnsupportedKind } from '../contracts/imports-contract';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_TARGET_READ_PERMISSIONS } from '../reports/import-report-permissions';

/** Read permissions of the payroll module a kept original may ask for (§18.2). */
const EMPLOYEES_READ = IMPORT_TARGET_READ_PERMISSIONS.employees[0];
const PAYROLL_RUNS_READ = 'store:payroll:runs:read';
const EMPLOYEES = 'employees';
/** What they were paid and what was given to them in advance (§18.3): both say how much an employee gets. */
const PAYROLL_KINDS: ReadonlySet<string | null> = new Set<ImportUnsupportedKind>([SETTLED_PAYROLL.kind, 'employee_advances']);

/** Payroll history or staff advances kept only for consultation, never moved to a master module. */
export const isPayrollArchiveKind = (kind: string | null | undefined): boolean =>
  kind !== null && kind !== undefined && PAYROLL_KINDS.has(kind);

/** A table of the file, whichever import it was read for. */
export interface ImportArchiveTable {
  target_key: string | null;
  /** What it was recognized as while its module is not open yet: then `target_key` is null and there are no columns. */
  deferred_kind: string | null;
  unsupported_kind: string | null;
  /** Set aside without its columns (a hidden sheet), and they were of employees or payroll. */
  is_payroll?: boolean;
  column_map: unknown;
  /** Name of its sheet, where nothing else kept says it is a payroll: «Nómina marzo». */
  name?: string | null;
  /** `decided_by.archive_permissions`: what it asked for before the purge took its headers ({@link IMPORT_ARCHIVE_PERMISSIONS_KEY}). */
  decided_by?: unknown;
}

/** Key of `import_tables.decided_by` the purge leaves (u6-23): permission names only. */
export const IMPORT_ARCHIVE_PERMISSIONS_KEY = 'archive_permissions';

/** What the purge kept for a table; `null` = nothing, the table says it itself. */
function keptPermissions({ decided_by }: ImportArchiveTable): string[] | null {
  if (!decided_by || typeof decided_by !== 'object') return null;
  const kept = (decided_by as Record<string, unknown>)[IMPORT_ARCHIVE_PERMISSIONS_KEY];
  if (!Array.isArray(kept)) return null;
  const known = kept.filter((p): p is string => p === EMPLOYEES_READ || p === PAYROLL_RUNS_READ);
  // Something else written there is not a reason to ask for less.
  return known.length > 0 && known.length === kept.length ? known : null;
}

/**
 * A table recognized as Empleados, Nómina liquidada or Anticipos de empleados
 * may leave no `target` card behind, so moving it to another module would erase
 * what its download asks for. This preserves every detected payroll/employees
 * permission on the table; `{}` when there is nothing to keep, or when
 * `is_payroll` already asks for both permissions.
 */
export function keepEmployeesPermission(table: ImportArchiveTable): { is_payroll?: true; decided_by?: Record<string, string[]> } {
  const kept = keptPermissions(table);
  if (table.is_payroll && !kept) return {};
  const needed = importArchivePayrollPermissions([table]);
  if (needed.length === 0) return {};
  return { is_payroll: true, decided_by: { [IMPORT_ARCHIVE_PERMISSIONS_KEY]: needed } };
}

/** Read permissions of the payroll module that `granted` does not have. */
export const missingPayrollPermissions = (
  granted: readonly string[],
  table: ImportArchiveTable,
  cards: readonly ImportArchiveTargetCard[],
): string[] => importArchivePayrollPermissions([table], cards).filter((permission) => !granted.includes(permission));

/** A `target` card of those tables, obsolete ones too: what each analysis recognized and what the person chose. */
export interface ImportArchiveTargetCard {
  suggested: unknown;
  chosen: unknown;
}

/** Who asks for the tables of an import. */
export interface ImportPayrollViewer {
  user_id?: number;
  permissions?: readonly string[];
  is_super_admin?: boolean;
}

/**
 * Tables with employees or payroll whoever asks may not see (§18.2), on screen
 * and in every download: the same rule as the original of the file. Its author
 * wrote those figures and has to be able to correct them.
 */
export async function hiddenPayrollTables(
  prisma: Pick<StorePrismaService, 'import_decisions'>,
  run: { id: number; user_id?: number | null },
  tables: readonly (ImportArchiveTable & { id: bigint })[],
  viewer: ImportPayrollViewer,
): Promise<ReadonlySet<bigint>> {
  const author = run.user_id != null && run.user_id === viewer.user_id;
  if (author || viewer.is_super_admin || tables.length === 0) return new Set();
  // Every card, obsolete too: «Cambiar de módulo» erases from the table what it was.
  const cards = (await prisma.import_decisions.findMany({
    where: { run_id: run.id, kind: 'target', table_id: { in: tables.map((t) => t.id) } },
    select: { table_id: true, suggested: true, chosen: true },
  })) as (ImportArchiveTargetCard & { table_id: bigint })[];
  const granted = viewer.permissions ?? [];
  return new Set(tables.filter((t) => missingPayrollPermissions(granted, t, cards.filter((card) => card.table_id === t.id)).length > 0).map((t) => t.id));
}

function headersOf(columnMap: unknown): string[] {
  if (!Array.isArray(columnMap)) return [];
  return (columnMap as { header?: unknown }[]).flatMap((c) => (typeof c?.header === 'string' ? [c.header] : []));
}

const isPayroll = (headers: readonly string[]): boolean =>
  headerSignature(headers)?.kind === SETTLED_PAYROLL.kind || mayHoldStaffAdvances(headers);

/** The modules or kinds a card names. A guess the analysis was not sure of recognizes nothing. */
function recognizedBy(card: ImportArchiveTargetCard): unknown[] {
  const suggested = card.suggested as { value?: unknown; details?: { reason?: unknown } | null } | null;
  const chosen = card.chosen as { value?: unknown } | null;
  return [suggested?.details?.reason === 'low_confidence' ? null : suggested?.value, chosen?.value];
}

/**
 * What a download of the whole file asks for besides `archive:read`: the read
 * permission of employees and/or payroll if one of its tables was recognized
 * as such, or may be (advances of employees ask for the one of payroll).
 * «Cambiar de módulo» erases that from the table while the salaries are still
 * in the file, so its cards and its headers count too.
 *
 * `is_payroll` (hidden sheets, u6-21a) does not say which of the two it was:
 * it asks for both, unless the purge that set it wrote down which one. So does
 * `unread`: an import kept the file without reading any table of it, so nobody
 * knows what it holds.
 */
export function importArchivePayrollPermissions(
  tables: readonly ImportArchiveTable[],
  cards: readonly ImportArchiveTargetCard[] = [],
  opts: { unread?: boolean } = {},
): string[] {
  const needed = new Set<string>(opts.unread ? [EMPLOYEES_READ, PAYROLL_RUNS_READ] : []);
  for (const table of tables) {
    const kept = table.is_payroll ? keptPermissions(table) : null;
    kept?.forEach((permission) => needed.add(permission));
    const flagged = table.is_payroll && !kept;
    const headers = headersOf(table.column_map);
    const named = !kept && table.target_key !== EMPLOYEES && table.deferred_kind !== EMPLOYEES && !!table.name && namesPayroll([table.name]);
    const payroll = PAYROLL_KINDS.has(table.unsupported_kind) || isPayroll(headers) || named;
    if (payroll || flagged) needed.add(PAYROLL_RUNS_READ);
    if (
      flagged ||
      table.target_key === EMPLOYEES ||
      table.deferred_kind === EMPLOYEES ||
      (!payroll && headers.some(isEmployeeHeader))
    ) {
      needed.add(EMPLOYEES_READ);
    }
  }
  for (const value of cards.flatMap(recognizedBy)) {
    if (value === EMPLOYEES || value === `${DEFERRED_CHOICE_PREFIX}${EMPLOYEES}`) needed.add(EMPLOYEES_READ);
    if ([...PAYROLL_KINDS].some((kind) => value === `${UNSUPPORTED_CHOICE_PREFIX}${kind}`)) needed.add(PAYROLL_RUNS_READ);
  }
  return [...needed];
}
