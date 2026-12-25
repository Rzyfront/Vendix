import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  SOURCE_DOCUMENT_TYPES,
  SourceDocumentType,
  getSourceTypeEntry,
} from '../source-documents/source-document-registry';

/**
 * QUI-1385 · S8: quien consulta sin permiso para ver datos personales ve la
 * nómina por cuenta, nunca por persona. Aplica a los asientos de nómina y
 * liquidación (con sus reversiones) y, en los demás, a las líneas de un
 * empleado o de una cuenta laboral. Los totales no cambian.
 */
const PAYROLL_DOCUMENTS: string[] = [
  'payroll_run',
  'payroll_settlement',
] satisfies SourceDocumentType[];

/** Obligaciones laborales, gastos de personal y mano de obra directa. */
const LABOR_ACCOUNTS = ['25', '5105', '5205', '72'];

export const PAYROLL_LABEL = 'Nómina';

export const PAYROLL_EXCLUDED_NOTE =
  'No incluye nómina ni pagos a empleados: esta conexión no muestra datos personales.';

export function hidesPayrollPeople(): boolean {
  return RequestContextService.getContext()?.hide_payroll_people === true;
}

/** Asientos que no son de nómina. Los nulos se aceptan a propósito. */
export function nonPayrollEntryWhere(): Prisma.accounting_entriesWhereInput {
  return {
    entry_type: { not: 'auto_payroll' },
    OR: [
      { source_document_type: null },
      { source_document_type: { notIn: PAYROLL_DOCUMENTS } },
    ],
  };
}

/** Líneas que no dicen cuánto gana alguien. */
export function nonPayrollLineWhere(): Prisma.accounting_entry_linesWhereInput {
  return {
    AND: [
      {
        OR: [
          { third_party_type: null },
          { third_party_type: { not: 'employee' } },
        ],
      },
      {
        account: {
          NOT: {
            OR: LABOR_ACCOUNTS.map((code) => ({ code: { startsWith: code } })),
          },
        },
      },
      { entry: nonPayrollEntryWhere() },
    ],
  };
}

interface EntryOrigin {
  entry_type?: string | null;
  source_type?: string | null;
  source_document_type?: string | null;
}

interface PayrollLine {
  account_id?: number | null;
  account?: { code?: string | null } | null;
  third_party_type?: string | null;
  debit_amount: unknown;
  credit_amount: unknown;
}

function isPayrollEntry(entry: EntryOrigin): boolean {
  return (
    entry.entry_type === 'auto_payroll' ||
    PAYROLL_DOCUMENTS.includes(entry.source_document_type ?? '')
  );
}

function payrollLabel(entry: EntryOrigin): string {
  if (!isPayrollEntry(entry)) return PAYROLL_LABEL;
  return (
    getSourceTypeEntry(entry.source_type)?.label ??
    SOURCE_DOCUMENT_TYPES[entry.source_document_type as SourceDocumentType]
      ?.label ??
    PAYROLL_LABEL
  );
}

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

/**
 * Junta las líneas de nómina de un mismo asiento, cuenta y lado en una sola,
 * sin tercero, centro de costo ni descripción propia.
 */
export function groupPayrollLines<T extends PayrollLine>(
  lines: T[],
  entryOf: (line: T) => EntryOrigin & { id: number },
  accountCode: (line: T) => string | null | undefined,
): T[] {
  const grouped = new Map<string, T>();
  const result: T[] = [];
  for (const line of lines) {
    const entry = entryOf(line);
    const code = accountCode(line) ?? '';
    if (
      !isPayrollEntry(entry) &&
      line.third_party_type !== 'employee' &&
      !LABOR_ACCOUNTS.some((prefix) => code.startsWith(prefix))
    ) {
      result.push(line);
      continue;
    }
    const side = Number(line.debit_amount) > 0 ? 'debit' : 'credit';
    const key = `${entry.id}:${line.account_id ?? code}:${side}`;
    const previous = grouped.get(key);
    if (previous) {
      previous.debit_amount =
        (cents(previous.debit_amount) + cents(line.debit_amount)) / 100;
      previous.credit_amount =
        (cents(previous.credit_amount) + cents(line.credit_amount)) / 100;
      continue;
    }
    const hidden: T = {
      ...line,
      description: payrollLabel(entry),
      third_party_id: null,
      third_party_type: null,
      third_party_name: null,
      third_party_tax_id: null,
      third_party_dv: null,
      third_party_document_type: null,
      third_party_display: null,
      cost_center_id: null,
      cost_center: null,
    };
    grouped.set(key, hidden);
    result.push(hidden);
  }
  return result;
}

/** Un asiento con sus líneas, listo para quien no ve datos personales. */
export function hidePayrollPeople<
  T extends EntryOrigin & {
    id: number;
    description?: string | null;
    source?: { third_party?: unknown } | null;
    accounting_entry_lines?: PayrollLine[];
  },
>(entry: T): T {
  return {
    ...entry,
    ...(isPayrollEntry(entry) && {
      description: payrollLabel(entry),
      ...(entry.source && { source: { ...entry.source, third_party: null } }),
    }),
    accounting_entry_lines: groupPayrollLines(
      entry.accounting_entry_lines ?? [],
      () => entry,
      (line) => line.account?.code,
    ),
  };
}
