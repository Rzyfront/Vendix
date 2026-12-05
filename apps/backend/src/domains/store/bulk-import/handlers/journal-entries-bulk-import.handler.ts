import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { VendixHttpException } from '@common/errors';
import {
  ImportedJournalEntry,
  JournalEntriesService,
} from '../../accounting/journal-entries/journal-entries.service';
import {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportEntityHandler,
  BulkImportHandlerDryRunOutput,
  BulkImportRowIssue,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../bulk-import.types';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';

/** Reference of the single entry an opening-balance import produces. */
export const OPENING_BALANCE_REFERENCE = 'SALDOS-INICIALES';

/** Cuadre of one entry as the import preview shows it (no internal ids). */
export interface JournalImportEntrySummary {
  reference: string;
  date: string | null;
  period: string | null;
  lines: number;
  total_debit: number;
  total_credit: number;
  difference: number;
  balanced: boolean;
  /** Every row of the entry passed; only then the entry can be imported. */
  valid: boolean;
}

export interface JournalImportMeta {
  kind: 'journal_entries' | 'opening_balances';
  opening_balance_date: string | null;
  entries: JournalImportEntrySummary[];
  totals: {
    entries: number;
    lines: number;
    total_debit: number;
    total_credit: number;
    difference: number;
    balanced: boolean;
  };
}

interface ParsedLine {
  row_number: number;
  reference: string | null;
  entry_date: string | null;
  entry_description: string | null;
  account_code: string | null;
  line_description: string | null;
  debit_cents: number;
  credit_cents: number;
  third_party_document_type: string | null;
  third_party_tax_id: string | null;
  third_party_dv: string | null;
  third_party_name: string | null;
  issues: BulkImportRowIssue[];
}

const toCents = (value: number) => Math.round(value * 100);
const fromCents = (cents: number) => cents / 100;
const money = (cents: number) =>
  fromCents(cents).toLocaleString('es-CO', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });

function text(value: unknown, max = 500): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * FV8 · TV8 (R6, R11 · RV0.8) — journal entries and opening balances through
 * the existing bulk importer (same parser, column mapping, Redis session,
 * untrusted-content scan and 500-row chat cap).
 *
 * One row is one line. Rows sharing an entry number form one entry; with an
 * opening-balance date every row is a line of ONE entry on that cut-off day.
 *
 * Dry run: reads only (accounts by code, open periods of the store's
 * accounting entity) and checks every rule of a manual entry, plus the cuadre
 * of each entry. A row with an error poisons its whole entry: an entry is
 * imported complete or not at all.
 *
 * Apply: hands the reviewed entries to `JournalEntriesService.importEntries`,
 * which re-checks everything and writes all of them in ONE transaction.
 */
@Injectable()
export class JournalEntriesBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'journal_entries' as const;
  readonly defaultUploadType = 'journal_entries' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/journal-entries/apply';
  readonly requiredPermission = 'store:accounting:journal_entries:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly journalEntries: JournalEntriesService,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  async dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    const openingDate = ctx.input.opening_balance_date
      ? this.mapper.parseIsoDate(ctx.input.opening_balance_date)
      : null;
    const openingMode = !!ctx.input.opening_balance_date;
    const issues: BulkImportRowIssue[] = [];

    if (openingMode && !openingDate) {
      issues.push({
        row: 1,
        code: 'OPENING_DATE_INVALID',
        severity: 'error',
        message: 'La fecha de corte de los saldos iniciales debe ser AAAA-MM-DD.',
      });
    }
    if (ctx.missing_required.length > 0 && ctx.raw_rows.length > 0) {
      issues.push({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message: `Faltan columnas obligatorias: ${ctx.missing_required
          .map((group) => group.map(fieldLabel).join(' o '))
          .join(', ')}.`,
      });
    }

    const parsed = ctx.raw_rows.map((raw) =>
      this.parseRow(raw.row_number, raw.mapped, openingMode, openingDate),
    );

    // Reads only: never `resolveAccountingEntityForFiscal` (it may create the
    // entity). Without an entity there is no chart of accounts to import into.
    const entityId = await this.fiscalScope.findFiscalAccountingEntityId({
      organization_id: ctx.organization_id ?? 0,
      store_id: ctx.store_id,
    });
    const codes = [
      ...new Set(parsed.map((p) => p.account_code).filter(Boolean) as string[]),
    ];
    const accounts: any[] =
      entityId && codes.length
        ? await this.prisma.chart_of_accounts.findMany({
            where: { accounting_entity_id: entityId, code: { in: codes } },
            select: {
              id: true,
              code: true,
              name: true,
              accepts_entries: true,
              is_active: true,
            },
          })
        : [];
    const accountByCode = new Map(accounts.map((a) => [a.code, a]));
    const periods: any[] = entityId
      ? await this.prisma.fiscal_periods.findMany({
          where: { accounting_entity_id: entityId, status: 'open' },
          select: { id: true, name: true, start_date: true, end_date: true },
        })
      : [];

    for (const line of parsed) {
      if (!line.account_code) continue;
      const account = accountByCode.get(line.account_code);
      if (!account) {
        line.issues.push(
          rowError(
            line.row_number,
            'account_code',
            'ACCOUNT_NOT_FOUND',
            `La cuenta ${line.account_code} no existe en el plan de cuentas de esta tienda.`,
          ),
        );
      } else if (!account.accepts_entries || account.is_active === false) {
        line.issues.push(
          rowError(
            line.row_number,
            'account_code',
            'ACCOUNT_NOT_POSTABLE',
            `La cuenta ${account.code} ${account.name} no acepta movimientos: usa una subcuenta auxiliar.`,
          ),
        );
      }
    }

    // Group lines into entries, in file order.
    const groups = new Map<string, ParsedLine[]>();
    for (const line of parsed) {
      const key = line.reference ?? `__sin_numero_${line.row_number}`;
      const list = groups.get(key) ?? [];
      list.push(line);
      groups.set(key, list);
    }

    const entries: JournalImportEntrySummary[] = [];
    const entryOfRow = new Map<number, { period: any; date: string | null }>();
    for (const lines of groups.values()) {
      const reference = lines[0].reference;
      const label = reference ? `El asiento ${reference}` : 'La fila';
      const debit = lines.reduce((sum, l) => sum + l.debit_cents, 0);
      const credit = lines.reduce((sum, l) => sum + l.credit_cents, 0);
      const dates = [...new Set(lines.map((l) => l.entry_date).filter(Boolean))];
      const date = dates.length === 1 ? (dates[0] as string) : null;
      const period = date
        ? periods.find((p) => inPeriod(date, p.start_date, p.end_date))
        : null;
      const entryIssues: string[] = [];

      if (reference && dates.length > 1) {
        entryIssues.push(
          `${label} tiene fechas distintas (${dates.join(', ')}): todas sus líneas van con la misma fecha.`,
        );
      }
      if (reference && lines.length < 2) {
        entryIssues.push(`${label} tiene una sola línea: necesita al menos dos.`);
      }
      if (reference && debit !== credit) {
        entryIssues.push(
          `${label} no cuadra: débitos ${money(debit)}, créditos ${money(credit)}, diferencia ${money(Math.abs(debit - credit))}.`,
        );
      }
      if (date && !period) {
        entryIssues.push(
          `${label} cae el ${date} y no hay un período contable abierto que contenga esa fecha.`,
        );
      }
      for (const message of entryIssues) {
        for (const line of lines) {
          line.issues.push(rowError(line.row_number, undefined, 'ENTRY_INVALID', message));
        }
      }
      const broken = lines.filter((l) => l.issues.some((i) => i.code !== 'ENTRY_INVALID'));
      if (reference && broken.length > 0) {
        const rows = broken.map((l) => l.row_number).join(', ');
        for (const line of lines) {
          if (broken.includes(line)) continue;
          line.issues.push(
            rowError(
              line.row_number,
              undefined,
              'ENTRY_HAS_INVALID_ROWS',
              `${label} no se importa completo porque tiene filas con error (${broken.length === 1 ? 'fila' : 'filas'} ${rows}).`,
            ),
          );
        }
      }
      const valid =
        !!reference && lines.every((l) => l.issues.length === 0) && issues.length === 0;
      if (reference) {
        entries.push({
          reference,
          date,
          period: period?.name ?? null,
          lines: lines.length,
          total_debit: fromCents(debit),
          total_credit: fromCents(credit),
          difference: fromCents(Math.abs(debit - credit)),
          balanced: debit === credit,
          valid,
        });
      }
      for (const line of lines) entryOfRow.set(line.row_number, { period, date });
    }

    const fileBroken = issues.some((i) => i.severity === 'error');
    const rows: BulkPreparedRow[] = parsed.map((line) => {
      const entry = entryOfRow.get(line.row_number);
      const account = line.account_code ? accountByCode.get(line.account_code) : null;
      const ok = !fileBroken && line.issues.length === 0;
      return {
        row_number: line.row_number,
        action: ok ? 'create' : 'error',
        issues: line.issues,
        data: {
          reference: line.reference,
          entry_date: line.entry_date,
          entry_description: line.entry_description,
          account_id: account?.id ?? null,
          account_code: line.account_code,
          account_name: account?.name ?? null,
          line_description: line.line_description,
          debit: fromCents(line.debit_cents),
          credit: fromCents(line.credit_cents),
          third_party_document_type: line.third_party_document_type,
          third_party_tax_id: line.third_party_tax_id,
          third_party_dv: line.third_party_dv,
          third_party_name: line.third_party_name,
          fiscal_period_id: entry?.period?.id ?? null,
          period_name: entry?.period?.name ?? null,
        },
      };
    });

    const totalDebit = parsed.reduce((sum, l) => sum + l.debit_cents, 0);
    const totalCredit = parsed.reduce((sum, l) => sum + l.credit_cents, 0);
    const meta: JournalImportMeta = {
      kind: openingMode ? 'opening_balances' : 'journal_entries',
      opening_balance_date: openingDate,
      entries,
      totals: {
        entries: entries.length,
        lines: parsed.length,
        total_debit: fromCents(totalDebit),
        total_credit: fromCents(totalCredit),
        difference: fromCents(Math.abs(totalDebit - totalCredit)),
        balanced: totalDebit === totalCredit,
      },
    };

    return {
      rows,
      issues,
      duplicates: [],
      pending_decisions: [],
      handler_meta: meta as unknown as Record<string, unknown>,
    };
  }

  async applyPage(
    _session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    _options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const byReference = new Map<string, BulkPreparedRow[]>();
    for (const row of rows) {
      const reference = String(row.data.reference ?? '');
      const list = byReference.get(reference) ?? [];
      list.push(row);
      byReference.set(reference, list);
    }
    const entries: ImportedJournalEntry[] = [...byReference.entries()].map(
      ([reference, lines]) => ({
        reference,
        fiscal_period_id: Number(lines[0].data.fiscal_period_id),
        entry_date: String(lines[0].data.entry_date),
        description:
          (lines.find((l) => l.data.entry_description)?.data
            .entry_description as string | undefined) ?? null,
        lines: lines.map((l) => ({
          account_id: Number(l.data.account_id),
          description: (l.data.line_description as string | null) ?? null,
          debit_amount: Number(l.data.debit ?? 0),
          credit_amount: Number(l.data.credit ?? 0),
          third_party_document_type:
            (l.data.third_party_document_type as string | null) ?? null,
          third_party_tax_id: (l.data.third_party_tax_id as string | null) ?? null,
          third_party_dv: (l.data.third_party_dv as string | null) ?? null,
          third_party_name: (l.data.third_party_name as string | null) ?? null,
        })),
      }),
    );

    // All or nothing: a failure throws before or inside one transaction.
    // Rule failures carry their own Spanish message; anything else (database)
    // is reported without its raw, internal text.
    let created: Awaited<ReturnType<JournalEntriesService['importEntries']>>;
    try {
      created = await this.journalEntries.importEntries(entries);
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      throw new Error(
        'la base de datos no aceptó la escritura y no se guardó ningún asiento',
      );
    }
    const numberByReference = new Map(created.map((c) => [c.reference, c.entry_number]));
    return rows.map((row) => ({
      row: row.row_number,
      status: 'created' as const,
      label: numberByReference.get(String(row.data.reference ?? '')),
    }));
  }

  private parseRow(
    row_number: number,
    m: Record<string, string>,
    openingMode: boolean,
    openingDate: string | null,
  ): ParsedLine {
    const issues: BulkImportRowIssue[] = [];
    const reference = openingMode
      ? OPENING_BALANCE_REFERENCE
      : text(m['entry_reference'], 40);
    if (!reference) {
      issues.push(
        rowError(row_number, 'entry_reference', 'ENTRY_REFERENCE_REQUIRED', 'Falta el número de asiento.'),
      );
    }

    let entry_date: string | null = openingDate;
    if (!openingMode) {
      const rawDate = text(m['entry_date']);
      entry_date = rawDate ? this.mapper.parseIsoDate(rawDate) : null;
      if (!rawDate) {
        issues.push(rowError(row_number, 'entry_date', 'ENTRY_DATE_REQUIRED', 'Falta la fecha del asiento.'));
      } else if (!entry_date) {
        issues.push(
          rowError(row_number, 'entry_date', 'ENTRY_DATE_INVALID', `La fecha «${rawDate}» no es válida: usa AAAA-MM-DD.`),
        );
      }
    }

    const account_code = text(m['account_code'], 20)?.replace(/\s+/g, '') ?? null;
    if (!account_code) {
      issues.push(rowError(row_number, 'account_code', 'ACCOUNT_REQUIRED', 'Falta el código de la cuenta.'));
    }

    const amount = (field: 'debit' | 'credit', label: string): number => {
      const raw = text(m[field]);
      if (!raw) return 0;
      const value = this.mapper.parseMoney(raw);
      if (value === null) {
        issues.push(rowError(row_number, field, 'AMOUNT_INVALID', `El ${label} «${raw}» no es un valor válido.`));
        return 0;
      }
      if (value < 0) {
        issues.push(rowError(row_number, field, 'AMOUNT_NEGATIVE', `El ${label} va en positivo.`));
        return 0;
      }
      return toCents(value);
    };
    const debit_cents = amount('debit', 'débito');
    const credit_cents = amount('credit', 'crédito');
    if (!issues.some((i) => i.code.startsWith('AMOUNT_'))) {
      if (debit_cents > 0 && credit_cents > 0) {
        issues.push(
          rowError(row_number, 'debit', 'LINE_BOTH_SIDES', 'La línea trae débito y crédito: cada línea va por un solo lado.'),
        );
      } else if (debit_cents === 0 && credit_cents === 0) {
        issues.push(rowError(row_number, 'debit', 'LINE_EMPTY', 'La línea no trae valor en débito ni en crédito.'));
      }
    }

    const taxId = text(m['third_party_tax_id'], 50)?.replace(/[.\s]/g, '') ?? null;
    const docType = text(m['third_party_document_type'], 10)?.toUpperCase() ?? null;
    const dv = text(m['third_party_dv'], 1);

    return {
      row_number,
      reference,
      entry_date,
      entry_description: text(m['entry_description']),
      account_code,
      line_description: text(m['line_description']),
      debit_cents,
      credit_cents,
      third_party_document_type: docType,
      third_party_tax_id: taxId,
      third_party_dv: dv,
      third_party_name: text(m['third_party_name'], 255),
      issues,
    };
  }
}

const FIELD_LABELS: Record<string, string> = {
  entry_reference: 'Número de asiento',
  entry_date: 'Fecha',
  account_code: 'Código de cuenta',
  debit: 'Débito',
  credit: 'Crédito',
};
const fieldLabel = (field: string) => FIELD_LABELS[field] ?? field;

function rowError(
  row: number,
  field: string | undefined,
  code: string,
  message: string,
): BulkImportRowIssue {
  return { row, ...(field ? { field } : {}), code, message, severity: 'error' };
}

/** Day inside the period (date-only, as entry_date is stored). */
function inPeriod(day: string, start: Date | string, end: Date | string): boolean {
  const from = new Date(start).toISOString().slice(0, 10);
  const to = new Date(end).toISOString().slice(0, 10);
  return day >= from && day <= to;
}
