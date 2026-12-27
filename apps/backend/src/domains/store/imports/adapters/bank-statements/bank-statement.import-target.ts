import { createHash } from 'crypto';
import { HttpException, Logger } from '@nestjs/common';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../../common/errors';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BankAccountsService } from '../../../accounting/bank-reconciliation/bank-accounts.service';
import type { BankTransactionsService } from '../../../accounting/bank-reconciliation/bank-transactions.service';
import type { ParsedTransaction } from '../../../accounting/bank-reconciliation/parsers/interfaces/parsed-transaction.interface';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import {
  BANK_STATEMENT_IMPORT_FIELDS,
  BANK_STATEMENT_MAX_DESCRIPTION,
  BANK_STATEMENT_MAX_TEXT,
  BANK_STATEMENT_UNREADABLE_PREFIX,
} from '../../extract/tabular/bank-statement.fields';
import { cellText, parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { STAGING_IGNORED_TABLE_STATUSES } from '../../staging/staging.types';
import { contextStoreId } from '../import-adapter.helpers';

/**
 * Bank statements target of the universal importer (odd/tasks/importador-
 * universal.md §5.3.1 row «Extractos», H17, §9.3 row `bank_statement`;
 * unit u3-14).
 *
 * - Writes through the SAME writer as «Importar extracto» of Bancos (C1, D4):
 *   `BankTransactionsService.insertParsedTransactions(…, { tx })`, which
 *   inserts with `createManyAndReturn({ skipDuplicates: true })` inside the
 *   runner's page transaction and recalculates the balance there
 *   (`updateBalance(…, tx)`). One item `created` per id it returns.
 * - Account: the row's «Cuenta bancaria» column, else the table card
 *   `bank_account` (id), else the only active account the store can load
 *   into. Only accounts with `can_edit ≠ false` (same rule as the legacy
 *   path, `BankAccountsService.findOne`).
 * - A row without a file id gets `imp:` + sha256(account, date, signed
 *   amount, description, reference, ordinal of the repeated row): reloading
 *   the same file never duplicates. A row whose FILE id is empty is also
 *   compared with the account's transactions the importer did not derive an
 *   id for (`external_id` NULL, or an id of the legacy parsers) by date,
 *   amount, type, description and reference: the k-th repeated row is
 *   «ya estaba» while the account has k such transactions. Both kinds of
 *   duplicate → `skipped` «Ya estaba en Vendix».
 * - Undo (D2): deletes, in the item's transaction, the imported
 *   transactions that are still unreconciled and recalculates the balance
 *   with `updateBalance(…, tx)`. Reconciled (`is_reconciled` or a
 *   `bank_reconciliation_matches` row) → blocked `entry_reconciled`.
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/**
 * Decision card of the table with the chosen account id (scope: «tarjeta si
 * hay varias»). PENDING OUTSIDE THIS UNIT (BLOQUEO u3-14 → parent, contract
 * u0-03 + §14.5, card producer u2-04): `bank_account` is not yet in the
 * closed `IMPORT_DECISION_KINDS` and nothing produces the card, so today it
 * is never set. Until then a store with several accounts loads by the
 * «Cuenta bancaria» column or the statement's own number; a row with
 * neither is an error that blocks «Cargar» (`decision_required`).
 */
export const BANK_STATEMENT_ACCOUNT_DECISION = 'bank_account';

/**
 * The account id the card chose, if any. Read by string key because the
 * kind is not in the contract yet (see above); once it is, this becomes
 * `decisions?.bank_account` with no cast.
 */
function chosenAccountOf(decisions: unknown): string | undefined {
  const chosen = (decisions as Partial<Record<string, string>> | undefined)?.[BANK_STATEMENT_ACCOUNT_DECISION];
  return typeof chosen === 'string' ? chosen : undefined;
}

/** Target key of the bank-statement tables (`import_tables.target_key`). */
const BANK_STATEMENT_TARGET_KEY = 'bank_statement';

/** Text of a duplicate row (skipped): the same as the preview shows. */
export const BANK_STATEMENT_ALREADY_IN_VENDIX = 'Ya estaba en Vendix';

/** Prefix of the ids the importer derives for rows without one. */
export const BANK_STATEMENT_GENERATED_ID_PREFIX = 'imp:';

/** Columns of `bank_transactions` kept in `after` (and `after_hash`). */
export const BANK_STATEMENT_TRACKED_COLUMNS = [
  'bank_account_id',
  'transaction_date',
  'amount',
  'type',
  'description',
  'reference',
  'external_id',
] as const;

/** Copy keys of the undo outcomes (the history screen builds the text, §4.4). */
export const BANK_STATEMENT_REVERT_MESSAGE_KEYS = {
  removed: 'imports.revert.bank_statement.removed',
} as const;

/** Column limits of `bank_transactions` (schema.prisma). */
const MAX_AMOUNT = 9_999_999_999.99; // Decimal(12, 2)
const MAX_DESCRIPTION = BANK_STATEMENT_MAX_DESCRIPTION;
const MAX_TEXT = BANK_STATEMENT_MAX_TEXT;

export { BANK_STATEMENT_IMPORT_FIELDS };

const RELATIONS: readonly RelationSpec[] = [];

// ─── Helpers ────────────────────────────────────────────────────────────────

type RawClient = Parameters<typeof importScopedQueryRaw>[0];

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

function text(value: unknown): string | null {
  const out = cellText(value);
  return out === '' ? null : out;
}

function money(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'invalid';
  const raw = cellText(value);
  if (raw === '') return null;
  const parsed = parseNumberCell(raw);
  return parsed === null ? 'invalid' : parsed;
}

function isoDate(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString().slice(0, 10);
  }
  const raw = cellText(value);
  if (raw === '') return null;
  const withTime = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(raw);
  return parseDateCell(withTime ? withTime[1] : raw, 'dmy') ?? 'invalid';
}

const DEBIT_WORDS = new Set(['d', 'db', 'dr', 'deb', 'debito', 'debit', 'cargo', 'retiro', 'egreso', 'salida', '-']);
const CREDIT_WORDS = new Set(['c', 'cr', 'cred', 'credito', 'credit', 'abono', 'deposito', 'ingreso', 'entrada', '+']);

function looseKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function movementType(value: unknown): 'debit' | 'credit' | null | 'invalid' {
  const raw = text(value);
  if (raw === null) return null;
  const key = looseKey(raw).replace(/\.$/, '');
  if (DEBIT_WORDS.has(key)) return 'debit';
  if (CREDIT_WORDS.has(key)) return 'credit';
  return 'invalid';
}

const twoDecimals = (n: number): boolean => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;

/** Digits and letters only: «123-456789-01» = «12345678901». */
const accountKey = (value: string): string => looseKey(value).replace(/[^a-z0-9]/g, '');

const toId = (value: unknown): number => Number(value);

/**
 * Runs of whitespace, for Postgres `regexp_replace`: the same characters as
 * JS `\s` (what `cellText` collapses), listed explicitly so the comparison
 * does not depend on the database locale.
 */
export const BANK_STATEMENT_SQL_WHITESPACE = '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+';

/**
 * Shape of the ids the legacy parsers derive themselves when the bank gives
 * none (CSV and MT940: the first 16 hex of a sha256). Only a pre-filter:
 * `isLegacyDerivedBankId` then requires the id to be exactly the hash the
 * legacy parser would derive from the stored movement, so a real bank id
 * that merely looks like this (a 16-hex FITID) is never compared by content.
 */
const LEGACY_DERIVED_ID_PATTERN = '^[0-9a-f]{16}$';

const legacyHash = (raw: string): string => createHash('sha256').update(raw).digest('hex').substring(0, 16);

/**
 * Whether `externalId` is the id a legacy parser of Bancos derived for this
 * stored movement (not a real bank id). Mirrors, without editing them,
 * `CsvStatementParser.generateExternalId` (`date|amount|description`) and
 * `Mt940StatementParser.generateExternalId` (`date|D/C mark|amount|reference`).
 * The legacy date is a midnight built by the parser: local (`new Date(y, m, d)`)
 * or UTC (`new Date('YYYY-MM-DD')`), so both are tried.
 */
export function isLegacyDerivedBankId(
  externalId: string,
  movement: { date: string; type: 'debit' | 'credit'; amount: string; description: string; reference: string | null },
): boolean {
  if (!/^[0-9a-f]{16}$/.test(externalId)) return false;
  const [y, m, d] = movement.date.split('-').map(Number);
  const isoDates = [new Date(y, m - 1, d).toISOString(), new Date(Date.UTC(y, m - 1, d)).toISOString()];
  const amount = Number(movement.amount);
  const marks = movement.type === 'credit' ? ['C', 'RD'] : ['D', 'RC'];
  for (const iso of isoDates) {
    if (legacyHash(`${iso}|${amount}|${movement.description}`) === externalId) return true;
    for (const mark of marks) {
      if (legacyHash(`${iso}|${mark}|${amount}|${movement.reference ?? ''}`) === externalId) return true;
    }
  }
  return false;
}

/**
 * Account of the statement number: the same digits and letters, ignoring
 * separators and leading zeros («001-234567-89» = «00123456789»,
 * «0009876543» = «9876543»). Only an exact, single match chooses the
 * account without the person: a masked or partial number («****6789»)
 * chooses nothing and the row asks for the account (high impact, D13).
 */
function accountByStatementNumber(candidates: readonly AccountRef[], statementNumber: string): AccountRef | null {
  const key = statementKey(statementNumber);
  if (key.length < 4) return null;
  const exact = candidates.filter((a) => statementKey(a.account_number) === key);
  return exact.length === 1 ? exact[0] : null;
}

const statementKey = (value: string): string => accountKey(value).replace(/^0+/, '');

/**
 * Warning when the statement's own number (OFX `ACCTID`, MT940 `:25:`)
 * is not the account the row goes to (chosen by the card, the column or
 * the only account): high impact (D13), the person sees it before loading.
 * A masked number («****6789») only has to match the end of the account.
 */
function statementAccountMismatch(row: { parsed: ParsedBankRow; account: AccountRef }): ImportRowIssue | null {
  const statement = row.parsed.statement_account;
  if (!statement) return null;
  const key = statementKey(statement);
  if (key.length < 4 || statementKey(row.account.account_number).endsWith(key)) return null;
  return issue(
    'bank_account',
    'statement_account_mismatch',
    `El extracto es de la cuenta ${statement} y lo vas a cargar en «${row.account.name}» (${row.account.account_number}); revisa que sea la cuenta correcta`,
    'warning',
  );
}

function rowsOf<T>(db: unknown, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db as RawClient, query);
}

/** Business error of the writer or the account rule, not a database failure. */
function httpErrorCode(error: unknown): string | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse() as { error_code?: unknown } | string;
  return typeof response === 'object' && typeof response?.error_code === 'string'
    ? response.error_code
    : 'http_error';
}

/** What a row asks for, already checked. */
export interface ParsedBankRow {
  date: string;
  value_date: string | null;
  description: string;
  /** Always positive; the direction is `type`. */
  amount: number;
  type: 'debit' | 'credit';
  reference: string | null;
  /** Id written in the file (`null` when the file has none). */
  file_external_id: string | null;
  counterparty: string | null;
  bank_account: string | null;
  /** Account number the statement itself carries (OFX `ACCTID`, MT940 `:25:`). */
  statement_account: string | null;
}

/** Account the store can load into (`can_edit ≠ false`). */
interface AccountRef {
  id: number;
  name: string;
  account_number: string;
}

/** The accounts a table can use and the chosen one. */
interface AccountCatalog {
  /** Active accounts of the store the person can load into. */
  candidates: AccountRef[];
  /** Table card `bank_account` (id). */
  decided: string | null;
}

type AccountResolution = { account: AccountRef } | { issue: ImportRowIssue };

/** Key of a movement for the ordinal and the legacy comparison. */
function tupleKey(accountId: number, row: ParsedBankRow): string {
  return JSON.stringify([
    accountId,
    row.date,
    row.type,
    row.amount.toFixed(2),
    row.description,
    row.reference ?? '',
  ]);
}

/**
 * `imp:` + sha256(account, date, signed amount, description, reference,
 * ordinal of the repeated row) — stable across reloads of the same file.
 */
export function bankStatementGeneratedId(accountId: number, row: ParsedBankRow, ordinal: number): string {
  const signed = (row.type === 'debit' ? -row.amount : row.amount).toFixed(2);
  const digest = createHash('sha256')
    .update(JSON.stringify([accountId, row.date, signed, row.description, row.reference ?? '', ordinal]))
    .digest('hex');
  return `${BANK_STATEMENT_GENERATED_ID_PREFIX}${digest}`;
}

/** Place of a row in its file: page or sheet, table of the page, row number. */
type FilePosition = number[];

/**
 * (page or sheet, table of the page) of a table by its opaque key: `s<n>`
 * (sheet), `p<n>` / `p<n>t<k>` (PDF text, u4-01), `ai-p<n>` / `ai-p<n>-t<k>`
 * (read by AI, u4-02). An unknown key goes first; ties keep the row id.
 */
export function tableFilePosition(tableKey: string): [number, number] {
  const match = /^(?:ai-)?[a-z](\d+)(?:-?t(\d+))?$/.exec(tableKey);
  if (!match) return [0, 0];
  return [Number(match[1]), match[2] ? Number(match[2]) : 1];
}

function compareFilePositions(a: FilePosition, b: FilePosition): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Run, table and tenant a set of rows is planned for. */
interface PlanTarget {
  storeId: number;
  organizationId: number;
  /** `null` when the caller did not say (validation of a loose subset). */
  runId: number | null;
  tableId: string;
}

/** One row ready to be written (or recognised as a duplicate). */
interface PlannedRow {
  row: ImportStagingRow;
  parsed: ParsedBankRow;
  account: AccountRef;
  external_id: string;
  /** 1-based position among the identical rows of the file (no file id). */
  ordinal: number;
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class BankStatementImportTarget implements ImportTargetHandler {
  private readonly logger = new Logger(BankStatementImportTarget.name);

  readonly key = 'bank_statement' as const;
  readonly movements: readonly MovementKind[] = ['bank_statement'];
  readonly fields = BANK_STATEMENT_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  readonly dependsOn = [] as const;
  /** Two rows with the same bank id are the same movement. */
  readonly matchKeys = [['external_id']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.bank_statement.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.bank_statement.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** The writer takes `ctx.tx` (§5.3.1). */
  readonly undo = 'exact' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly transactions: BankTransactionsService,
    private readonly accounts: BankAccountsService,
  ) {}

  /** D13 / K23: bank statements are accounting (high impact, Vex hands off). */
  impact(): 'high' {
    return 'high';
  }

  /**
   * What makes two movements without a file id identical, before knowing their
   * account; `null` when the row has its own id or is not a movement yet.
   * «Dividir en 2» (§12.1) keeps the rows with the same key in one part.
   */
  twinKey(data: Record<string, unknown>): string | null {
    const { parsed } = this.parse(data);
    return parsed && parsed.file_external_id === null ? tupleKey(0, parsed) : null;
  }

  // ── Parsing ────────────────────────────────────────────────────────────────

  parse(data: Record<string, unknown>): { parsed?: ParsedBankRow; issues: ImportRowIssue[] } {
    const issues: ImportRowIssue[] = [];
    const date = isoDate(data.transaction_date);
    if (date === null) issues.push(issue('transaction_date', 'required', 'La fecha es obligatoria'));
    else if (date === 'invalid') issues.push(issue('transaction_date', 'invalid', 'La fecha no es válida; usa día/mes/año'));
    const valueDate = isoDate(data.value_date);
    if (valueDate === 'invalid') issues.push(issue('value_date', 'invalid', 'La fecha valor no es válida; usa día/mes/año'));

    const description = text(data.description);
    if (!description) issues.push(issue('description', 'required', 'La descripción es obligatoria'));
    else if (description.startsWith(BANK_STATEMENT_UNREADABLE_PREFIX)) {
      issues.push(issue('description', 'unreadable_line', 'Esta línea del extracto no se pudo leer: escribe la descripción real del movimiento o excluye la fila'));
    } else if (description.length > MAX_DESCRIPTION) {
      issues.push(issue('description', 'too_long', `La descripción supera ${MAX_DESCRIPTION} caracteres`));
    }

    const amountOf = this.amountAndType(data, issues);

    const reference = text(data.reference);
    if (reference && reference.length > MAX_TEXT) issues.push(issue('reference', 'too_long', `La referencia supera ${MAX_TEXT} caracteres`));
    const externalId = text(data.external_id);
    if (externalId && externalId.length > MAX_TEXT) {
      issues.push(issue('external_id', 'too_long', `El ID de transacción supera ${MAX_TEXT} caracteres`));
    } else if (externalId?.startsWith(BANK_STATEMENT_GENERATED_ID_PREFIX)) {
      issues.push(issue('external_id', 'invalid', `El ID de transacción no puede empezar por «${BANK_STATEMENT_GENERATED_ID_PREFIX}»`));
    }
    const counterparty = text(data.counterparty);
    if (counterparty && counterparty.length > MAX_TEXT) {
      issues.push(issue('counterparty', 'too_long', `La contraparte supera ${MAX_TEXT} caracteres`));
    }
    if (issues.length > 0 || !amountOf) return { issues };
    return {
      parsed: {
        date: date as string,
        value_date: (valueDate as string | null) ?? null,
        description: description as string,
        amount: amountOf.amount,
        type: amountOf.type,
        reference,
        file_external_id: externalId,
        counterparty,
        bank_account: text(data.bank_account),
        statement_account: text(data.statement_account),
      },
      issues,
    };
  }

  /**
   * Débito / Crédito columns, or Valor with its Tipo, or a signed Valor
   * (negative leaves the account). Always a positive amount plus a type.
   */
  private amountAndType(
    data: Record<string, unknown>,
    issues: ImportRowIssue[],
  ): { amount: number; type: 'debit' | 'credit' } | null {
    const debit = money(data.debit);
    const credit = money(data.credit);
    const amount = money(data.amount);
    const type = movementType(data.type);
    for (const [field, value] of [['debit', debit], ['credit', credit], ['amount', amount]] as const) {
      if (value === 'invalid') issues.push(issue(field, 'invalid', 'El valor no es un número válido'));
    }
    if (type === 'invalid') issues.push(issue('type', 'invalid', 'El tipo debe ser Débito o Crédito'));
    if (debit === 'invalid' || credit === 'invalid' || amount === 'invalid' || type === 'invalid') return null;

    let result: { amount: number; type: 'debit' | 'credit' } | null = null;
    const d = debit ?? 0;
    const c = credit ?? 0;
    if (d !== 0 && c !== 0) {
      issues.push(issue('debit', 'both_sides', 'La fila tiene débito y crédito a la vez; deja solo uno'));
      return null;
    }
    if (d !== 0) result = { amount: Math.abs(d), type: 'debit' };
    else if (c !== 0) result = { amount: Math.abs(c), type: 'credit' };
    else if (amount !== null && amount !== 0) {
      result = { amount: Math.abs(amount), type: type ?? (amount < 0 ? 'debit' : 'credit') };
    }
    if (!result) {
      issues.push(issue(debit !== null || credit !== null ? 'debit' : 'amount', 'required', 'Indica el valor del movimiento (débito, crédito o valor distinto de 0)'));
      return null;
    }
    if (result.amount > MAX_AMOUNT || !twoDecimals(result.amount)) {
      issues.push(issue(debit !== null || credit !== null ? result.type : 'amount', 'invalid', 'El valor debe tener máximo dos decimales y ser menor a 10.000 millones'));
      return null;
    }
    return result;
  }

  // ── Accounts ───────────────────────────────────────────────────────────────

  /** Active accounts of the store with `can_edit ≠ false` (legacy rule). */
  private async accountCatalog(decided: string | null | undefined): Promise<AccountCatalog> {
    const all = (await this.accounts.findAll({ status: 'active' })) as Array<{
      id: number;
      name: string;
      account_number: string;
      can_edit?: boolean;
    }>;
    return {
      candidates: all
        .filter((a) => a.can_edit !== false)
        .map((a) => ({ id: toId(a.id), name: a.name, account_number: a.account_number })),
      decided: decided === undefined || decided === null || decided === '' ? null : String(decided),
    };
  }

  /**
   * Account of a row: its column (number or name), else the table card,
   * else the single account the statement's own number matches (OFX
   * `ACCTID`, MT940 `:25:`), else the only candidate. An id the card names that is not a candidate
   * is checked with `findOne` (another store → not found; `can_edit = false`
   * → the legacy «administrada por la organización»).
   */
  private async resolveAccount(
    catalog: AccountCatalog,
    column: string | null,
    checked: Map<number, AccountResolution>,
    statementNumber: string | null = null,
  ): Promise<AccountResolution> {
    if (column) {
      const key = accountKey(column);
      const byNumber = catalog.candidates.filter((a) => accountKey(a.account_number) === key);
      const found = byNumber.length > 0 ? byNumber : catalog.candidates.filter((a) => looseKey(a.name) === looseKey(column));
      if (found.length === 1) return { account: found[0] };
      return {
        issue:
          found.length > 1
            ? issue('bank_account', 'ambiguous', `Hay varias cuentas «${column}»; escribe el número de la cuenta en lugar del nombre`)
            : issue('bank_account', 'not_found', `La cuenta «${column}» no existe en esta tienda o no se puede cargar en ella`),
      };
    }
    if (catalog.decided !== null) {
      const id = Number(catalog.decided);
      if (!Number.isSafeInteger(id) || id <= 0) {
        return { issue: issue('bank_account', 'not_found', 'La cuenta bancaria elegida ya no existe en esta tienda') };
      }
      const known = checked.get(id);
      if (known) return known;
      const resolution = await this.checkAccount(id, catalog);
      checked.set(id, resolution);
      return resolution;
    }
    if (statementNumber) {
      const byStatement = accountByStatementNumber(catalog.candidates, statementNumber);
      if (byStatement) return { account: byStatement };
    }
    if (catalog.candidates.length === 1) return { account: catalog.candidates[0] };
    if (catalog.candidates.length === 0) {
      return { issue: issue('bank_account', 'not_found', 'La tienda no tiene cuentas bancarias activas en las que puedas cargar movimientos') };
    }
    return {
      // An error, not a warning: the table cannot be confirmed while no row
      // knows its account (`can_confirm` needs loadable rows), instead of
      // confirming a table whose every row would fail at load.
      issue: issue(
        'bank_account',
        'decision_required',
        'La tienda tiene varias cuentas bancarias: escribe en la columna «Cuenta bancaria» el número de la cuenta de estos movimientos',
      ),
    };
  }

  /** The card's account through the legacy rule (`findOne` + `can_edit`). */
  private async checkAccount(id: number, catalog: AccountCatalog): Promise<AccountResolution> {
    const candidate = catalog.candidates.find((a) => a.id === id);
    try {
      const account = (await this.accounts.findOne(id)) as {
        id: number;
        name: string;
        account_number: string;
        can_edit?: boolean;
        status?: string;
      };
      if (account.can_edit === false) {
        return { issue: issue('bank_account', 'bank_account_org_managed', ErrorCodes.BANK_ACCOUNT_ORG_MANAGED.devMessage) };
      }
      // Same rule as the catalog: only active accounts take movements here.
      if (!candidate && account.status !== undefined && account.status !== 'active') {
        return { issue: issue('bank_account', 'inactive', `La cuenta «${account.name}» no está activa; actívala en Bancos o elige otra`) };
      }
      return candidate ? { account: candidate } : { account: { id: toId(account.id), name: account.name, account_number: account.account_number } };
    } catch (error) {
      const code = httpErrorCode(error);
      if (code === null) throw error;
      return { issue: issue('bank_account', 'not_found', 'La cuenta bancaria elegida no existe en esta tienda') };
    }
  }

  // ── Duplicates ─────────────────────────────────────────────────────────────

  /**
   * Ordinal of every row without a file id among the identical rows of the
   * FILE (1-based, in file order): the given rows plus every OTHER row of
   * the bank-statement tables of the same source (a PDF or a scan is one
   * table per page, `p<n>` / `ai-p<n>`) that comes before them, ordered by
   * (page, table of the page, row number). Any status: the ordinal is a
   * property of the file, so reloading it gives the same ids, and two equal
   * movements on both sides of a page break never share one. Without a run
   * only the given rows count.
   *
   * In part 2 of «Dividir en 2» the rows of part 1 of the same file count in
   * their place too, also the ones of a sheet left out. The cut leaves
   * identical rows in one part; when some became identical afterwards (a cell
   * or a column changed in Revisar), the ordinals part 1 loads with are taken.
   */
  private async ordinals(
    db: unknown,
    target: PlanTarget,
    planned: Array<Omit<PlannedRow, 'external_id' | 'ordinal'>>,
    resolveOther: (data: Record<string, unknown>) => Promise<AccountRef | null>,
  ): Promise<Map<number, number>> {
    const pending = planned.filter((p) => p.parsed.file_external_id === null);
    if (pending.length === 0) return new Map();
    type Entry = { id: number; position: FilePosition; key: string; own: boolean; previous?: boolean; loads?: boolean };
    let ownTable: { table_key: string; source_id: number; split_part: number | null } | undefined;
    let previous: { run_id: number; source_id: number }[] = [];
    if (target.runId !== null) {
      [ownTable] = await rowsOf<{ table_key: string; source_id: number; split_part: number | null }>(
        db,
        importScopedSql`
          SELECT t."table_key", t."source_id", r."split_part"
          FROM "import_tables" t
          JOIN "import_runs" r ON r."id" = t."run_id" AND r."store_id" = t."store_id"
          WHERE ${tenantSql({ store_id: target.storeId }, 't')}
            AND t."run_id" = ${target.runId} AND t."id"::text = ${target.tableId}`,
      );
      if ((ownTable?.split_part ?? 1) > 1) previous = await this.previousPart(db, target.storeId, (ownTable as { source_id: number }).source_id);
    }
    const ownTablePosition = ownTable ? tableFilePosition(ownTable.table_key) : [0, 0];
    const timeline: Entry[] = pending.map((p) => ({
      id: p.row.id,
      // Without a run the given rows keep their staging order.
      position: ownTable ? [...ownTablePosition, p.row.row_number] : [0, 0, p.row.id],
      key: tupleKey(p.account.id, p.parsed),
      own: true,
    }));
    if (target.runId !== null && ownTable) {
      const ownIds = new Set(planned.map((p) => p.row.id));
      const byId = new Map(timeline.map((e) => [e.id, e]));
      const descriptions = [...new Set(pending.map((p) => p.parsed.description))];
      const others = await rowsOf<{
        id: string;
        row_number: number;
        table_key: string;
        source_id: number;
        table_status: string;
        excluded: boolean;
        data: Record<string, unknown> | null;
      }>(
        db,
        importScopedSql`
          SELECT s."id"::text AS id, s."row_number", t."table_key", t."source_id", t."status" AS table_status, s."excluded", s."data"
          FROM "import_staging_rows" s
          JOIN "import_tables" t ON t."id" = s."table_id" AND t."run_id" = s."run_id"
          WHERE ${tenantSql({ store_id: target.storeId }, 's')}
            AND s."run_id" = ANY(${[target.runId, ...previous.map((p) => p.run_id)]}::int[])
            AND t."source_id" = ANY(${[ownTable.source_id, ...previous.map((p) => p.source_id)]}::int[])
            AND (t."id"::text = ${target.tableId} OR t."target_key" = ${BANK_STATEMENT_TARGET_KEY})
            AND btrim(regexp_replace(s."data"->>'description', ${BANK_STATEMENT_SQL_WHITESPACE}, ' ', 'g')) = ANY(${descriptions}::text[])`,
      );
      for (const row of others) {
        const id = Number(row.id);
        const position: FilePosition = [...tableFilePosition(row.table_key), Number(row.row_number)];
        if (ownIds.has(id)) {
          // The given rows take their place in the file from the staging.
          const own = byId.get(id);
          if (own) own.position = position;
          continue;
        }
        const data = row.data ?? {};
        const parsed = this.parse(data).parsed;
        if (!parsed || parsed.file_external_id !== null) continue;
        const account = await resolveOther(data);
        if (!account) continue;
        timeline.push({
          id,
          position,
          key: tupleKey(account.id, parsed),
          own: false,
          previous: Number(row.source_id) !== Number(ownTable.source_id),
          loads: !row.excluded && !STAGING_IGNORED_TABLE_STATUSES.includes(row.table_status),
        });
      }
    }
    timeline.sort((a, b) => compareFilePositions(a.position, b.position) || a.id - b.id);
    const counter = () => {
      const counts = new Map<string, number>();
      return (key: string): number => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return counts.get(key) as number;
      };
    };
    // Part 1 counted its own rows alone: those ordinals are already its movements.
    const taken = new Set<string>();
    const inPrevious = counter();
    for (const entry of timeline) {
      if (!entry.previous) continue;
      const ordinal = inPrevious(entry.key);
      if (entry.loads) taken.add(`${ordinal}|${entry.key}`);
    }
    const out = new Map<number, number>();
    const inFile = counter();
    for (const entry of timeline) {
      let ordinal = inFile(entry.key);
      if (entry.previous) continue;
      while (taken.has(`${ordinal}|${entry.key}`)) ordinal += 1;
      taken.add(`${ordinal}|${entry.key}`);
      if (entry.own) out.set(entry.id, ordinal);
    }
    return out;
  }

  /** The same file in the parts of «Dividir en 2» before this one: they copy it with its hash and its upload time. */
  private previousPart(db: unknown, storeId: number, sourceId: number): Promise<{ run_id: number; source_id: number }[]> {
    return rowsOf<{ run_id: number; source_id: number }>(
      db,
      importScopedSql`
        SELECT o."run_id", o."id" AS source_id
        FROM "import_sources" f
        JOIN "import_runs" r ON r."id" = f."run_id" AND r."store_id" = f."store_id"
        JOIN "import_runs" p ON p."store_id" = r."store_id" AND p."split_group_id" = r."split_group_id" AND p."split_part" < r."split_part"
        JOIN "import_sources" o ON o."run_id" = p."id" AND o."store_id" = p."store_id" AND o."sha256" = f."sha256"
          AND date_trunc('milliseconds', o."created_at") = date_trunc('milliseconds', f."created_at")
        WHERE ${tenantSql({ store_id: storeId }, 'f')} AND f."id" = ${sourceId}`,
    );
  }

  /** `external_id`s of `ids` that already exist in each account. */
  private async existingIds(db: unknown, organizationId: number, byAccount: Map<number, string[]>): Promise<Set<string>> {
    const found = new Set<string>();
    for (const [accountId, ids] of byAccount) {
      if (ids.length === 0) continue;
      const rows = await rowsOf<{ external_id: string }>(
        db,
        importScopedSql`
          SELECT t."external_id" FROM "bank_transactions" t
          JOIN "bank_accounts" b ON b."id" = t."bank_account_id"
          WHERE ${tenantSql({ organization_id: organizationId }, 'b')}
            AND t."bank_account_id" = ${accountId} AND t."external_id" = ANY(${ids}::text[])`,
      );
      for (const r of rows) found.add(`${accountId}|${r.external_id}`);
    }
    return found;
  }

  /**
   * Transactions of the account the importer did not derive an id for, by
   * (date, type, amount, description, reference): how many of each. That is
   * `external_id` NULL (legacy path without a bank id, H17) and also the ids
   * the legacy parsers derive themselves (CSV and MT940 hash their own: 16
   * hex, and only when it is exactly that hash: `isLegacyDerivedBankId`),
   * so a statement loaded by «Importar extracto» and then by the
   * importer without a bank id never doubles. Movements with a real bank id
   * (OFX `FITID`, an id column) are NOT compared: a row without id that
   * happens to look like one of them is still a movement of its own. Rows
   * WITH a file id are never compared this way: the unique
   * `(bank_account_id, external_id)` decides them.
   */
  private async legacyCounts(db: unknown, organizationId: number, planned: PlannedRow[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const byAccount = new Map<number, PlannedRow[]>();
    for (const p of planned) {
      if (p.parsed.file_external_id !== null) continue;
      byAccount.set(p.account.id, [...(byAccount.get(p.account.id) ?? []), p]);
    }
    for (const [accountId, rows] of byAccount) {
      const dates = [...new Set(rows.map((p) => p.parsed.date))];
      const found = await rowsOf<{
        transaction_date: string;
        type: 'debit' | 'credit';
        amount: string;
        external_id: string | null;
        raw_description: string;
        raw_reference: string | null;
        description: string;
        reference: string;
      }>(
        db,
        importScopedSql`
          SELECT to_char(t."transaction_date", 'YYYY-MM-DD') AS transaction_date, t."type"::text AS type,
            t."amount"::text AS amount, t."external_id" AS external_id,
            t."description" AS raw_description, t."reference" AS raw_reference,
            btrim(regexp_replace(t."description", ${BANK_STATEMENT_SQL_WHITESPACE}, ' ', 'g')) AS description,
            COALESCE(btrim(regexp_replace(t."reference", ${BANK_STATEMENT_SQL_WHITESPACE}, ' ', 'g')), '') AS reference
          FROM "bank_transactions" t
          JOIN "bank_accounts" b ON b."id" = t."bank_account_id"
          WHERE ${tenantSql({ organization_id: organizationId }, 'b')}
            AND t."bank_account_id" = ${accountId}
            AND (t."external_id" IS NULL OR t."external_id" ~ ${LEGACY_DERIVED_ID_PATTERN})
            AND t."transaction_date" = ANY(${dates}::date[])`,
      );
      for (const r of found) {
        if (
          r.external_id !== null &&
          !isLegacyDerivedBankId(r.external_id, {
            date: r.transaction_date,
            type: r.type,
            amount: r.amount,
            description: r.raw_description,
            reference: r.raw_reference,
          })
        ) {
          continue;
        }
        const key = JSON.stringify([
          accountId,
          r.transaction_date,
          r.type,
          Number(r.amount).toFixed(2),
          r.description,
          r.reference ?? '',
        ]);
        out.set(key, (out.get(key) ?? 0) + 1);
      }
    }
    return out;
  }

  /**
   * Plans a set of rows: account, generated id and whether each one is
   * already in Vendix. Rows that fail come back in `failed`.
   */
  private async plan(
    db: unknown,
    target: PlanTarget,
    stagingRows: ImportStagingRow[],
    catalog: AccountCatalog,
  ): Promise<{
    planned: PlannedRow[];
    failed: Map<number, ImportRowIssue[]>;
    duplicates: Set<number>;
  }> {
    const checked = new Map<number, AccountResolution>();
    const failed = new Map<number, ImportRowIssue[]>();
    const base: Array<Omit<PlannedRow, 'external_id' | 'ordinal'>> = [];
    for (const row of stagingRows) {
      const { parsed, issues } = this.parse(row.data);
      if (!parsed) {
        failed.set(row.id, issues);
        continue;
      }
      const resolution = await this.resolveAccount(catalog, parsed.bank_account, checked, parsed.statement_account);
      if ('issue' in resolution) {
        failed.set(row.id, [resolution.issue]);
        continue;
      }
      base.push({ row, parsed, account: resolution.account });
    }
    const ordinals = await this.ordinals(db, target, base, async (data) => {
      const r = await this.resolveAccount(catalog, text(data.bank_account), checked, text(data.statement_account));
      return 'account' in r ? r.account : null;
    });
    const planned: PlannedRow[] = base.map((p) => {
      const ordinal = ordinals.get(p.row.id) ?? 1;
      return {
        ...p,
        ordinal,
        external_id: p.parsed.file_external_id ?? bankStatementGeneratedId(p.account.id, p.parsed, ordinal),
      };
    });

    const byAccount = new Map<number, string[]>();
    for (const p of planned) byAccount.set(p.account.id, [...(byAccount.get(p.account.id) ?? []), p.external_id]);
    const existing = await this.existingIds(db, target.organizationId, byAccount);
    const legacy = await this.legacyCounts(db, target.organizationId, planned);
    const duplicates = new Set<number>();
    for (const p of planned) {
      if (existing.has(`${p.account.id}|${p.external_id}`)) duplicates.add(p.row.id);
      else if (p.parsed.file_external_id === null && p.ordinal <= (legacy.get(tupleKey(p.account.id, p.parsed)) ?? 0)) {
        duplicates.add(p.row.id);
      }
    }
    return { planned, failed, duplicates };
  }

  /** Store of the request context (API or the worker's `runIsolated`). */
  private requestStoreId(): number {
    const storeId = contextStoreId();
    if (storeId === null) throw new Error('bank statement import target needs a store in the request context');
    return storeId;
  }

  private requestOrganizationId(): number {
    const organizationId = RequestContextService.getContext()?.organization_id;
    if (!organizationId) throw new Error('bank statement import target needs an organization in the request context');
    return organizationId;
  }

  /** A row the validation marked as already loaded (it may load now). */
  private static isDuplicateSkip(row: ImportStagingRow): boolean {
    return row.action === 'skip' && (row.issues ?? []).some((i) => i.code === 'already_in_vendix');
  }

  // ── Validation ─────────────────────────────────────────────────────────────

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStoreId();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const toCheck = subset.filter((row) => row.action !== 'skip' || BankStatementImportTarget.isDuplicateSkip(row));
    const catalog = await this.accountCatalog(chosenAccountOf(scope.decisions));
    const db = this.prisma.withoutScope();
    const { planned, failed, duplicates } = await this.plan(
      db,
      { storeId, organizationId: this.requestOrganizationId(), runId: scope.run_id ?? null, tableId: scope.table_id },
      toCheck,
      catalog,
    );
    const byRow = new Map(planned.map((p) => [p.row.id, p]));
    const seen = new Map<string, ImportStagingRow>();

    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip' && !BankStatementImportTarget.isDuplicateSkip(row)) {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      const errors = failed.get(row.id);
      if (errors) return { row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: errors };
      const plannedRow = byRow.get(row.id) as PlannedRow;
      if (duplicates.has(row.id)) {
        return {
          row_id: row.id,
          status: 'valid',
          action: 'skip',
          existing_id: null,
          issues: [issue(undefined, 'already_in_vendix', BANK_STATEMENT_ALREADY_IN_VENDIX, 'warning')],
        };
      }
      const key = `${plannedRow.account.id}|${plannedRow.external_id}`;
      const first = seen.get(key);
      if (first) {
        return {
          row_id: row.id,
          status: 'error',
          action: 'error',
          existing_id: null,
          issues: [issue('external_id', 'duplicate_in_file', `El ID de transacción se repite en otra fila del archivo (${first.row_ref})`)],
        };
      }
      seen.set(key, row);
      const mismatch = statementAccountMismatch(plannedRow);
      return { row_id: row.id, status: 'valid', action: 'create', existing_id: null, issues: mismatch ? [mismatch] : [] };
    });
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Writes one page through the shared writer inside `ctx.tx`. Duplicates
   * are decided again here (a reload, or the same statement loaded by the
   * legacy path meanwhile) and `createManyAndReturn` skips any race: only
   * the ids it returns become items.
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const storeId = this.requestStoreId();
    if (storeId !== snapshot.store_id) {
      throw new Error(`bank statement import: request context store ${storeId} is not the run store ${snapshot.store_id}`);
    }
    const options = (ctx as Partial<ImportApplyPageCtx>).options;
    const results: ApplyRowResult[] = [];
    const candidates: ImportStagingRow[] = [];
    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      if (row.status === 'excluded' || (row.action === 'skip' && !BankStatementImportTarget.isDuplicateSkip(row))) {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        results.push({
          row_id: rowId,
          status: 'error',
          error: {
            code: first?.code ?? 'invalid_row',
            message: first?.message ?? 'La fila tiene errores; corrígela en Revisar',
            ...(first?.field ? { field: first.field } : {}),
          },
        });
        continue;
      }
      candidates.push(row);
    }
    if (candidates.length === 0) return results;

    const run = (
      await rowsOf<{ id: number }>(
        tx,
        importScopedSql`SELECT r."id" FROM "import_runs" r
          WHERE r."public_id" = ${ctx.run_public_id}::uuid AND ${tenantSql({ store_id: storeId }, 'r')}`,
      )
    )[0];
    if (!run) throw new Error(`Import run ${ctx.run_public_id} is not of store ${storeId}`);
    const catalog = await this.accountCatalog(chosenAccountOf(options?.decisions));
    const tableId = String(candidates[0].table_id);
    const { planned, failed, duplicates } = await this.plan(
      tx,
      { storeId, organizationId: snapshot.organization_id, runId: toId(run.id), tableId },
      candidates,
      catalog,
    );

    const fail = (row: ImportStagingRow, found: ImportRowIssue | undefined): void => {
      results.push({
        row_id: BigInt(row.id),
        status: 'error',
        error: {
          code: found?.code ?? 'invalid_row',
          message: found?.message ?? 'Fila inválida',
          ...(found?.field ? { field: found.field } : {}),
        },
      });
    };
    const toWrite = new Map<number, PlannedRow[]>();
    const claimed = new Set<string>();
    const byRow = new Map(planned.map((p) => [p.row.id, p]));
    for (const row of candidates) {
      const errors = failed.get(row.id);
      if (errors) {
        fail(row, errors.find((i) => i.severity === 'error') ?? errors[0]);
        continue;
      }
      const p = byRow.get(row.id) as PlannedRow;
      const key = `${p.account.id}|${p.external_id}`;
      if (duplicates.has(row.id) || claimed.has(key)) {
        results.push({ row_id: BigInt(row.id), status: 'skipped' });
        continue;
      }
      claimed.add(key);
      toWrite.set(p.account.id, [...(toWrite.get(p.account.id) ?? []), p]);
    }

    // Accounts in id order: `updateBalance(…, tx)` locks each one, and two
    // pages touching the same accounts must take the locks in the same order.
    for (const [accountId, group] of [...toWrite].sort(([a], [b]) => a - b)) {
      const parsed: ParsedTransaction[] = group.map((p) => ({
        date: new Date(`${p.parsed.date}T00:00:00.000Z`),
        ...(p.parsed.value_date ? { value_date: new Date(`${p.parsed.value_date}T00:00:00.000Z`) } : {}),
        description: p.parsed.description,
        amount: p.parsed.amount,
        type: p.parsed.type,
        ...(p.parsed.reference ? { reference: p.parsed.reference } : {}),
        external_id: p.external_id,
        ...(p.parsed.counterparty ? { counterparty: p.parsed.counterparty } : {}),
      }));
      const written = await this.transactions.insertParsedTransactions(accountId, parsed, {
        tx,
        origin_store_id: storeId,
      });
      const createdBy = new Map((written.created ?? []).map((c) => [c.external_id, toId(c.id)]));
      for (const p of group) {
        const id = createdBy.get(p.external_id);
        results.push(
          id === undefined
            ? { row_id: BigInt(p.row.id), status: 'skipped' }
            : { row_id: BigInt(p.row.id), status: 'created', entity_id: id },
        );
      }
    }
    return results;
  }

  /** Nothing is updated: there is no `before`. */
  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  /** Tracked columns of the created transactions (source of `after`). */
  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (unique.length === 0) return {};
    const found = await rowsOf<{
      id: number;
      bank_account_id: number;
      transaction_date: string;
      amount: string;
      type: string;
      description: string;
      reference: string | null;
      external_id: string | null;
    }>(
      ctx.tx,
      importScopedSql`
        SELECT t."id", t."bank_account_id", to_char(t."transaction_date", 'YYYY-MM-DD') AS transaction_date,
          t."amount"::text AS amount, t."type"::text AS type, t."description", t."reference", t."external_id"
        FROM "bank_transactions" t
        JOIN "bank_accounts" b ON b."id" = t."bank_account_id"
        WHERE t."id" = ANY(${unique}::int[]) AND ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'b')}`,
    );
    const out: Record<number, object> = {};
    for (const r of found) {
      out[toId(r.id)] = {
        bank_account_id: toId(r.bank_account_id),
        transaction_date: r.transaction_date,
        amount: r.amount,
        type: r.type,
        description: r.description,
        reference: r.reference,
        external_id: r.external_id,
      };
    }
    return out;
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /** §9.3 row `bank_statement`: reconciled → `entry_reconciled`. Read only. */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probe, blocks: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })) };
    }
    const probed = probe.probed(items).filter((item) => item.entity === this.key);
    const known = probed.filter((item) => item.action === 'created' && item.entity_id !== null);
    const unknown = probed
      .filter((item) => item.action !== 'created' || item.entity_id === null)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const foreign = items
      .filter((item) => item.entity !== this.key)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      foreign,
      unknown,
      probe.windowExpired(items),
      await probe.bankTransactions(known),
    );
    return { probe, blocks };
  }

  /**
   * In the item's transaction: blocks are decided again first, without
   * writing; then the free transactions are deleted only while they are
   * still unreconciled (same predicate in the DELETE) and the balance of
   * each touched account is recalculated in `ctx.tx`.
   */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((b) => [b.item_id, b]));
    const outcomes = new Map<number, RevertOutcome>();
    const free: ImportRunItem[] = [];
    for (const item of items) {
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.set(item.id, {
          item_id: item.id,
          status: item.revert_status,
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        });
        continue;
      }
      const block = blocked.get(item.id);
      if (block || !probe) {
        outcomes.set(item.id, this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
        continue;
      }
      free.push(item);
    }

    if (probe && free.length > 0) {
      const run = probe.run;
      const ids = free.map((item) => item.entity_id as number);
      const deleted = await rowsOf<{ id: number; bank_account_id: number }>(
        ctx.tx,
        importScopedSql`
          DELETE FROM "bank_transactions" t
          USING "bank_accounts" b
          WHERE b."id" = t."bank_account_id" AND ${tenantSql({ organization_id: run.organization_id }, 'b')}
            AND t."id" = ANY(${ids}::int[])
            AND t."is_reconciled" = false
            AND NOT EXISTS (SELECT 1 FROM "bank_reconciliation_matches" m WHERE m."bank_transaction_id" = t."id")
          RETURNING t."id", t."bank_account_id"`,
      );
      const gone = new Set(deleted.map((d) => toId(d.id)));
      const accounts = [...new Set(deleted.map((d) => toId(d.bank_account_id)))].sort((a, b) => a - b);
      if (accounts.length > 0) await this.recalculate(accounts, run, ctx);
      // Not deleted: reconciled between the check and the DELETE (still in
      // Bancos, so blocked with its reason) or really gone (not found).
      const kept = ids.filter((id) => !gone.has(id));
      const reconciledNow = new Set(
        kept.length === 0
          ? []
          : (
              await rowsOf<{ id: number }>(
                ctx.tx,
                importScopedSql`
                  SELECT t."id" FROM "bank_transactions" t
                  JOIN "bank_accounts" b ON b."id" = t."bank_account_id"
                  WHERE ${tenantSql({ organization_id: run.organization_id }, 'b')}
                    AND t."id" = ANY(${kept}::int[])`,
              )
            ).map((r) => toId(r.id)),
      );
      for (const item of free) {
        const id = item.entity_id as number;
        outcomes.set(
          item.id,
          gone.has(id)
            ? { item_id: item.id, status: 'reverted', message_key: BANK_STATEMENT_REVERT_MESSAGE_KEYS.removed }
            : reconciledNow.has(id)
              ? this.blockedOutcome(item, 'entry_reconciled', { ref_table: 'bank_transactions', ref_id: id })
              : this.blockedOutcome(item, 'not_found'),
        );
      }
    }
    return items.map((item) => outcomes.get(item.id) as RevertOutcome);
  }

  /** `updateBalance(…, tx)` of each account, with the run's store as context. */
  private async recalculate(
    accountIds: number[],
    run: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<void> {
    const work = async () => {
      for (const id of accountIds) await this.accounts.updateBalance(id, ctx.tx);
    };
    const contextStore = contextStoreId();
    if (contextStore !== null && contextStore !== run.store_id) {
      // Never recalculate through another store's context: fail the item.
      this.logger.warn(`undo of bank statement: context store ${contextStore} is not the run store ${run.store_id}`);
      throw new Error('bank statement undo: request context store is not the run store');
    }
    if (contextStore === null) {
      await RequestContextService.runIsolated(
        { store_id: run.store_id, organization_id: run.organization_id, is_super_admin: false, is_owner: false } as RequestContext,
        work,
      );
      return;
    }
    await work();
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    ref?: { ref_table: string; ref_id: number },
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') return { item_id: item.id, status: 'reverted', reason };
    return { item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
  }
}
