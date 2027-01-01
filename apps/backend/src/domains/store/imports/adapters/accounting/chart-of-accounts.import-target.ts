import { HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { ErrorCodes } from '../../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import { DefaultChartOfAccountsSeederService } from '../../../../../common/services/default-chart-of-accounts-seeder.service';
import {
  getColombiaPucAccounts,
  type PucAccountInput,
} from '../../../../../common/services/data/colombia-puc.data';
import { DECRETO_2650_CLASH_CODES } from '../../../../../common/services/data/puc-2650-clashes.data';
import {
  ChartOfAccountsService,
  type ImportAccountForEntityRow,
} from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { normalizeAccountType } from '../../../accounting/chart-of-accounts/account-import.util';
import {
  AccountMappingService,
  mappingConceptLabel,
} from '../../../accounting/account-mappings/account-mapping.service';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../../common/import-tenant-sql';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportDecisionOption,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTableNotice,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import type {
  ApplyCtx,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import { sharedBooksNotice, sharedLoadPermissions, sharedRevertNotices, sharedRevertPermissions, storesSharingBooks } from '../../accounting/shared-books';
import type { ImportApplyHandlerHooks, ImportApplyRowItem, ImportApplyRowResult } from '../../apply/import-apply.types';
import type { ImportTargetCard, ImportValidationPass } from '../../staging/staging.types';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type CreatedDependentsSpec,
  type ProbeEntityTable,
} from '../../revert/posterior-activity.probe';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { computeImportAfterHash } from '../bulk-import-target.adapter';

/**
 * Chart of accounts (PUC) target of the universal importer
 * (odd/tasks/importador-universal.md §6.2, §9.4; unit u3-09). Covers D9, R4,
 * R8, D2 (S4, S8, S18, S12).
 *
 * Como contador de una tienda que migra desde otro sistema (Contabilidad →
 * «Importar»), quiero subir mi plan de cuentas para que Vendix use mis
 * códigos y nombres sin crearlos uno a uno; y si me equivoco, deshacer la
 * carga: las cuentas creadas quedan inactivas y las que se renombraron
 * vuelven a su nombre, salvo las que ya tienen movimientos.
 *
 * Writers (CONTRATO-CONTABLE §3, §4b, §4c; approval of Perla, 13-dic):
 * - NEW accounts only through `ChartOfAccountsService.importAccountsForEntity`
 *   (same planner as the wizard's CSV import, inside `ctx.tx`). The adapter
 *   passes each account with its parent, type and nature already resolved by
 *   the §6.2 precedence (template → parent → file → class).
 * - EXISTING accounts: `updateMany` of `name`, `is_active` and
 *   `accepts_entries` only, never code, type, nature or parent.
 * - Seeding the Colombian PUC (card `puc_seed`): only
 *   `DefaultChartOfAccountsSeederService.seed()` (with its 2650 clash rule),
 *   as a committed pre-step ({@link seedChartIfDecided}); the seed is not
 *   undone. The seeder and `colombia-puc.data.ts` are read-only here.
 * - Mapped leaves: read with `AccountMappingService.getMappings` (the single
 *   reader); nothing here ever writes `accounting_account_mappings`.
 * - No account code is hard-coded: codes come from the file, the plan or the
 *   template data.
 *
 * Tenancy: `ctx.tx` has no store scope, so every read and write carries the
 * organization (and the accounting entity) explicitly. An advisory lock per
 * accounting entity (`puc:<id>`) orders two imports of the same plan; a
 * `P2002` against the partial unique indexes of the plan
 * (`chart_of_accounts_entity_code_uidx`, `…_org_code_no_entity_uidx`) from a
 * writer that does not take it becomes {@link ChartCodeConflictError}
 * (`IMPORT_TABLE_CODE_CONFLICT`): the runner loads the table once more in a
 * new transaction, re-reading the plan.
 *
 * With the runner (`apply/import-apply.runner.ts`):
 * - {@link previewTree} makes the table ONE group, so {@link applyPage} gets
 *   all its rows in one call (the plan is a hierarchy, whatever the order of
 *   the file).
 * - `items`: each result carries every account its row wrote — its own, the
 *   intermediate ones it created, a parent that stopped accepting entries, an
 *   inactive ancestor it reactivated.
 * - {@link prepareTable}: committed step before the table (`puc_seed`).
 * - {@link decisionCards}: the staging opens and refreshes these cards after
 *   each validation.
 * - `revertUnit: 'target'`: the undo engine (u3-13) passes the items of the
 *   run in ONE {@link revert} call. Item by item it stays safe: an account
 *   never goes inactive nor postable under a subaccount that stays active.
 */

// ─── Public constants and types ─────────────────────────────────────────────

/** Columns an item of this target may change (and undo restores). */
export const CHART_UNDO_FIELDS = ['name', 'is_active', 'accepts_entries'] as const;
type ChartUndoField = (typeof CHART_UNDO_FIELDS)[number];
/** Those fields as the table writes them: the text is the name, the rest are booleans. */
type ChartFieldsWrite = Pick<Prisma.chart_of_accountsUncheckedUpdateManyInput, ChartUndoField>;

/** Answers of the cards of this target (§6.2, §14.5). */
export const CHART_DECISION_VALUES = {
  puc_seed: { seed: 'seed', exclude: 'exclude' },
  puc_intermediate: { create: 'create', omit: 'omit' },
  puc_existing_conflict: { keep_existing: 'keep_existing', omit: 'omit' },
  puc_nature_conflict: { use_parent: 'use_parent', keep_file: 'keep_file' },
  puc_leaf_with_entries: { omit: 'omit', create: 'create' },
  puc_leaf_mapped: { omit: 'omit', create: 'create' },
  // The values the staging already uses for this kind (§14.5).
  reactivate_inactive: { reactivate: 'reactivate', omit: 'skip' },
} as const;

/** Card kinds this target opens; all of them high impact (§6.2). */
export const CHART_DECISION_KINDS = [
  'puc_seed',
  'puc_intermediate',
  'puc_existing_conflict',
  'puc_nature_conflict',
  'puc_leaf_with_entries',
  'puc_leaf_mapped',
  'reactivate_inactive',
] as const satisfies readonly ImportDecisionKind[];

export type ChartDecisionKind = (typeof CHART_DECISION_KINDS)[number];

/** A preview card of this target; high impact, so nothing is preselected. */
export interface ChartDecisionCard extends ImportTargetCard {
  kind: ChartDecisionKind;
  impact: 'high';
}

/** One account a row wrote, as the runner stores it (`import_run_items`). */
export type ChartRunItem = ImportApplyRowItem;

/**
 * `IMPORT_TABLE_CODE_CONFLICT`: another writer created one of the codes at the
 * same time (a `P2002` against the partial unique indexes of the plan). The
 * transaction is aborted by Postgres, so the runner retries in a new one.
 */
export class ChartCodeConflictError extends Error {
  readonly code = 'IMPORT_TABLE_CODE_CONFLICT' as const;

  constructor(
    readonly account_code: string | null,
    readonly cause?: unknown,
    message = `Otra operación creó la cuenta ${account_code ?? 'del plan'} a la vez; vuelve a intentar`,
  ) {
    super(message);
    this.name = 'ChartCodeConflictError';
  }
}

/** Fields of the target (§6.2). */
export const CHART_OF_ACCOUNTS_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'code',
    label: 'Código',
    type: 'text',
    required: true,
    synonyms: ['codigo', 'código', 'cuenta', 'code', 'cod', 'codigo cuenta', 'código cuenta', 'puc'],
    examples: ['110505', '1105.05', '1105-05'],
    max_length: 40,
  },
  {
    key: 'name',
    label: 'Nombre',
    type: 'text',
    required: true,
    synonyms: ['nombre', 'name', 'descripcion', 'descripción', 'nombre cuenta', 'nombre de la cuenta'],
    examples: ['Caja general'],
    max_length: 255,
  },
  {
    key: 'account_type',
    label: 'Tipo',
    type: 'text',
    required: false,
    synonyms: ['tipo', 'type', 'clase de cuenta', 'tipo de cuenta'],
    examples: ['Activo', 'Pasivo', 'Patrimonio', 'Ingreso', 'Gasto'],
  },
  {
    key: 'nature',
    label: 'Naturaleza',
    type: 'text',
    required: false,
    synonyms: ['naturaleza', 'nature', 'debito/credito', 'débito/crédito', 'db/cr'],
    examples: ['Débito', 'Crédito'],
  },
  {
    key: 'parent_code',
    label: 'Cuenta padre',
    type: 'text',
    required: false,
    synonyms: ['padre', 'cuenta padre', 'parent', 'parent_code', 'código padre', 'codigo padre'],
    examples: ['1105'],
  },
  {
    key: 'accepts_entries',
    label: 'Recibe movimientos',
    type: 'boolean',
    required: false,
    synonyms: ['movimiento', 'acepta movimientos', 'recibe movimientos', 'auxiliar', 'imputable'],
  },
  {
    key: 'is_active',
    label: 'Activa',
    type: 'boolean',
    required: false,
    synonyms: ['activa', 'activo', 'estado', 'active'],
  },
];

// ─── Internal shapes ────────────────────────────────────────────────────────

type Db = Prisma.TransactionClient;
type Nature = 'debit' | 'credit';
type AccountType = PucAccountInput['account_type'];

interface TypeNature {
  account_type: AccountType;
  nature: Nature;
}

/** An account of the current plan, with what the plan rules need. */
interface PlanAccount extends TypeNature {
  id: number | null;
  code: string;
  name: string;
  parent_code: string | null;
  is_active: boolean;
  accepts_entries: boolean;
  has_lines: boolean;
  /** Labels of the mapping keys that point at it. */
  mapped: string[];
  /** Inactive because an importer undo deactivated it (§5.3.1). */
  undone_by_import: boolean;
  /** A bank account of the organization posts to it. */
  bank_linked?: boolean;
  /** What stores its code as text (products, categories…): they stop resolving to it. */
  used_by?: string[];
}

interface ParsedRow {
  row: ImportStagingRow;
  issues: ImportRowIssue[];
  code: string | null;
  name: string | null;
  explicit_type: AccountType | null;
  explicit_nature: Nature | null;
  declared_parent: string | null;
  accepts_entries: boolean | null;
  is_active: boolean | null;
  /** Memorandum accounts (classes 8, 9): excluded with a warning. */
  memorandum: boolean;
}

/** A new account to create (row or intermediate). */
interface NewAccount extends TypeNature {
  code: string;
  name: string;
  parent_code: string | null;
  /** Row that brings it; `null` for an intermediate. */
  row_id: number | null;
  /** Card kinds and codes it waits on (the whole chain up to the plan). */
  waits: Set<string>;
  /** «Activa = No» in the file and no active subaccount: created inactive. */
  inactive: boolean;
  /** No active subaccount once this loads: it receives entries. */
  leaf?: boolean;
}

interface RowOutcome {
  action: 'create' | 'update' | 'skip' | 'error';
  issues: ImportRowIssue[];
  existing_id: number | null;
  data: Record<string, unknown>;
}

interface ExistingUpdate {
  row_id: number;
  account_id: number;
  code: string;
  set: Partial<Record<ChartUndoField, string | boolean>>;
}

/** Everything one evaluation of the table decides (validate and apply). */
interface ChartPlan {
  rows: Map<number, RowOutcome>;
  cards: ChartDecisionCard[];
  /** New accounts in creation order (parents first). */
  creates: NewAccount[];
  updates: ExistingUpdate[];
  /** Existing leaves that become group accounts: (account, first child row). */
  flips: Array<{ account_id: number; code: string; row_id: number }>;
  /** Existing leaves that stay postable with a new subaccount: option B of a leaf card, or one born inactive. */
  keep_postable: Array<{ account_id: number; code: string }>;
  /** Preview with the seed chosen: leaves of the template that will become group accounts. */
  template_flips: string[];
  /** Inactive existing ancestors reactivated for a row (reversible items). */
  reactivations: Array<{ account_id: number; code: string; row_id: number }>;
  /** Intermediates by the row they are attached to. */
  intermediates_by_row: Map<number, string[]>;
}

const NATURE_LABEL: Record<Nature, string> = { debit: 'débito', credit: 'crédito' };
const TYPE_LABEL: Record<AccountType, string> = {
  asset: 'activo',
  liability: 'pasivo',
  equity: 'patrimonio',
  revenue: 'ingreso',
  expense: 'gasto',
};

/** Hierarchy levels of the Colombian PUC: 1 → 2 → 4 → 6 → 8 → 10… digits. */
function isStandardLength(length: number): boolean {
  return length === 1 || (length % 2 === 0 && length > 0);
}

/**
 * Standard levels above a code. A code of non-standard length (`1105001`, 7
 * digits) has no standard level right above it: the importer never invents
 * that one (`110500`), only the standard ones the code fully contains.
 */
function standardLengthsBelow(length: number): number[] {
  const out: number[] = [];
  const top = isStandardLength(length) ? length : length - 1;
  for (let l = 1; l < top; l = l === 1 ? 2 : l + 2) out.push(l);
  return out;
}

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
}

function plain(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * `110505.0`, `110505.00`: a CSV that exported the codes as decimals. No level
 * of the PUC is `0` nor `00`, so those zeros are never part of the code.
 */
const DECIMAL_ZEROS = /^(\d+)\.0{1,2}$/;

/** `1.105.05`, `1105-05`, `1105 05` → `110505`; `null` when it is not a code. */
export function normalizeChartCode(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  const raw = text(value);
  if (!raw || !/^[\d\s.\-_/]+$/.test(raw)) return null;
  const digits = (DECIMAL_ZEROS.exec(raw)?.[1] ?? raw).replace(/\D/g, '');
  return digits.length >= 1 && digits.length <= 20 ? digits : null;
}

/** `Débito`, `D`, `DB`, `debit` → debit; `Crédito`, `C`, `CR` → credit. */
export function parseNature(value: unknown): Nature | null | 'invalid' {
  const raw = text(value);
  if (!raw) return null;
  const v = plain(raw);
  if (['d', 'db', 'deb', 'debe', 'debit', 'debito', 'deudora', 'debitos'].includes(v)) return 'debit';
  if (['c', 'cr', 'cred', 'haber', 'credit', 'credito', 'acreedora', 'creditos'].includes(v)) return 'credit';
  return 'invalid';
}

function parseBool(value: unknown): boolean | null | 'invalid' {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  const raw = text(value);
  if (!raw) return null;
  const v = plain(raw);
  if (['si', 's', 'yes', 'y', 'true', '1', 'x', 'activa', 'activo', 'auxiliar', 'movimiento'].includes(v)) return true;
  if (['no', 'n', 'false', '0', 'inactiva', 'inactivo'].includes(v)) return false;
  return 'invalid';
}

/** `import_decisions.chosen` (JSON): a scalar or `{ value }`. */
export function chosenValue(chosen: unknown): string | null {
  if (chosen === null || chosen === undefined) return null;
  if (typeof chosen === 'object' && 'value' in (chosen as object)) {
    return chosenValue((chosen as { value: unknown }).value);
  }
  return typeof chosen === 'object' ? null : String(chosen);
}

/** Class of a PUC code, used only as the last resort (§6.2 step 4). */
export function classTypeNature(code: string): TypeNature | null {
  switch (code.charAt(0)) {
    case '1':
      return { account_type: 'asset', nature: 'debit' };
    case '2':
      return { account_type: 'liability', nature: 'credit' };
    case '3':
      return { account_type: 'equity', nature: 'credit' };
    case '4':
      return { account_type: 'revenue', nature: 'credit' };
    case '5':
    case '6':
    case '7':
      return { account_type: 'expense', nature: 'debit' };
    default:
      return null;
  }
}

const defaultNatureOf = (type: AccountType): Nature =>
  type === 'asset' || type === 'expense' ? 'debit' : 'credit';

function isP2002(error: unknown): error is Prisma.PrismaClientKnownRequestError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/** The accounting of the store cannot be opened until the person completes its fiscal data; `null` for any other failure. */
function fiscalSetupMessage(error: unknown): string | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const body = error.getResponse();
  return typeof body === 'object' && (body as { code?: unknown }).code === 'FISCAL_SCOPE_MISSING_TAX_ID'
    ? 'Falta el NIT de tu tienda: complétalo en la configuración fiscal y vuelve a cargar.'
    : null;
}

/** A refusal of the seeder that a retry does not change (a 4xx; not a timeout nor a rate limit). */
const isPermanentRefusal = (error: unknown): boolean =>
  error instanceof HttpException && error.getStatus() < 500 && ![408, 429].includes(error.getStatus());

/** Another writer completed the plan between the count and the seed. */
const isAlreadySeeded = (error: unknown): boolean =>
  error instanceof VendixHttpException && error.errorCode === ErrorCodes.CHART_ALREADY_SEEDED.code;

function rows<T>(db: Pick<Db, '$queryRaw'>, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db, query);
}

const toId = (value: unknown): number => Number(value);

let template: Map<string, PucAccountInput> | null = null;
/** The Colombian PUC template (read-only, CONTRATO-CONTABLE §4). */
export function pucTemplate(): Map<string, PucAccountInput> {
  if (!template) template = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));
  return template;
}

// ─── Pure plan (validate and apply share it) ────────────────────────────────

interface PlanInput {
  rows: ImportStagingRow[];
  /** Rows of the table outside this call (another page): context only. */
  outside: ImportStagingRow[];
  plan: Map<string, PlanAccount>;
  /** The entity has no plan yet (card `puc_seed`). */
  empty_plan: boolean;
  /**
   * The organization keeps an inherited plan (rows without accounting
   * entity). The seeder counts it as an existing plan, so an entity without
   * its own rows is not an empty plan: the importer does not complete an
   * inherited plan yet (case outside the accounting contract) and says so.
   */
  inherited_plan?: boolean;
  /**
   * Mapping concepts by account code for the PUC template, read through
   * `getMappings` when the plan is empty and the seed is chosen: the preview
   * opens the same `puc_leaf_mapped` card the load opens after the seed.
   */
  template_mapped?: Map<string, string[]>;
  /** Codes of the organization's rows without accounting entity (inherited plan). */
  inherited_codes?: ReadonlySet<string>;
  /** Mapping concepts by code, also of codes the plan does not have yet. */
  mapped_codes?: ReadonlyMap<string, string[]>;
  /** Codes other PUC sheets of the same import bring (the preview only). */
  other_sheet_codes?: ReadonlySet<string>;
  decisions: Partial<Record<ImportDecisionKind, string>>;
  /**
   * Leaves each typed confirmation listed (the load only): option B never
   * covers one that got lines or a mapping after the person confirmed.
   */
  confirmed?: ConfirmedLeaves;
}

type ConfirmedLeaves = Partial<Record<LeafCardKind, ReadonlySet<string>>>;

/** The `duplicate` card of the staging left this row out: another row of the file has its code. */
const DUPLICATE_LEFT_OUT = 'duplicate_in_file';
const leftOutAsDuplicate = (row: ImportStagingRow): boolean =>
  (row.issues ?? []).some((i) => i.code === DUPLICATE_LEFT_OUT);

/**
 * Name of an intermediate account nobody named: the template's, except for the
 * codes that mean something else in the Decreto 2650 (they are never created
 * with the Vendix name, CONTRATO-CONTABLE §4).
 */
const intermediateName = (code: string): string =>
  (DECRETO_2650_CLASH_CODES.includes(code) ? undefined : pucTemplate().get(code)?.name) ?? `Agrupación ${code}`;

function parseRow(row: ImportStagingRow): ParsedRow {
  const data = row.data ?? {};
  const issues: ImportRowIssue[] = [];
  const rawCode = data.code;
  const code = normalizeChartCode(rawCode);
  if (!code) {
    issues.push(
      issue(
        'code',
        'invalid_code',
        text(rawCode)
          ? `El código «${text(rawCode)}» no es válido: usa solo dígitos (máximo 20).`
          : 'Falta el código de la cuenta.',
      ),
    );
  } else if (code.charAt(0) === '0') {
    issues.push(issue('code', 'invalid_code', `El código «${code}» no es válido: una cuenta empieza por su clase (1 a 9).`));
  } else if (typeof rawCode === 'number' && !Number.isInteger(rawCode)) {
    // A spreadsheet number drops trailing zeros (`1105.50` → 1105.5). When
    // what is left is no level of the PUC, the zero is missing for sure enough
    // not to create another account.
    if (!isStandardLength(code.length)) {
      issues.push(
        issue(
          'code',
          'numeric_code',
          `El código llegó como número decimal (${rawCode}) y perdió un cero al final: escríbelo completo, solo con dígitos (por ejemplo, ${code}0).`,
        ),
      );
    } else issues.push(
      issue(
        'code',
        'numeric_code',
        `El código llegó como número decimal (${rawCode}) y se lee como ${code}: si en tu archivo terminaba en cero, guarda la columna como texto y vuelve a cargarlo.`,
        'warning',
      ),
    );
  } else if (DECIMAL_ZEROS.test(text(rawCode) ?? '')) {
    issues.push(
      issue(
        'code',
        'decimal_code',
        `El código «${text(rawCode)}» se lee como ${code}: los ceros después del punto son decimales de la hoja, no parte de la cuenta.`,
        'warning',
      ),
    );
  }
  const name = text(data.name);
  if (!name) issues.push(issue('name', 'required', `La cuenta ${code ?? ''} no tiene nombre.`.replace('  ', ' ')));
  else if (name.length > 255) issues.push(issue('name', 'too_long', `El nombre de la cuenta ${code} supera 255 caracteres.`));

  let explicit_type: AccountType | null = null;
  const rawType = text(data.account_type);
  if (rawType && code) {
    const t = normalizeAccountType(rawType, code);
    if (!t) {
      issues.push(
        issue(
          'account_type',
          'invalid_type',
          `El tipo «${rawType}» de la cuenta ${code} no se reconoce: usa activo, pasivo, patrimonio, ingreso o gasto (o deja la columna vacía).`,
        ),
      );
    } else explicit_type = t as AccountType;
  }
  const nature = parseNature(data.nature);
  if (nature === 'invalid') {
    issues.push(issue('nature', 'invalid_nature', `La naturaleza «${text(data.nature)}» no se reconoce: usa débito o crédito (o deja la columna vacía).`));
  }
  const rawParent = data.parent_code;
  const declared_parent = text(rawParent) ? normalizeChartCode(rawParent) : null;
  if (text(rawParent) && !declared_parent) {
    issues.push(issue('parent_code', 'invalid_code', `La cuenta padre «${text(rawParent)}» no es un código válido.`));
  }
  const accepts = parseBool(data.accepts_entries);
  if (accepts === 'invalid') issues.push(issue('accepts_entries', 'invalid_boolean', 'Usa «Sí» o «No» en «Recibe movimientos».'));
  const active = parseBool(data.is_active);
  if (active === 'invalid') issues.push(issue('is_active', 'invalid_boolean', 'Usa «Sí» o «No» en «Activa».'));

  return {
    row,
    issues,
    code: code && code.charAt(0) !== '0' ? code : null,
    name,
    explicit_type,
    explicit_nature: nature === 'invalid' ? null : nature,
    declared_parent,
    accepts_entries: accepts === 'invalid' ? null : accepts,
    is_active: active === 'invalid' ? null : active,
    memorandum: !!code && (code.charAt(0) === '8' || code.charAt(0) === '9'),
  };
}

function cardOptions(kind: ChartDecisionKind): ImportDecisionOption[] {
  switch (kind) {
    case 'puc_seed':
      return [
        {
          value: CHART_DECISION_VALUES.puc_seed.seed,
          label: 'Sembrar y seguir',
          description:
            'Se siembra el PUC colombiano y tu archivo lo completa. La siembra no se deshace: las cuentas de la plantilla quedan aunque deshagas la importación.',
        },
        { value: CHART_DECISION_VALUES.puc_seed.exclude, label: 'No cargar las tablas contables' },
      ];
    case 'puc_intermediate':
      return [
        { value: CHART_DECISION_VALUES.puc_intermediate.create, label: 'Crear las cuentas intermedias' },
        { value: CHART_DECISION_VALUES.puc_intermediate.omit, label: 'Omitir las filas que las necesitan' },
      ];
    case 'puc_existing_conflict':
      return [
        {
          value: CHART_DECISION_VALUES.puc_existing_conflict.keep_existing,
          label: 'Mantener tipo, naturaleza y padre de Vendix',
          description: 'Solo se actualizan el nombre y el estado.',
        },
        { value: CHART_DECISION_VALUES.puc_existing_conflict.omit, label: 'Omitir esas filas' },
      ];
    case 'puc_nature_conflict':
      return [
        {
          value: CHART_DECISION_VALUES.puc_nature_conflict.use_parent,
          label: 'Usar la de la cuenta padre',
          description: 'La cuenta suma en su grupo.',
        },
        {
          value: CHART_DECISION_VALUES.puc_nature_conflict.keep_file,
          label: 'Mantener la de mi archivo',
          description: 'Para las cuentas que restan de su grupo, como provisiones o depreciaciones.',
        },
      ];
    case 'puc_leaf_with_entries':
    case 'puc_leaf_mapped':
      return [
        {
          value: CHART_DECISION_VALUES[kind].omit,
          label: 'Omitir esos auxiliares',
          description: 'Recomendada: la cuenta sigue recibiendo movimientos.',
        },
        {
          value: CHART_DECISION_VALUES[kind].create,
          label: 'Crearlos y dejar la cuenta aceptando movimientos',
          description: 'Requiere confirmación escrita.',
        },
      ];
    case 'reactivate_inactive':
      return [
        { value: CHART_DECISION_VALUES.reactivate_inactive.reactivate, label: 'Reactivarlas' },
        { value: CHART_DECISION_VALUES.reactivate_inactive.omit, label: 'Omitirlas' },
      ];
  }
}

/**
 * Accounts a card lists by code; its message has the total. A card with a
 * typed confirmation lists them all: the answer covers only what it showed.
 */
const CARD_ACCOUNTS_MAX = 50;

function card(
  kind: ChartDecisionKind,
  message: string,
  { accounts, ...details }: Record<string, unknown> & { accounts?: unknown[] },
): ChartDecisionCard {
  const typed = kind === 'puc_leaf_with_entries' || kind === 'puc_leaf_mapped';
  return {
    kind,
    impact: 'high',
    message,
    options: cardOptions(kind),
    details: {
      ...details,
      ...(accounts ? { count: accounts.length, accounts: typed ? accounts : accounts.slice(0, CARD_ACCOUNTS_MAX) } : {}),
      // The contract carries the flag per card; only option B needs it.
      ...(typed ? { typed_confirmation_for: [CHART_DECISION_VALUES.puc_leaf_mapped.create] } : {}),
    },
  };
}

const listCodes = (codes: string[], names: Map<string, string>, max = 3): string => {
  const shown = codes.slice(0, max).map((c) => `${c} ${names.get(c) ?? ''}`.trim());
  return codes.length > max ? `${shown.join(', ')}…` : shown.join(', ');
};

type LeafCardKind = 'puc_leaf_with_entries' | 'puc_leaf_mapped';
type WaitKind = LeafCardKind | 'puc_intermediate' | 'puc_existing_conflict' | 'puc_nature_conflict';

/** What each card a new or reactivated account may wait on answers. */
const WAIT_ANSWERS: Readonly<Record<WaitKind, { proceed: string; omit: string | null }>> = {
  puc_intermediate: { proceed: CHART_DECISION_VALUES.puc_intermediate.create, omit: CHART_DECISION_VALUES.puc_intermediate.omit },
  puc_leaf_with_entries: { proceed: CHART_DECISION_VALUES.puc_leaf_with_entries.create, omit: CHART_DECISION_VALUES.puc_leaf_with_entries.omit },
  puc_leaf_mapped: { proceed: CHART_DECISION_VALUES.puc_leaf_mapped.create, omit: CHART_DECISION_VALUES.puc_leaf_mapped.omit },
  puc_existing_conflict: { proceed: CHART_DECISION_VALUES.puc_existing_conflict.keep_existing, omit: CHART_DECISION_VALUES.puc_existing_conflict.omit },
  // Both answers load the account: it only waits while the card is open.
  puc_nature_conflict: { proceed: CHART_DECISION_VALUES.puc_nature_conflict.keep_file, omit: null },
};

/** A wait is `kind` or `kind:code` of the account its card is about. */
function waitOf(wait: string): { kind: WaitKind; code: string } {
  const [kind, code = ''] = wait.split(':');
  return { kind: kind as WaitKind, code };
}

function pendingMessage(wait: string): string {
  const { kind, code } = waitOf(wait);
  switch (kind) {
    case 'puc_intermediate':
      return 'Faltan cuentas intermedias: elige en la tarjeta si se crean.';
    case 'puc_leaf_with_entries':
      return `${code} ya tiene movimientos: elige en la tarjeta si se crean sus auxiliares.`;
    case 'puc_leaf_mapped':
      return `${code} está en Mapeo de cuentas: elige en la tarjeta si se crean sus auxiliares.`;
    case 'puc_existing_conflict':
      return `La cuenta ${code} ya existe con otro tipo, naturaleza o padre: elige en la tarjeta.`;
    case 'puc_nature_conflict':
      return `La naturaleza de ${code} no es la de su cuenta padre: elige en la tarjeta cuál se usa.`;
  }
}

function leafMessage(kind: LeafCardKind, codes: string[], labels: string[]): string {
  const one = codes.length === 1;
  const which = listCodes(codes, new Map());
  const concepts = labels.slice(0, 3).join(', ');
  const mapped = `${one ? 'está' : 'están'} en Mapeo de cuentas (${concepts})`;
  const creates = `y el archivo ${one ? 'le' : 'les'} crea auxiliares`;
  if (kind === 'puc_leaf_with_entries') {
    return `${which} ya ${one ? 'tiene' : 'tienen'} movimientos${labels.length > 0 ? `, ${mapped}` : ''} ${creates}`;
  }
  return one
    ? `${which} ${mapped} ${creates}: los asientos automáticos de esa llave seguirán cayendo en ${which} y no en sus auxiliares, y si ${which} deja de aceptar movimientos Mapeo de cuentas la marcará como no imputable`
    : `${which} ${mapped} ${creates}: los asientos automáticos de esas llaves seguirán cayendo en esas cuentas y no en sus auxiliares, y si dejan de aceptar movimientos Mapeo de cuentas las marcará como no imputables`;
}

const excludedTables = (): ImportRowIssue =>
  issue(undefined, 'excluded_by_decision', 'No se cargan las tablas contables (decisión de la tarjeta).', 'warning');

/**
 * Decides every row of the table against the plan (§6.2). Pure: `apply`
 * writes what it returns, `validate` shows it.
 */
export function planChartImport(input: PlanInput): ChartPlan {
  const { plan, decisions } = input;
  const out: ChartPlan = {
    rows: new Map(),
    cards: [],
    creates: [],
    updates: [],
    flips: [],
    keep_postable: [],
    template_flips: [],
    reactivations: [],
    intermediates_by_row: new Map(),
  };
  const set = (rowId: number, outcome: RowOutcome) => out.rows.set(rowId, outcome);
  const parsed = input.rows
    .filter((r) => r.status !== 'excluded')
    .map(parseRow)
    .sort((a, b) => a.row.row_number - b.row.row_number);
  /** Accounts the file brings in rows that are not loaded: rows with an error, or another page. */
  const outsideCodes = new Set<string>();
  const erroredCodes = new Set<string>();
  for (const r of input.outside) {
    const code = r.status === 'excluded' ? null : normalizeChartCode(r.data?.code);
    if (code) (r.status === 'error' ? erroredCodes : outsideCodes).add(code);
  }

  const memorandum = parsed.filter((p) => p.memorandum && p.name && !leftOutAsDuplicate(p.row)).length;
  const memorandumMessage = `${memorandum === 1 ? 'Se excluyó 1 cuenta' : `Se excluyeron ${memorandum} cuentas`} de orden (clases 8 y 9): Vendix aún no las maneja.`;

  // 1. Row-level errors, memorandum classes, duplicates.
  const seen = new Map<string, number>();
  const valid: ParsedRow[] = [];
  for (const p of parsed) {
    if (leftOutAsDuplicate(p.row)) {
      set(p.row.id, { action: 'skip', issues: [], existing_id: null, data: p.code ? { code: p.code } : {} });
      continue;
    }
    const errors = p.issues.filter((i) => i.severity === 'error');
    if (errors.length > 0 || !p.code || !p.name) {
      if (p.code) erroredCodes.add(p.code);
      set(p.row.id, { action: 'error', issues: p.issues, existing_id: null, data: {} });
      continue;
    }
    if (p.memorandum) {
      set(p.row.id, {
        action: 'skip',
        issues: [
          ...p.issues,
          issue('code', 'memorandum_excluded', memorandumMessage, 'warning'),
        ],
        existing_id: null,
        data: { code: p.code },
      });
      continue;
    }
    const first = seen.get(p.code);
    if (first !== undefined) {
      set(p.row.id, {
        action: 'error',
        issues: [issue('code', 'duplicate', `La cuenta ${p.code} está repetida en el archivo (también en la fila ${first}).`)],
        existing_id: null,
        data: { code: p.code },
      });
      continue;
    }
    seen.set(p.code, p.row.row_number);
    valid.push(p);
  }
  for (const code of seen.keys()) erroredCodes.delete(code);

  // The load honours «No cargar las tablas contables» also when someone
  // created the plan after the review (`confirmed` only comes in the load; the
  // preview withdraws the card and shows the rows again).
  if (input.confirmed && !input.empty_plan && decisions.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude) {
    for (const p of valid) {
      set(p.row.id, { action: 'skip', issues: [excludedTables()], existing_id: null, data: { code: p.code } });
    }
    return out;
  }

  // 2. Inherited organization plan and no plan of the entity: fail closed
  //    with the real reason (never «no tienes plan» nor a seed that refuses).
  if (input.empty_plan && input.inherited_plan && valid.length > 0) {
    for (const p of valid) {
      set(p.row.id, {
        action: 'error',
        issues: [
          issue(
            undefined,
            'inherited_plan',
            'Tu organización usa un plan de cuentas heredado (sin contabilidad asignada): el importador todavía no puede completarlo, así que no se carga ninguna cuenta. Para cargar el resto del archivo, deja fuera esta tabla.',
          ),
        ],
        existing_id: null,
        data: { code: p.code },
      });
    }
    return out;
  }

  // 2b. Empty plan: the seed card decides everything.
  if (input.empty_plan && valid.length > 0) {
    const choice = decisions.puc_seed;
    out.cards.push(
      card(
        'puc_seed',
        'Tu contabilidad no tiene plan de cuentas: ¿sembrar el PUC colombiano y completar con tu archivo?',
        { rows: valid.length },
      ),
    );
    if (choice !== CHART_DECISION_VALUES.puc_seed.seed) {
      for (const p of valid) {
        set(p.row.id, {
          action: choice === CHART_DECISION_VALUES.puc_seed.exclude ? 'skip' : 'create',
          issues: [
            choice === CHART_DECISION_VALUES.puc_seed.exclude
              ? excludedTables()
              : issue(undefined, 'decision_required', 'Tu contabilidad no tiene plan de cuentas: elige en la tarjeta si se siembra el PUC colombiano.', 'warning'),
          ],
          existing_id: null,
          data: { code: p.code },
        });
      }
      return out;
    }
  }

  // With the seed chosen and not run yet (preview), the template is the plan.
  const effective = new Map(plan);
  if (input.empty_plan && decisions.puc_seed === CHART_DECISION_VALUES.puc_seed.seed) {
    for (const t of pucTemplate().values()) {
      if (!effective.has(t.code)) {
        effective.set(t.code, {
          id: null,
          code: t.code,
          name: t.name,
          parent_code: t.parent_code,
          account_type: t.account_type,
          nature: t.nature,
          is_active: true,
          accepts_entries: t.accepts_entries,
          has_lines: false,
          mapped: input.template_mapped?.get(t.code) ?? [],
          undone_by_import: false,
        });
      }
    }
  }

  const fileByCode = new Map(valid.map((p) => [p.code as string, p]));
  const universe = new Set<string>([...effective.keys(), ...fileByCode.keys()]);
  const longestPrefixIn = (code: string, codes: Set<string>, minLength = 1): string | null => {
    for (let len = code.length - 1; len >= minLength; len--) {
      const prefix = code.slice(0, len);
      if (codes.has(prefix)) return prefix;
    }
    return null;
  };

  // 3. New accounts: parent, intermediates, type and nature (top-down).
  const newRows = valid.filter((p) => !effective.has(p.code as string));
  const newByCode = new Map<string, NewAccount>();
  const intermediates = new Map<string, NewAccount>();
  const rowErrors = new Map<number, ImportRowIssue>();
  const rowWarnings = new Map<number, ImportRowIssue[]>();
  const warn = (rowId: number, i: ImportRowIssue) =>
    rowWarnings.set(rowId, [...(rowWarnings.get(rowId) ?? []), i]);

  const parentError = (code: string, parent: string): ImportRowIssue =>
    erroredCodes.has(parent)
      ? issue('parent_code', 'parent_error', `La cuenta padre ${parent} de ${code} tiene un error en el archivo.`)
      : issue('parent_code', 'parent_outside', `La cuenta padre ${parent} de ${code} viene en otra parte de la tabla: carga la tabla completa.`);
  const notLoaded = (code: string): boolean => erroredCodes.has(code) || outsideCodes.has(code);

  for (const p of [...newRows].sort((a, b) => (a.code as string).length - (b.code as string).length || (a.code as string).localeCompare(b.code as string))) {
    const code = p.code as string;
    // The posting engine reads the inherited rows as part of the plan: a new
    // account with one of their codes would shadow them (contract gap: fail closed).
    const inherited = Array.from({ length: code.length }, (_, i) => code.slice(0, i + 1)).find(
      (c) => input.inherited_codes?.has(c) && !effective.has(c),
    );
    if (inherited) {
      rowErrors.set(
        p.row.id,
        issue('code', 'inherited_code', `La cuenta ${inherited} ya está en el plan heredado de tu organización (sin contabilidad asignada): el importador todavía no puede completarlo, así que ${code} no se carga.`),
      );
      continue;
    }
    const declared = p.declared_parent;
    if (declared && (!code.startsWith(declared) || code === declared)) {
      rowErrors.set(p.row.id, issue('parent_code', 'invalid_parent', `La cuenta ${code} no puede estar bajo ${declared}: el código de una subcuenta empieza por el de su cuenta padre.`));
      continue;
    }
    if (declared && !universe.has(declared) && notLoaded(declared)) {
      rowErrors.set(p.row.id, parentError(code, declared));
      continue;
    }
    // A missing parent of a standard level is one more intermediate account.
    if (declared && !universe.has(declared) && !standardLengthsBelow(code.length).includes(declared.length)) {
      rowErrors.set(p.row.id, issue('parent_code', 'parent_missing', `La cuenta padre ${declared} de ${code} no está en el archivo ni en tu plan de cuentas.`));
      continue;
    }
    let parent = longestPrefixIn(code, universe);
    if (declared && universe.has(declared)) {
      if (parent && parent.length > declared.length) {
        // The hierarchy goes by prefix (§6.2): a nearer ancestor wins.
        warn(
          p.row.id,
          issue('parent_code', 'parent_by_prefix', `${code} viene bajo ${declared}, pero ${parent} está más cerca en la jerarquía: queda bajo ${parent}.`, 'warning'),
        );
      }
    } else if (!isStandardLength(code.length)) {
      warn(
        p.row.id,
        issue('code', 'nonstandard_length', `${code} tiene ${code.length} dígitos (el PUC usa 1, 2, 4, 6, 8… dígitos): cuelga del nivel estándar más cercano; no se inventa una cuenta de ${code.length - 1} dígitos.`, 'warning'),
      );
    }
    // Intermediate levels between the nearest ancestor and the account, also
    // when the file names a farther parent.
    const missing = standardLengthsBelow(code.length).filter(
      (len) => len > (parent?.length ?? 0) && !universe.has(code.slice(0, len)),
    );
    const outsideMissing = missing.find((len) => notLoaded(code.slice(0, len)));
    if (outsideMissing !== undefined) {
      rowErrors.set(p.row.id, parentError(code, code.slice(0, outsideMissing)));
      continue;
    }
    for (const len of missing) {
      const icode = code.slice(0, len);
      if (!intermediates.has(icode)) {
        intermediates.set(icode, {
          code: icode,
          name: intermediateName(icode),
          parent_code: parent,
          account_type: 'asset',
          nature: 'debit',
          row_id: null,
          waits: new Set(),
          inactive: false,
        });
      }
      const list = out.intermediates_by_row.get(p.row.id) ?? [];
      out.intermediates_by_row.set(p.row.id, [...list, icode]);
      parent = icode;
    }
    newByCode.set(code, {
      code,
      name: p.name as string,
      parent_code: parent,
      account_type: 'asset',
      nature: 'debit',
      row_id: p.row.id,
      waits: new Set(),
      // Step 4 says it, once it is known what stays active below.
      inactive: false,
    });
  }

  // Type and nature by precedence, parents before children.
  const natureConflicts = new Set<string>();
  const allNew = [...intermediates.values(), ...newByCode.values()].sort(
    (a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code),
  );
  const tnOf = (code: string | null): TypeNature | null => {
    if (!code) return null;
    const e = effective.get(code);
    if (e) return e;
    return newByCode.get(code) ?? intermediates.get(code) ?? null;
  };
  for (const acc of allNew) {
    const p = acc.row_id !== null ? fileByCode.get(acc.code) : undefined;
    const t = pucTemplate().get(acc.code);
    const parentTn = tnOf(acc.parent_code);
    let resolved: TypeNature;
    let source: 'template' | 'parent' | 'file' | 'class';
    if (t) {
      resolved = { account_type: t.account_type, nature: t.nature };
      source = 'template';
    } else if (parentTn) {
      resolved = { account_type: parentTn.account_type, nature: parentTn.nature };
      source = 'parent';
    } else if (p?.explicit_type || p?.explicit_nature) {
      const type = p.explicit_type ?? classTypeNature(acc.code)?.account_type ?? 'asset';
      resolved = { account_type: type, nature: p.explicit_nature ?? defaultNatureOf(type) };
      source = 'file';
    } else {
      resolved = classTypeNature(acc.code) ?? { account_type: 'asset', nature: 'debit' };
      source = 'class';
    }
    // The parent wins by default (§6.2); the person may keep what the file says.
    const against = p?.explicit_nature && p.explicit_nature !== resolved.nature ? p.explicit_nature : null;
    const natureChoice = decisions.puc_nature_conflict;
    const keepsFile = natureChoice === CHART_DECISION_VALUES.puc_nature_conflict.keep_file;
    if (acc.row_id !== null && against && source === 'parent') {
      natureConflicts.add(acc.code);
      const says = `${acc.code} viene como ${NATURE_LABEL[against]} y su padre ${acc.parent_code} es ${NATURE_LABEL[resolved.nature]}`;
      if (keepsFile) {
        resolved = { ...resolved, nature: against };
        warn(acc.row_id, issue('nature', 'nature_from_file', `${says}: se usa ${NATURE_LABEL[against]}, como en tu archivo.`, 'warning'));
      } else if (natureChoice === CHART_DECISION_VALUES.puc_nature_conflict.use_parent) {
        warn(acc.row_id, issue('nature', 'nature_overridden', `${says}: se usa ${NATURE_LABEL[resolved.nature]}.`, 'warning'));
      } else {
        acc.waits.add(`puc_nature_conflict:${acc.code}`);
        warn(acc.row_id, issue('nature', 'nature_overridden', `${says}.`, 'warning'));
      }
    }
    acc.account_type = resolved.account_type;
    acc.nature = resolved.nature;
    if (p && acc.row_id !== null && (source === 'template' || source === 'parent')) {
      const reference = source === 'template' ? 'en el PUC' : `su padre ${acc.parent_code}`;
      if (against && source === 'template') {
        warn(
          acc.row_id,
          issue('nature', 'nature_overridden', `${acc.code} viene como ${NATURE_LABEL[against]} y ${reference} es ${NATURE_LABEL[resolved.nature]}: se usa ${NATURE_LABEL[resolved.nature]}.`, 'warning'),
        );
      }
      // The template goes by code (§6.2): under another name it may be another
      // account, and its balance would show with the opposite sign.
      if (t && parentTn && parentTn.nature !== resolved.nature && !p.explicit_nature && plain(acc.name) !== plain(t.name)) {
        warn(
          acc.row_id,
          issue('nature', 'nature_from_template', `${acc.code} es «${t.name}» en el PUC de Vendix, de naturaleza ${NATURE_LABEL[resolved.nature]}, y su padre ${acc.parent_code} es ${NATURE_LABEL[parentTn.nature]}: se usa ${NATURE_LABEL[resolved.nature]}. Revisa que sea la misma cuenta.`, 'warning'),
        );
      }
      if (p.explicit_type && p.explicit_type !== resolved.account_type) {
        warn(
          acc.row_id,
          issue('account_type', 'type_overridden', `${acc.code} viene como ${TYPE_LABEL[p.explicit_type]} y ${reference} es ${TYPE_LABEL[resolved.account_type]}: se usa ${TYPE_LABEL[resolved.account_type]}.`, 'warning'),
        );
      }
    }
  }

  // An error in a parent row propagates to its new descendants.
  const errored = new Set<string>();
  const propagateErrors = (): void => {
    for (const p of newRows) if (rowErrors.has(p.row.id)) errored.add(p.code as string);
    for (const acc of allNew) {
      if (errored.has(acc.code) || !acc.parent_code || !errored.has(acc.parent_code)) continue;
      errored.add(acc.code);
      if (acc.row_id !== null) {
        rowErrors.set(acc.row_id, issue('parent_code', 'parent_error', `La cuenta padre ${acc.parent_code} de ${acc.code} tiene un error en el archivo.`));
      }
    }
  };
  propagateErrors();

  // 4. What each account of the plan and the file is once this loads, from the
  //    longest code to the shortest: a group account, or one the file
  //    deactivates, depends on what really happens to its subaccounts, not on
  //    what the file asks for them.
  /** First subaccount that stays active after this file, by the code above it. */
  const activeChild = new Map<string, string>();
  /** First subaccount the file deactivates that still waits on a card, by the code above it. */
  const waitingChild = new Map<string, string>();
  const activeChildOf = (code: string): string | null => activeChild.get(code) ?? null;
  const conflicts: string[] = [];
  const inactiveByPerson: string[] = [];
  const nameOf = new Map(valid.map((p) => [p.code as string, p.name as string]));
  const leafKind = (a: PlanAccount): LeafCardKind | null =>
    !a.accepts_entries ? null : a.has_lines ? 'puc_leaf_with_entries' : a.mapped.length > 0 ? 'puc_leaf_mapped' : null;
  /** A new account that the answer to a card leaves out, with its branch. */
  const leftOut = (code: string): boolean => {
    let up: string | null = code;
    for (let acc = newByCode.get(code); acc; acc = up ? (newByCode.get(up) ?? intermediates.get(up)) : undefined) {
      if (acc.row_id === null && decisions.puc_intermediate === WAIT_ANSWERS.puc_intermediate.omit) return true;
      up = acc.parent_code;
    }
    const leaf = up ? effective.get(up) : undefined;
    const kind = leaf ? leafKind(leaf) : null;
    return !!kind && decisions[kind] === WAIT_ANSWERS[kind].omit;
  };
  /** Decides the row of an account the plan already has. */
  const decideExisting = (p: ParsedRow, existing: PlanAccount): void => {
    const code = existing.code;
    const issues: ImportRowIssue[] = [...p.issues];
    const diffs: string[] = [];
    if (p.explicit_type && p.explicit_type !== existing.account_type) {
      diffs.push(`su tipo (${TYPE_LABEL[existing.account_type]} → ${TYPE_LABEL[p.explicit_type]})`);
    }
    if (p.explicit_nature && p.explicit_nature !== existing.nature) {
      diffs.push(`su naturaleza (${NATURE_LABEL[existing.nature]} → ${NATURE_LABEL[p.explicit_nature]})`);
    }
    if (p.declared_parent && p.declared_parent !== existing.parent_code) {
      diffs.push(`su cuenta padre (${existing.parent_code ?? 'ninguna'} → ${p.declared_parent})`);
    }
    if (diffs.length > 0 && existing.has_lines) {
      set(p.row.id, {
        action: 'error',
        issues: [
          issue(
            p.explicit_nature && p.explicit_nature !== existing.nature ? 'nature' : 'code',
            'account_has_entries',
            `La cuenta ${code} tiene movimientos: no se puede cambiar ${diffs.join(', ')}.`,
          ),
        ],
        existing_id: existing.id,
        data: { code },
      });
      return;
    }
    if (diffs.length > 0) {
      conflicts.push(code);
      const choice = decisions.puc_existing_conflict;
      if (choice === CHART_DECISION_VALUES.puc_existing_conflict.omit) {
        set(p.row.id, {
          action: 'skip',
          issues: [...issues, issue(undefined, 'excluded_by_decision', `Se omite: la cuenta ${code} ya existe con otro tipo, naturaleza o padre.`, 'warning')],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      if (choice !== CHART_DECISION_VALUES.puc_existing_conflict.keep_existing) {
        set(p.row.id, {
          action: 'update',
          issues: [...issues, issue(undefined, 'decision_required', `La cuenta ${code} ya existe con ${diffs.join(', ')} distinto: elige en la tarjeta.`, 'warning')],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      issues.push(issue(undefined, 'kept_existing', `Se mantiene ${diffs.map((d) => d.replace(/ \(.*\)$/, '')).join(', ')} de Vendix; solo se actualizan el nombre y el estado.`, 'warning'));
    }

    // An inactive subaccount (what an undo leaves) does not make it a group,
    // nor a card of leaves: with either answer the account stays postable.
    if (p.accepts_entries === true && activeChildOf(code) && !leafKind(existing)) {
      set(p.row.id, {
        action: 'error',
        issues: [issue('accepts_entries', 'group_account', `La cuenta ${code} tiene subcuentas: no puede recibir movimientos.`)],
        existing_id: existing.id,
        data: { code },
      });
      return;
    }

    // Vendix decides «recibe movimientos» from the hierarchy (only leaves);
    // the file column never changes it on an existing account: say so.
    // (With subaccounts in the plan or the file, «No recibe» is what happens.)
    // One that comes back as a leaf does receive them (step 8).
    const returnsAsLeaf = p.accepts_entries === true && !existing.is_active && p.is_active !== false;
    if (p.accepts_entries !== null && p.accepts_entries !== existing.accepts_entries && !activeChildOf(code) && !returnsAsLeaf) {
      issues.push(
        issue(
          'accepts_entries',
          'accepts_entries_kept',
          existing.accepts_entries
            ? `Se mantiene «Recibe movimientos» en ${code}: en Vendix solo las cuentas sin subcuentas reciben movimientos.`
            : `Se mantiene «No recibe movimientos» en ${code}: el importador no lo cambia en una cuenta activa; hazlo en tu plan de cuentas.`,
          'warning',
        ),
      );
    }

    const change: ExistingUpdate['set'] = {};
    if (existing.name !== p.name) {
      change.name = p.name as string;
      // Same notice as the manual edit (S13): the mapped concepts follow the
      // account, now with the new name.
      if (existing.has_lines && DECRETO_2650_CLASH_CODES.includes(code) && plain(existing.name) !== plain(p.name as string)) {
        issues.push(
          issue(
            'name',
            'clash_rename',
            `${code} ya tiene movimientos como «${existing.name}»: con el nombre «${p.name}» esos saldos se verán en ese concepto. Si es otra cuenta, usa otro código.`,
            'warning',
          ),
        );
      }
      if (existing.mapped.length > 0) {
        issues.push(
          issue(
            'name',
            'mapping_notice',
            `${code} está en Mapeo de cuentas (${[...new Set(existing.mapped)].join(', ')}): ${
              DECRETO_2650_CLASH_CODES.includes(code)
                ? 'con otro nombre puede dejar de servir para esos conceptos y sus asientos irían a «Partidas por clasificar». Revisa Mapeo de cuentas después de cargar.'
                : 'esos conceptos seguirán usando esta cuenta con el nombre nuevo.'
            }`,
            'warning',
          ),
        );
      }
    }
    if (p.is_active === false && existing.is_active) {
      if (existing.has_lines || existing.mapped.length > 0) {
        set(p.row.id, {
          action: 'error',
          issues: [issue('is_active', 'cannot_deactivate', `${code} tiene saldo o está en Mapeo de cuentas: no se puede desactivar.`)],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      if (existing.bank_linked) {
        set(p.row.id, {
          action: 'error',
          issues: [issue('is_active', 'cannot_deactivate', `${code} es la cuenta contable de una de tus cuentas bancarias: no se puede desactivar.`)],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      const child = activeChildOf(code);
      if (child) {
        set(p.row.id, {
          action: 'error',
          issues: [issue('is_active', 'cannot_deactivate', `${code} tiene subcuentas activas (${child}): desactívalas primero o no desactives ${code}.`)],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      const waiting = waitingChild.get(code);
      if (waiting) {
        set(p.row.id, {
          action: 'update',
          issues: [...issues, issue('is_active', 'decision_required', `${code} solo se desactiva si también se desactiva ${waiting}, que espera una tarjeta.`, 'warning')],
          existing_id: existing.id,
          data: { code },
        });
        return;
      }
      change.is_active = false;
      if (existing.used_by?.length) {
        issues.push(issue('is_active', 'used_by_code', `${code} está elegida en ${existing.used_by.join(', ')}: al desactivarla deja de servir ahí. Elige después otra cuenta.`, 'warning'));
      }
    } else if (p.is_active !== false && !existing.is_active) {
      if (existing.undone_by_import) {
        change.is_active = true;
        issues.push(issue('is_active', 'reactivate', 'Se reactivará.', 'warning'));
      } else {
        inactiveByPerson.push(code);
        const choice = decisions.reactivate_inactive;
        if (choice === CHART_DECISION_VALUES.reactivate_inactive.omit) {
          set(p.row.id, {
            action: 'skip',
            issues: [...issues, issue(undefined, 'excluded_by_decision', `Se omite: la cuenta ${code} está inactiva.`, 'warning')],
            existing_id: existing.id,
            data: { code },
          });
          return;
        }
        if (choice !== CHART_DECISION_VALUES.reactivate_inactive.reactivate) {
          set(p.row.id, {
            action: 'update',
            issues: [...issues, issue('is_active', 'decision_required', `La cuenta ${code} está inactiva: Reactivar · Omitir la fila.`, 'warning')],
            existing_id: existing.id,
            data: { code },
          });
          return;
        }
        change.is_active = true;
      }
    }

    if (Object.keys(change).length === 0) {
      set(p.row.id, {
        action: 'skip',
        issues,
        existing_id: existing.id,
        data: { code },
      });
      return;
    }
    if (existing.id !== null) {
      out.updates.push({ row_id: p.row.id, account_id: existing.id, code, set: change });
    }
    set(p.row.id, { action: 'update', issues, existing_id: existing.id, data: { code, ...change } });
  };
  for (const code of [...universe].sort((a, b) => b.length - a.length || a.localeCompare(b))) {
    const p = fileByCode.get(code);
    const existing = effective.get(code);
    let active = !!existing?.is_active;
    let waiting = false;
    if (p && existing) {
      decideExisting(p, existing);
      const outcome = out.rows.get(p.row.id) as RowOutcome;
      if (typeof outcome.data.is_active === 'boolean') active = outcome.data.is_active;
      if (outcome.issues.some((i) => i.code === 'decision_required')) {
        waiting = p.is_active === false && existing.is_active;
        active = p.is_active !== false;
      }
    } else if (p) {
      const fresh = newByCode.get(code);
      if (fresh && p.accepts_entries === true && activeChildOf(code) && !errored.has(code)) {
        rowErrors.set(p.row.id, issue('accepts_entries', 'group_account', `La cuenta ${code} tiene subcuentas: no puede recibir movimientos.`));
        errored.add(code);
      }
      if (!fresh || errored.has(code)) continue;
      fresh.inactive = p.is_active === false && !activeChildOf(code);
      active = p.is_active !== false && !leftOut(code);
    }
    for (let len = 1; len < code.length; len++) {
      const prefix = code.slice(0, len);
      if (active && !activeChild.has(prefix)) activeChild.set(prefix, code);
      if (waiting && !waitingChild.has(prefix)) waitingChild.set(prefix, code);
    }
  }
  // Back to the order of the file: it is how the cards and the items read.
  const rowNumber = (code: string): number => fileByCode.get(code)?.row.row_number ?? 0;
  const byFile = (a: string, b: string): number => rowNumber(a) - rowNumber(b);
  out.updates.sort((a, b) => byFile(a.code, b.code));
  conflicts.sort(byFile);
  inactiveByPerson.sort(byFile);
  propagateErrors();
  for (const p of newRows) {
    const rowId = p.row.id;
    const err = rowErrors.get(rowId);
    if (err) set(rowId, { action: 'error', issues: [...p.issues, err], existing_id: null, data: { code: p.code } });
  }

  // 5. Leaves that get an active subaccount (§6.2): created here, reactivated
  //    by its own row, or reactivated as an ancestor of either (step 7). The
  //    same rule for the three: a leaf with lines or mapped waits on its card,
  //    a free one becomes a group account. What a card leaves out takes its
  //    whole branch with it.
  const reactivateChoice = decisions.reactivate_inactive;
  const conflicting = new Set(conflicts);
  const isFreeLeaf = (a: PlanAccount): boolean => a.accepts_entries && leafKind(a) === null;
  /** Cards (`kind:code`) an activation waits on and free leaves it turns into groups. */
  interface Activation {
    waits: string[];
    groups: string[];
  }
  const comingBack = new Map<string, Activation>();
  /** What bringing an inactive account of the plan back takes, up its branch. */
  const activationOf = (code: string): Activation => {
    const known = comingBack.get(code);
    if (known) return known;
    const none: Activation = { waits: [], groups: [] };
    comingBack.set(code, none);
    const self = effective.get(code);
    // Active already, or it stays inactive: step 7 answers for its subaccounts.
    if (!self || self.is_active || fileByCode.get(code)?.is_active === false) return none;
    if (!self.undone_by_import && reactivateChoice === CHART_DECISION_VALUES.reactivate_inactive.omit) return none;
    const above = activationUnder(self.parent_code);
    const found = {
      waits: [...(conflicting.has(code) ? [`puc_existing_conflict:${code}`] : []), ...above.waits],
      groups: above.groups,
    };
    comingBack.set(code, found);
    return found;
  };
  const activationUnder = (parentCode: string | null): Activation => {
    const parent = parentCode ? effective.get(parentCode) : undefined;
    if (!parent) return { waits: [], groups: [] };
    const kind = leafKind(parent);
    const above = activationOf(parent.code);
    return {
      waits: [...(kind ? [`${kind}:${parent.code}`] : []), ...above.waits],
      groups: [...(isFreeLeaf(parent) ? [parent.code] : []), ...above.groups],
    };
  };
  const leaves: Record<LeafCardKind, { codes: Set<string>; labels: Set<string> }> = {
    puc_leaf_with_entries: { codes: new Set(), labels: new Set() },
    puc_leaf_mapped: { codes: new Set(), labels: new Set() },
  };
  const askLeaves = (waits: Iterable<string>): void => {
    for (const w of waits) {
      const { kind, code } = waitOf(w);
      if (kind !== 'puc_leaf_with_entries' && kind !== 'puc_leaf_mapped') continue;
      leaves[kind].codes.add(code);
      effective.get(code)?.mapped.forEach((label) => leaves[kind].labels.add(label));
    }
  };
  /** The leaf of a typed confirmation that did not list it (the load only). */
  const unseen = (wait: string): boolean => {
    const { kind, code } = waitOf(wait);
    const listed = kind === 'puc_leaf_with_entries' || kind === 'puc_leaf_mapped' ? input.confirmed?.[kind] : undefined;
    return !!listed && !listed.has(code);
  };
  const waitMessage = (wait: string, message = pendingMessage(wait)): string => {
    const { kind, code } = waitOf(wait);
    return unseen(wait) && decisions[kind] === WAIT_ANSWERS[kind].proceed
      ? `${code} cambió después de que confirmaste: reintenta estas filas y elige de nuevo en su tarjeta.`
      : message;
  };
  /** What the answers say of a set of waits: leave it out, or the first card still open. */
  const answerTo = (waits: Iterable<string>): { omit: boolean; pending: string | null } => {
    let omit = false;
    let pending: string | null = null;
    for (const w of waits) {
      const { kind } = waitOf(w);
      const choice = decisions[kind];
      if (choice === WAIT_ANSWERS[kind].omit) omit = true;
      else if (choice !== WAIT_ANSWERS[kind].proceed || unseen(w)) pending = pending ?? w;
    }
    return { omit, pending };
  };
  const groupIssues = (groups: readonly string[]): ImportRowIssue[] =>
    groups.flatMap((code) => [
      issue(undefined, 'parent_becomes_group', `${code} dejará de aceptar movimientos: sus auxiliares los reciben.`, 'warning'),
      ...(effective.get(code)?.bank_linked
        ? [issue(undefined, 'bank_account_leaf', `${code} es la cuenta contable de una de tus cuentas bancarias: elige después uno de sus auxiliares en Bancos.`, 'warning')]
        : []),
      ...(effective.get(code)?.used_by?.length
        ? [issue(undefined, 'used_by_code', `${code} está elegida en ${effective.get(code)?.used_by?.join(', ')}: al dejar de aceptar movimientos deja de servir ahí. Elige después uno de sus auxiliares.`, 'warning')]
        : []),
    ]);

  const groupsOf = new Map<string, string[]>();
  for (const acc of allNew) {
    if (errored.has(acc.code)) continue;
    const parentNew = acc.parent_code ? (newByCode.get(acc.parent_code) ?? intermediates.get(acc.parent_code)) : undefined;
    // A row waits on everything its branch waits on.
    parentNew?.waits.forEach((w) => acc.waits.add(w));
    if (acc.row_id === null || (out.intermediates_by_row.get(acc.row_id) ?? []).length > 0) acc.waits.add('puc_intermediate');
    if (acc.inactive) {
      // Born inactive: it takes nothing from a free leaf nor brings anything back.
      const parent = acc.parent_code ? effective.get(acc.parent_code) : undefined;
      const kind = parent ? leafKind(parent) : null;
      if (kind) acc.waits.add(`${kind}:${acc.parent_code}`);
    } else {
      const { waits, groups } = activationUnder(acc.parent_code);
      waits.forEach((w) => acc.waits.add(w));
      groupsOf.set(acc.code, groups);
    }
    // Left out with its missing levels: the leaf above it asks nothing.
    if (acc.waits.has('puc_intermediate') && decisions.puc_intermediate === WAIT_ANSWERS.puc_intermediate.omit) continue;
    askLeaves(acc.waits);
  }
  for (const u of [...out.updates]) {
    if (u.set.is_active !== true) continue;
    const { waits, groups } = activationUnder(effective.get(u.code)?.parent_code ?? null);
    askLeaves(waits);
    const outcome = out.rows.get(u.row_id) as RowOutcome;
    const { omit, pending } = answerTo(waits);
    if (!omit && !pending) {
      outcome.issues.push(...groupIssues(groups));
      continue;
    }
    out.updates = out.updates.filter((x) => x !== u);
    if (omit) {
      out.rows.set(u.row_id, {
        ...outcome,
        action: 'skip',
        issues: [...outcome.issues, issue(undefined, 'excluded_by_decision', `Se omite la cuenta ${u.code} (decisión de la tarjeta).`, 'warning')],
      });
    } else if (pending) {
      const { kind, code } = waitOf(pending);
      outcome.issues.push(
        issue(
          undefined,
          'decision_required',
          kind === 'puc_existing_conflict' ? pendingMessage(pending) : waitMessage(pending, `${code} ya recibe movimientos: elige en la tarjeta si se reactiva ${u.code}.`),
          'warning',
        ),
      );
    }
  }

  // 6. Cards and the final action of each new row.
  if (intermediates.size > 0) {
    const codes = [...intermediates.keys()].filter((c) => !errored.has(c)).sort();
    const names = new Map([...intermediates.values()].map((a) => [a.code, a.name]));
    // Each sheet is reviewed on its own: say it when another one brings them.
    const elsewhere = codes.filter((c) => input.other_sheet_codes?.has(c));
    const note =
      elsewhere.length > 0
        ? `. ${listCodes(elsewhere, new Map())} ${elsewhere.length === 1 ? 'viene' : 'vienen'} en otra hoja de tu archivo: elige «Crear las cuentas intermedias» para no dejar fuera sus auxiliares`
        : '';
    if (codes.length > 0) {
      out.cards.push(
        card(
          'puc_intermediate',
          `${codes.length === 1 ? 'Se creará 1 cuenta intermedia' : `Se crearán ${codes.length} cuentas intermedias`}: ${listCodes(codes, names)}${note}`,
          { accounts: codes.map((c) => ({ code: c, name: names.get(c) })) },
        ),
      );
    }
  }
  for (const kind of ['puc_leaf_with_entries', 'puc_leaf_mapped'] as const) {
    const codes = [...leaves[kind].codes];
    if (codes.length === 0) continue;
    const labels = [...leaves[kind].labels];
    out.cards.push(
      card(kind, leafMessage(kind, codes, labels), { accounts: codes, ...(labels.length > 0 ? { mapping_labels: labels } : {}) }),
    );
  }
  if (conflicts.length > 0) {
    out.cards.push(
      card(
        'puc_existing_conflict',
        `${conflicts.length === 1 ? 'La cuenta' : 'Las cuentas'} ${listCodes(conflicts, nameOf)} ya ${conflicts.length === 1 ? 'existe' : 'existen'} con otro tipo, naturaleza o padre`,
        { accounts: conflicts },
      ),
    );
  }
  const omitted = new Set<string>();
  const natureCodes: string[] = [];
  for (const acc of allNew) {
    if (errored.has(acc.code)) continue;
    const answer = answerTo(acc.waits);
    const pending = answer.pending;
    const omit = answer.omit || (!!acc.parent_code && omitted.has(acc.parent_code));
    if (omit) {
      omitted.add(acc.code);
      if (acc.row_id !== null) {
        const p = fileByCode.get(acc.code) as ParsedRow;
        set(acc.row_id, {
          action: 'skip',
          issues: [...p.issues, issue(undefined, 'excluded_by_decision', `Se omite la cuenta ${acc.code} (decisión de la tarjeta).`, 'warning')],
          existing_id: null,
          data: { code: acc.code },
        });
      }
      continue;
    }
    if (natureConflicts.has(acc.code)) natureCodes.push(acc.code);
    if (acc.row_id === null) {
      if (!pending) out.creates.push(acc);
      continue;
    }
    const p = fileByCode.get(acc.code) as ParsedRow;
    const issues = [...p.issues, ...(rowWarnings.get(acc.row_id) ?? [])];
    // Its intermediates are born active, also when the row is not.
    const branch = [acc.code, ...(out.intermediates_by_row.get(acc.row_id) ?? [])];
    issues.push(...groupIssues([...new Set(branch.flatMap((code) => groupsOf.get(code) ?? []))]));
    if (p.accepts_entries === false && !activeChildOf(acc.code)) {
      issues.push(issue('accepts_entries', 'leaf_accepts_entries', `${acc.code} no tiene subcuentas: se crea recibiendo movimientos.`, 'warning'));
    }
    if (p.is_active === false && !acc.inactive) {
      issues.push(issue('is_active', 'created_active', `${acc.code} tiene subcuentas activas (${activeChildOf(acc.code)}): se crea activa.`, 'warning'));
    }
    if (pending) {
      issues.push(issue(undefined, 'decision_required', waitMessage(pending), 'warning'));
    } else {
      out.creates.push(acc);
    }
    set(acc.row_id, {
      action: 'create',
      issues,
      existing_id: null,
      data: { code: acc.code, account_type: acc.account_type, nature: acc.nature, parent_code: acc.parent_code },
    });
  }

  if (natureCodes.length > 0) {
    out.cards.push(
      card(
        'puc_nature_conflict',
        natureCodes.length === 1
          ? `La cuenta ${listCodes(natureCodes, nameOf)} viene con una naturaleza distinta a la de su cuenta padre`
          : `${natureCodes.length} cuentas vienen con una naturaleza distinta a la de su cuenta padre: ${listCodes(natureCodes, nameOf)}`,
        { accounts: natureCodes.map((code) => ({ code, name: nameOf.get(code), nature: fileByCode.get(code)?.explicit_nature })) },
      ),
    );
  }

  // 7. Inactive ancestors of what this table activates: an account created or
  //    reactivated here never hangs from an inactive group. One an importer
  //    undo deactivated comes back as a reversible item of the row; one a
  //    person deactivated goes to `reactivate_inactive` (with «Omitir», the
  //    row and its descendants are skipped; they share the ancestor).
  const parentCodeOf = (code: string): string | null =>
    newByCode.get(code)?.parent_code ??
    intermediates.get(code)?.parent_code ??
    effective.get(code)?.parent_code ??
    null;
  const selfReactivated = new Set(out.updates.filter((u) => u.set.is_active === true).map((u) => u.code));
  const activating = [
    ...out.creates.filter((a) => a.row_id !== null && !a.inactive && !omitted.has(a.code)).map((a) => ({ row_id: a.row_id as number, code: a.code })),
    ...out.updates.filter((u) => u.set.is_active === true).map((u) => ({ row_id: u.row_id, code: u.code })),
  ];
  const reactivations = new Map<string, ChartPlan['reactivations'][number]>();
  const heldRows = new Set<number>();
  for (const a of activating) {
    let keptInactive: string | null = null;
    let failed: string | null = null;
    const byUndo: PlanAccount[] = [];
    const byPerson: PlanAccount[] = [];
    const visited = new Set<string>();
    for (let up = parentCodeOf(a.code); up && !visited.has(up); up = parentCodeOf(up)) {
      visited.add(up);
      const anc = effective.get(up);
      if (!anc || anc.is_active || anc.id === null || selfReactivated.has(up)) continue;
      // The file says it stays inactive: its row and this one contradict.
      if (fileByCode.get(up)?.is_active === false) {
        keptInactive = up;
        break;
      }
      // Its row does not load: nothing brings it back behind that error.
      const own = fileByCode.get(up);
      if (erroredCodes.has(up) || (own && out.rows.get(own.row.id)?.action === 'error')) {
        failed = up;
        break;
      }
      (anc.undone_by_import ? byUndo : byPerson).push(anc);
    }
    if (failed) {
      heldRows.add(a.row_id);
      const outcome = out.rows.get(a.row_id) as RowOutcome;
      out.rows.set(a.row_id, { ...outcome, action: 'error', issues: [...outcome.issues, parentError(a.code, failed)] });
      continue;
    }
    if (keptInactive) {
      heldRows.add(a.row_id);
      const outcome = out.rows.get(a.row_id) as RowOutcome;
      out.rows.set(a.row_id, {
        ...outcome,
        action: 'error',
        issues: [...outcome.issues, issue('is_active', 'parent_inactive', `${a.code} queda activa bajo ${keptInactive}, que tu archivo deja inactiva: activa ${keptInactive} o desactiva ${a.code}.`)],
      });
      continue;
    }
    for (const anc of byPerson) if (!inactiveByPerson.includes(anc.code)) inactiveByPerson.push(anc.code);
    const outcome = out.rows.get(a.row_id) as RowOutcome;
    if (byPerson.length > 0 && reactivateChoice !== CHART_DECISION_VALUES.reactivate_inactive.reactivate) {
      heldRows.add(a.row_id);
      const codes = byPerson.map((x) => x.code).join(', ');
      out.rows.set(
        a.row_id,
        reactivateChoice === CHART_DECISION_VALUES.reactivate_inactive.omit
          ? {
              ...outcome,
              action: 'skip',
              issues: [...outcome.issues, issue(undefined, 'excluded_by_decision', `Se omite la cuenta ${a.code}: su cuenta padre ${codes} está inactiva (decisión de la tarjeta).`, 'warning')],
            }
          : {
              ...outcome,
              issues: [...outcome.issues, issue(undefined, 'decision_required', `La cuenta padre ${codes} de ${a.code} está inactiva: elige en la tarjeta si se reactiva.`, 'warning')],
            },
      );
      continue;
    }
    for (const anc of [...byUndo, ...byPerson]) {
      if (!reactivations.has(anc.code)) {
        reactivations.set(anc.code, { account_id: anc.id as number, code: anc.code, row_id: a.row_id });
      }
      outcome.issues.push(issue(undefined, 'parent_reactivated', `Se reactivará la cuenta padre ${anc.code}.`, 'warning'));
    }
  }
  if (heldRows.size > 0) {
    // A new account under one that is held waits, or is left out, with it
    // (parents first): an inactive one does not go through the loop above.
    const held = new Set(allNew.filter((a) => a.row_id !== null && heldRows.has(a.row_id)).map((a) => a.code));
    for (const a of out.creates) {
      if (a.row_id === null || heldRows.has(a.row_id) || !a.parent_code || !held.has(a.parent_code)) continue;
      const parentRow = newByCode.get(a.parent_code)?.row_id;
      const parentOutcome = parentRow ? out.rows.get(parentRow) : undefined;
      const outcome = out.rows.get(a.row_id) as RowOutcome;
      held.add(a.code);
      heldRows.add(a.row_id);
      if (parentOutcome) out.rows.set(a.row_id, { ...outcome, action: parentOutcome.action, issues: [...outcome.issues, ...parentOutcome.issues.slice(-1)] });
    }
    out.creates = out.creates.filter((a) => a.row_id === null || !heldRows.has(a.row_id));
    out.updates = out.updates.filter((u) => !heldRows.has(u.row_id));
  }
  out.reactivations = [...reactivations.values()].filter((r) => !heldRows.has(r.row_id));
  if (inactiveByPerson.length > 0) {
    out.cards.push(
      card(
        'reactivate_inactive',
        inactiveByPerson.length === 1
          ? `La cuenta ${inactiveByPerson[0]} está inactiva`
          : `${inactiveByPerson.length} cuentas estaban desactivadas`,
        { accounts: inactiveByPerson },
      ),
    );
  }

  // Intermediates of omitted chains are not created either, nor those no
  // created row account hangs from (its rows failed or wait on a card).
  out.creates = out.creates.filter((a) => !omitted.has(a.code));
  const needed = new Set(out.creates.flatMap((a) => (a.row_id === null ? [] : (out.intermediates_by_row.get(a.row_id) ?? []))));
  out.creates = out.creates.filter((a) => a.row_id !== null || needed.has(a.code));
  // What the accounts really written do to the leaf above each of them: a free
  // one with an active subaccount becomes a group; any other one stays postable
  // (option B, or a subaccount born inactive).
  const activated = [
    ...out.creates
      .filter((a) => !a.inactive)
      .map((a) => ({
        parent: a.parent_code,
        row_id: a.row_id ?? out.creates.find((c) => c.row_id !== null && out.intermediates_by_row.get(c.row_id)?.includes(a.code))?.row_id ?? null,
      })),
    ...[...out.updates.filter((u) => u.set.is_active === true), ...out.reactivations].map((u) => ({ parent: parentCodeOf(u.code), row_id: u.row_id })),
  ];
  const flipped = new Set<string>();
  for (const { parent: code, row_id } of activated) {
    const parent = code ? effective.get(code) : undefined;
    if (!parent || row_id === null || flipped.has(parent.code) || !isFreeLeaf(parent)) continue;
    flipped.add(parent.code);
    if (parent.id === null) {
      out.template_flips.push(parent.code);
      continue;
    }
    out.flips.push({ account_id: parent.id, code: parent.code, row_id });
  }
  const kept = new Set<string>();
  for (const a of out.creates) {
    const parent = a.parent_code ? effective.get(a.parent_code) : undefined;
    if (!parent?.accepts_entries || parent.id === null || flipped.has(parent.code) || kept.has(parent.code)) continue;
    kept.add(parent.code);
    out.keep_postable.push({ account_id: parent.id, code: parent.code });
  }

  // 8. An account that comes back without active subaccounts is a leaf, also
  //    when it was a group account before the undo: it receives entries again.
  const states = new Map<string, boolean>([...effective.values()].map((a) => [a.code, a.is_active]));
  for (const u of out.updates) if (typeof u.set.is_active === 'boolean') states.set(u.code, u.set.is_active);
  for (const r of out.reactivations) states.set(r.code, true);
  for (const a of out.creates) states.set(a.code, !a.inactive);
  // A row that waits on a card may still end up active.
  for (const [code, p] of fileByCode) {
    if (p.is_active !== false && out.rows.get(p.row.id)?.issues.some((i) => i.code === 'decision_required')) states.set(code, true);
  }
  const groups = new Set<string>();
  for (const [code, active] of states) {
    if (active) for (let len = 1; len < code.length; len++) groups.add(code.slice(0, len));
  }
  // The writer counts every subaccount: a new one with only inactive ones is a leaf too.
  for (const a of out.creates) a.leaf = !groups.has(a.code);
  // A key may point at a code the plan did not have: as a group account it
  // cannot receive those entries.
  for (const a of out.creates) {
    const labels = input.mapped_codes?.get(a.code);
    if (a.leaf || !labels?.length) continue;
    const rowId = a.row_id ?? out.creates.find((c) => c.row_id !== null && out.intermediates_by_row.get(c.row_id)?.includes(a.code))?.row_id;
    if (rowId) {
      out.rows.get(rowId)?.issues.push(
        issue(undefined, 'mapped_group', `${a.code} está en Mapeo de cuentas (${[...new Set(labels)].join(', ')}) y se crea con subcuentas, así que no recibe movimientos: elige después uno de sus auxiliares en Mapeo de cuentas.`, 'warning'),
      );
    }
  }
  for (const u of out.updates) {
    if (u.set.is_active !== true || effective.get(u.code)?.accepts_entries || groups.has(u.code)) continue;
    u.set.accepts_entries = true;
    const outcome = out.rows.get(u.row_id) as RowOutcome;
    outcome.data = { ...outcome.data, accepts_entries: true };
    outcome.issues.push(issue('accepts_entries', 'leaf_again', `${u.code} vuelve sin subcuentas activas: recibirá movimientos.`, 'warning'));
  }
  return out;
}

/** An account a chart sheet of the import will add to the plan. */
export interface ComingAccount extends TypeNature {
  code: string;
  name: string;
  parent_code: string | null;
  is_active: boolean;
  accepts_entries: boolean;
}

/** What a chart sheet of the import will do to the plan, for the sheets that use its accounts. */
export interface ComingChart {
  creates: ComingAccount[];
  changes: { code: string; set: { name?: string; is_active?: boolean; accepts_entries?: boolean } }[];
}

/**
 * The plan after the sheet loads. A row left out by a card creates nothing; one
 * that still waits on a card that would create it counts as coming, because
 * its own card already says what is missing.
 */
export function comingChart(plan: ChartPlan, sheet: readonly ImportStagingRow[]): ComingChart {
  const creates = plan.creates.map((a): ComingAccount => ({
    code: a.code,
    name: a.name,
    account_type: a.account_type,
    nature: a.nature,
    parent_code: a.parent_code,
    is_active: !a.inactive,
    accepts_entries: a.leaf !== false,
  }));
  const known = new Set(creates.map((a) => a.code));
  const names = new Map(sheet.map((r) => [r.id, r.data?.name]));
  for (const [row_id, { action, data }] of plan.rows) {
    const code = typeof data.code === 'string' ? data.code : null;
    if (action !== 'create' || !code || known.has(code)) continue;
    const kind = pucTemplate().get(code) ?? classTypeNature(code);
    if (!kind) continue;
    known.add(code);
    creates.push({
      code,
      name: String(names.get(row_id) ?? code),
      account_type: (data.account_type as AccountType | undefined) ?? kind.account_type,
      nature: (data.nature as Nature | undefined) ?? kind.nature,
      parent_code: (data.parent_code as string | null | undefined) ?? null,
      is_active: true,
      accepts_entries: true,
    });
  }
  return {
    creates,
    changes: [
      ...plan.reactivations.map((r) => ({ code: r.code, set: { is_active: true } })),
      ...[...plan.flips.map((f) => f.code), ...plan.template_flips].map((code) => ({ code, set: { accepts_entries: false } })),
      ...plan.updates.map((u) => ({ code: u.code, set: u.set as ComingChart['changes'][number]['set'] })),
    ],
  };
}

function statusOf(outcome: RowOutcome): 'valid' | 'warning' | 'error' {
  if (outcome.action === 'error' || outcome.issues.some((i) => i.severity === 'error')) return 'error';
  return outcome.issues.some((i) => i.severity === 'warning') ? 'warning' : 'valid';
}

const PLAN_TABLE: ProbeEntityTable = { table: 'chart_of_accounts', tenant: 'organization_id' };

/**
 * §9.3/§6.2: what makes an account the undo would deactivate «already used».
 * Its active subaccounts go in `foreignActiveChildren` (an inactive one, e.g.
 * of another import already undone, does not hold it). The
 * mappings are NOT probed here: CONTRATO-CONTABLE allows reading them only
 * through `AccountMappingService` (see `mappedAccounts`).
 */
const CREATED_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: PLAN_TABLE,
  dependents: [
    { table: 'bank_accounts', column: 'chart_account_id', tenant: 'organization_id' },
    { table: 'budget_lines', column: 'account_id', tenant: 'none' },
    { table: 'intercompany_transactions', column: 'account_id', tenant: 'organization_id' },
    { table: 'consolidation_adjustments', column: 'account_id', tenant: 'none' },
  ],
};

/** Snapshot of an undo item (`before`/`after` are JSON objects). */
const snap = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** Importer history of one account, as `loadPlan` reads it. */
export interface ChartAccountHistoryItem {
  entity_id: number;
  /** Item id: the history is ordered by it (newer last). */
  id: number;
  action: string;
  revert_status: string;
  before: unknown;
  reverted_at?: Date | null;
}

/**
 * Accounts that are inactive because an importer undo left them so (§5.3.1):
 * walking back from the newest item, every `updated` item is a reverted
 * reactivation (`before.is_active = false`) and the chain ends in a reverted
 * `created`. A reverted rename says nothing of the state, as long as the undo
 * that left the account inactive came after it. So «import → undo → reimport → undo» is still an importer undo;
 * any other item on the way (a reactivation that a person had deactivated
 * before, an item still live) means a person decides.
 */
export function accountsUndoneByImport(items: ChartAccountHistoryItem[]): Set<number> {
  const byAccount = new Map<number, ChartAccountHistoryItem[]>();
  for (const i of items) byAccount.set(i.entity_id, [...(byAccount.get(i.entity_id) ?? []), i]);
  const out = new Set<number>();
  for (const [accountId, history] of byAccount) {
    const newestFirst = [...history].sort((a, b) => b.id - a.id);
    /** Last undo of a change that left the state alone, still without a later undo that deactivates. */
    let after: number | null = null;
    for (const item of newestFirst) {
      if (item.revert_status !== 'reverted') break;
      const at = item.reverted_at ? new Date(item.reverted_at).getTime() : null;
      // The retention (u2-11) removes `before` after 7 days: with a reverted
      // `created` further back, the rule of §5.3.1 holds without it.
      const leftInactive = item.action === 'created' || (item.action === 'updated' && (!item.before || snap(item.before).is_active === false));
      if (leftInactive) {
        if (after !== null && at !== null && at >= after) after = null;
      } else if (item.action === 'updated' && !('is_active' in snap(item.before)) && at !== null) {
        after = Math.max(after ?? at, at);
      } else break;
      if (item.action === 'created') {
        if (after === null) out.add(accountId);
        break;
      }
    }
  }
  return out;
}

/**
 * Items whose undo leaves the account inactive: `created`, and `updated`
 * items that reactivated it (`before.is_active = false`).
 */
const deactivates = (item: ImportRunItem): boolean =>
  item.action === 'created' || (item.action === 'updated' && snap(item.before).is_active === false);

/** `updated` items whose undo makes the account postable again. */
const restoresPostable = (item: ImportRunItem): boolean =>
  item.action === 'updated' && snap(item.before).accepts_entries === true;

/** `updated` items whose undo makes active again an account the file deactivated. */
const activates = (item: ImportRunItem): boolean =>
  item.action === 'updated' && snap(item.before).is_active === true && snap(item.after).is_active === false;

/** Hash of a captured `after`, as the undo recomputes it. */
const hashOf = (after: Record<string, unknown>): string => computeImportAfterHash(after, Object.keys(after));

/**
 * One item per account (`import_run_items` has one created/updated item per
 * record and run, and a later one would keep the first `before`): an account
 * renamed by its row that also became a group account, or a reactivated one
 * that also did, is ONE item with the union of `before` and `after`.
 */
class ChartItems {
  private readonly byRow = new Map<number, ChartRunItem[]>();
  private readonly byAccount = new Map<number, ChartRunItem>();

  /**
   * `stored`: what earlier tables of the same run already recorded of these
   * accounts. The plan may come in several sheets, and the item is one per
   * account and run: this one goes with the union, and `upsertItem` completes
   * the stored `before` with the columns it did not have.
   */
  constructor(private readonly stored: ReadonlyMap<number, Pick<ChartRunItem, 'before' | 'after'>> = new Map()) {}

  add(rowId: number, item: Omit<ChartRunItem, 'entity' | 'after_hash'>): void {
    const known = this.byAccount.get(item.entity_id);
    if (known) {
      if (known.before) known.before = { ...item.before, ...known.before };
      known.after = { ...known.after, ...item.after };
      return;
    }
    const earlier = this.stored.get(item.entity_id);
    const added: ChartRunItem = {
      ...item,
      ...(earlier ? { before: item.before && { ...item.before, ...earlier.before }, after: { ...earlier.after, ...item.after } } : {}),
      entity: 'chart_of_accounts',
      after_hash: null,
    };
    this.byAccount.set(item.entity_id, added);
    this.byRow.set(rowId, [...(this.byRow.get(rowId) ?? []), added]);
  }

  rows(): number[] {
    return [...this.byRow.keys()];
  }

  of(rowId: number): ChartRunItem[] {
    return (this.byRow.get(rowId) ?? []).map((i) => ({ ...i, after_hash: i.after ? hashOf(i.after) : null }));
  }
}

export const CHART_REVERT_MESSAGE_KEYS = {
  used_downstream: 'imports.revert.blocked.chart_of_accounts.used_downstream',
} as const;

// ─── Adapter ────────────────────────────────────────────────────────────────

export class ChartOfAccountsImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(ChartOfAccountsImportTarget.name);

  readonly key = 'chart_of_accounts' as const;
  readonly movements: readonly MovementKind[] = ['chart_upsert'];
  readonly fields = CHART_OF_ACCOUNTS_IMPORT_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  readonly dependsOn = [] as const;
  readonly matchKeys = [['code']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.chart_of_accounts.load;
  readonly revertPermission =
    IMPORT_TARGET_PERMISSIONS.chart_of_accounts.revert as readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  /** The undo engine passes the items of a run together (children before parents). */
  readonly revertUnit = 'target' as const;
  /** Cards {@link decisionCards} opens; the staging leaves them to this target. */
  readonly decisionKinds = CHART_DECISION_KINDS;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly accounts: Pick<ChartOfAccountsService, 'importAccountsForEntity'>,
    private readonly fiscalScope: Pick<
      FiscalScopeService,
      'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'
    >,
    private readonly mappings: Pick<AccountMappingService, 'getMappings'>,
    private readonly seeder: Pick<DefaultChartOfAccountsSeederService, 'seed'>,
  ) {}

  /** `1105.10` and `110510` are the same account: they repeat in the file. */
  matchKeyOf(data: Record<string, unknown>): string | null {
    return normalizeChartCode(data.code);
  }

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  // ── Plan of the organization (§5.5) ────────────────────────────────────────

  /** With one plan for every store, writing it asks for the pair of the organization too. */
  loadPermissions({ organization_id }: { organization_id: number }): Promise<string[]> {
    return sharedLoadPermissions(this.prisma.withoutScope() as unknown as Db, this.fiscalScope, this.key, organization_id);
  }

  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, this.key, run, undoing);
  }

  revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertNotices(db, run, undoing);
  }

  /** «Esta contabilidad es de la organización: afecta a 4 tiendas». */
  async tableNotices(): Promise<ImportTableNotice[]> {
    return sharedBooksNotice(await storesSharingBooks(this.prisma.withoutScope() as unknown as Db, this.fiscalScope, Number(RequestContextService.getOrganizationId())));
  }

  // ── Plan loading ───────────────────────────────────────────────────────────

  /**
   * The plan of one accounting entity with lines, mappings and the importer
   * undo marks of the accounts the rules look at. Always org-scoped.
   */
  private async loadPlan(
    db: Db,
    organization_id: number,
    store_id: number,
    accounting_entity_id: number | null,
    loading: boolean,
  ): Promise<{ plan: Map<string, PlanAccount>; mapped?: Map<string, string[]> }> {
    const plan = new Map<string, PlanAccount>();
    if (accounting_entity_id === null) return { plan };
    const accounts = await db.chart_of_accounts.findMany({
      where: { organization_id, accounting_entity_id },
      select: {
        id: true,
        code: true,
        name: true,
        account_type: true,
        nature: true,
        // It may hang from a row of the inherited plan.
        parent: { select: { code: true } },
        is_active: true,
        accepts_entries: true,
      },
    });
    if (accounts.length === 0) return { plan };
    const ids = accounts.map((a) => a.id);
    const org = { organization_id };
    const withLines = new Set(
      (
        await rows<{ id: number }>(
          db,
          importScopedSql`SELECT a."id" FROM "chart_of_accounts" a
            WHERE a."id" = ANY(${ids}::int[]) AND ${tenantSql(org, 'a')}
              AND EXISTS (SELECT 1 FROM "accounting_entry_lines" l WHERE l."account_id" = a."id")`,
        )
      ).map((r) => toId(r.id)),
    );
    const inBanks = new Set(
      (
        await db.bank_accounts.findMany({
          where: { organization_id, chart_account_id: { in: ids } },
          select: { chart_account_id: true },
        })
      ).map((b) => b.chart_account_id),
    );
    // The chain of reverted importer items back to a reverted `created`
    // decides (§5.3.1), not only the last item.
    const history = await rows<{ entity_id: number; id: number; action: string; revert_status: string; before: unknown; reverted_at: Date | null }>(
      db,
      importScopedSql`SELECT i."entity_id", i."id", i."action", i."revert_status", i."before", i."reverted_at"
        FROM "import_run_items" i
        WHERE i."entity" = 'chart_of_accounts' AND i."entity_id" = ANY(${ids}::int[])
          AND ${tenantSql(org, 'i')}
        ORDER BY i."entity_id", i."id"`,
    );
    const undone = accountsUndoneByImport(
      history.map((h) => ({ ...h, entity_id: toId(h.entity_id), id: toId(h.id) })),
    );
    const mapped = await this.mappedCodes(
      organization_id,
      store_id,
      accounts.filter((a) => a.accepts_entries).map((a) => a.code),
      loading,
    );
    const usedBy = await this.usedByCode(db, organization_id, accounting_entity_id, accounts.map((a) => a.code));
    for (const a of accounts) {
      plan.set(a.code, {
        id: a.id,
        code: a.code,
        name: a.name,
        account_type: a.account_type as AccountType,
        nature: a.nature as Nature,
        parent_code: a.parent?.code ?? null,
        is_active: a.is_active,
        accepts_entries: a.accepts_entries,
        has_lines: withLines.has(a.id),
        mapped: mapped.get(a.code) ?? [],
        undone_by_import: !a.is_active && undone.has(a.id),
        bank_linked: inBanks.has(a.id),
        used_by: usedBy.get(a.code),
      });
    }
    return { plan, mapped };
  }

  /**
   * What chose an account by its code, stored as text (no foreign key): only
   * for a notice, the engine falls back to the mapping. With an entity of one
   * store, only the products of that store use its plan.
   */
  private async usedByCode(
    db: Db,
    organization_id: number,
    accounting_entity_id: number,
    codes: string[],
  ): Promise<Map<string, string[]>> {
    const org = { organization_id };
    const found = await rows<{ code: string; used_by: string }>(
      db,
      importScopedSql`WITH plan_stores AS (
          SELECT s."id" FROM "stores" s
          JOIN "accounting_entities" e ON e."id" = ${accounting_entity_id} AND e."organization_id" = s."organization_id"
          WHERE ${tenantSql(org, 's')} AND (e."store_id" IS NULL OR e."store_id" = s."id")
        ), used AS (
          SELECT p."account_code" AS code, 1 AS pos, 'productos' AS used_by FROM "products" p
            WHERE p."store_id" IN (SELECT "id" FROM plan_stores) AND p."state" <> 'archived'
          UNION SELECT v."account_code", 2, 'variantes de producto' FROM "product_variants" v
            JOIN "products" p ON p."id" = v."product_id"
            WHERE p."store_id" IN (SELECT "id" FROM plan_stores) AND p."state" <> 'archived'
          UNION SELECT c."account_code", 3, 'categorías' FROM "categories" c
            WHERE c."store_id" IN (SELECT "id" FROM plan_stores) AND c."state" <> 'archived'
          UNION SELECT x."account_code", 4, 'categorías de gasto' FROM "expense_categories" x
            WHERE ${tenantSql(org, 'x')} AND x."is_active"
          UNION SELECT a.code, 5, 'categorías de activos fijos' FROM "fixed_asset_categories" f
            CROSS JOIN LATERAL (VALUES (f."asset_account_code"), (f."depreciation_account_code"), (f."expense_account_code")) AS a(code)
            WHERE ${tenantSql(org, 'f')} AND f."is_active"
          UNION SELECT w."account_code", 6, 'conceptos de retención' FROM "withholding_concepts" w
            WHERE ${tenantSql(org, 'w')} AND w."is_active"
              AND (w."accounting_entity_id" IS NULL OR w."accounting_entity_id" = ${accounting_entity_id})
        )
        SELECT code, used_by FROM used WHERE code = ANY(${codes}::text[]) ORDER BY code, pos`,
    );
    const out = new Map<string, string[]>();
    for (const u of found) out.set(u.code, [...(out.get(u.code) ?? []), u.used_by]);
    return out;
  }

  /**
   * Mapping concepts by account code, read ONLY through
   * `AccountMappingService.getMappings` (CONTRATO-CONTABLE). Fail closed:
   * when the reader fails, every postable code of `postable` counts as mapped,
   * so no leaf becomes a group account silently. The load has the answers of
   * the cards already: «Omitir» would reach leaves nobody was asked about, so
   * there the failure stops the table.
   */
  private async mappedCodes(
    organization_id: number,
    store_id: number,
    postable: string[],
    loading: boolean,
  ): Promise<Map<string, string[]>> {
    const mapped = new Map<string, string[]>();
    try {
      const entries = await this.mappings.getMappings(organization_id, undefined, store_id);
      for (const m of entries) {
        for (const code of new Set([m.account_code, m.effective_account_code].filter((c): c is string => !!c))) {
          mapped.set(code, [...(mapped.get(code) ?? []), mappingConceptLabel(m.mapping_key)]);
        }
      }
    } catch (error) {
      if (loading) throw error;
      this.logger.warn(`chart import: mappings unreadable (${(error as Error).message}); treating leaves as mapped`);
      for (const code of postable) mapped.set(code, ['Mapeo de cuentas']);
    }
    return mapped;
  }

  /**
   * With an empty plan and the seed chosen, the template is the plan of the
   * preview: its mapped leaves come from the same reader the load uses after
   * the seed (the defaults point at template codes even with no plan yet).
   */
  private async templateMapped(
    organization_id: number,
    store_id: number,
    planSize: number,
    decisions: Partial<Record<ImportDecisionKind, string>>,
    loading: boolean,
  ): Promise<Map<string, string[]> | undefined> {
    if (planSize > 0 || decisions.puc_seed !== CHART_DECISION_VALUES.puc_seed.seed) return undefined;
    const postable = [...pucTemplate().values()].filter((t) => t.accepts_entries).map((t) => t.code);
    return this.mappedCodes(organization_id, store_id, postable, loading);
  }

  /** Every non-excluded staging row of the table (context of a subset). */
  private async tableRows(
    db: Db,
    store_id: number,
    table_id: string,
  ): Promise<ImportStagingRow[]> {
    if (!/^\d+$/.test(String(table_id))) return [];
    const found = await rows<{ id: bigint | number; row_number: number; data: Record<string, unknown>; status: string; row_ref: string; errors: unknown }>(
      db,
      importScopedSql`SELECT s."id", s."row_number", s."data", s."status", s."row_ref", s."errors"
        FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 's')}
          AND s."excluded" = false AND s."status" <> 'excluded'`,
    );
    return found.map((r) => ({
      id: toId(r.id),
      table_id: String(table_id),
      row_ref: r.row_ref,
      row_number: r.row_number,
      data: r.data ?? {},
      action: 'create',
      status: r.status as ImportStagingRow['status'],
      issues: Array.isArray(r.errors) ? (r.errors as ImportRowIssue[]) : [],
    }));
  }

  /**
   * The table against the plan of the entity: `outside` are the rows the call
   * does not decide. The preview and the load share it.
   */
  private async evaluate(
    db: Db,
    rows: ImportStagingRow[],
    outside: ImportStagingRow[],
    decisions: Partial<Record<ImportDecisionKind, string>>,
    tenant: { organization_id: number; store_id: number; accounting_entity_id: number | null },
    confirmed?: ConfirmedLeaves,
    other_sheet_codes?: ReadonlySet<string>,
  ): Promise<ChartPlan> {
    const { organization_id, store_id } = tenant;
    // Only the load brings what each typed confirmation listed.
    const loading = confirmed !== undefined;
    const { plan, mapped } = await this.loadPlan(db, organization_id, store_id, tenant.accounting_entity_id, loading);
    const inherited = new Set(
      (await db.chart_of_accounts.findMany({ where: { organization_id, accounting_entity_id: null }, select: { code: true } })).map((a) => a.code),
    );
    return planChartImport({
      rows,
      outside,
      plan,
      empty_plan: plan.size === 0,
      inherited_plan: plan.size === 0 && inherited.size > 0,
      inherited_codes: inherited,
      template_mapped: await this.templateMapped(organization_id, store_id, plan.size, decisions, loading),
      mapped_codes: mapped,
      other_sheet_codes,
      decisions,
      confirmed,
    });
  }

  /** Codes the other PUC sheets of the same import bring in rows that load. */
  private async otherSheetCodes(db: Db, store_id: number, table_id: string): Promise<Set<string>> {
    if (!/^\d+$/.test(String(table_id))) return new Set();
    const found = await rows<{ code: unknown }>(
      db,
      importScopedSql`SELECT s."data"->'code' AS code
        FROM "import_tables" me
        JOIN "import_tables" t ON t."run_id" = me."run_id" AND t."id" <> me."id"
        JOIN "import_staging_rows" s ON s."table_id" = t."id"
        WHERE me."id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'me')}
          AND t."target_key" = ${this.key} AND t."status" <> 'skipped'
          AND s."excluded" = false AND s."status" NOT IN ('excluded', 'error')`,
    );
    return new Set(found.map((r) => normalizeChartCode(r.code)).filter((c): c is string => c !== null));
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  private async previewPlan(
    stagingRows: ImportStagingRow[],
    scope: ImportValidateScope & ImportValidationPass,
  ): Promise<ChartPlan> {
    // The staging validates the table in pages with the same answers: one
    // evaluation serves the whole pass.
    const known = scope.pass?.get(this.key) as ChartPlan | undefined;
    if (known && stagingRows.every((r) => known.rows.has(r.id))) return known;
    const evaluated = await this.evaluatePreview(stagingRows, scope);
    scope.pass?.set(this.key, evaluated);
    return evaluated;
  }

  private async evaluatePreview(
    stagingRows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ChartPlan> {
    const store_id = Number(RequestContextService.getStoreId());
    const organization_id = Number(RequestContextService.getOrganizationId());
    const db = this.prisma.withoutScope() as unknown as Db;
    const accounting_entity_id = await this.fiscalScope.findFiscalAccountingEntityId({
      organization_id,
      store_id,
    });
    // The preview validates the whole table: the hierarchy spans pages.
    const ids = new Set(stagingRows.map((r) => r.id));
    const rest = (await this.tableRows(db, store_id, scope.table_id)).filter((r) => !ids.has(r.id));
    return this.evaluate(
      db,
      [...stagingRows, ...rest],
      [],
      scope.decisions ?? {},
      { organization_id, store_id, accounting_entity_id },
      undefined,
      await this.otherSheetCodes(db, store_id, scope.table_id),
    );
  }

  /**
   * What the chart sheets of a run will leave in the plan, decided by the same
   * rules as their load, for the preview of the tables that use the accounts
   * (§6.7). `puc_seed` is the answer of the run: one sheet may carry it for all.
   */
  async comingChart(
    db: Db,
    tenant: { organization_id: number; store_id: number; accounting_entity_id: number | null },
    run_id: number,
    table_ids: string[],
    puc_seed: string | null,
  ): Promise<ComingChart[]> {
    const { organization_id, store_id, accounting_entity_id } = tenant;
    const out: ComingChart[] = [];
    if (puc_seed === CHART_DECISION_VALUES.puc_seed.seed) {
      const existing = await db.chart_of_accounts.count({
        where: {
          organization_id,
          OR: [{ accounting_entity_id: null }, ...(accounting_entity_id === null ? [] : [{ accounting_entity_id }])],
        },
      });
      if (existing === 0) {
        out.push({ creates: [...pucTemplate().values()].map((t) => ({ ...t, parent_code: t.parent_code ?? null, is_active: true })), changes: [] });
      }
    }
    const decisions = await this.decisionsOf(db, run_id, store_id, table_ids);
    for (const table_id of table_ids) {
      const answers = { ...(puc_seed ? { puc_seed } : {}), ...decisions.get(table_id)?.answers };
      const sheet = await this.tableRows(db, store_id, table_id);
      const codes = await this.otherSheetCodes(db, store_id, table_id);
      out.push(comingChart(await this.evaluate(db, sheet, [], answers, tenant, undefined, codes), sheet));
    }
    return out;
  }

  async validateRows(
    stagingRows: ImportStagingRow[],
    scope: ImportValidateScope & ImportValidationPass,
  ): Promise<ImportRowValidation[]> {
    const live = stagingRows.filter((r) => r.status !== 'excluded');
    // The staging hands a row the `duplicate` card left out as `skip`.
    const asked = live.map((r) =>
      r.action === 'skip' ? { ...r, issues: [issue(undefined, DUPLICATE_LEFT_OUT, 'Esta fila se repite en el archivo.', 'warning')] } : r,
    );
    const result = await this.previewPlan(asked, scope);
    return live.map((row) => {
      const outcome = result.rows.get(row.id) ?? {
        action: 'error' as const,
        issues: [issue(undefined, 'not_evaluated', 'No se pudo evaluar la fila.')],
        existing_id: null,
        data: {},
      };
      return {
        row_id: row.id,
        status: statusOf(outcome),
        action: outcome.action,
        existing_id: outcome.existing_id,
        // Only the code comes back normalized. The load decides again from the
        // stored row, so what the file says (parent, type, nature) must stay
        // as the file says it, never as this evaluation resolved it.
        data: { ...row.data, ...(outcome.data.code ? { code: outcome.data.code } : {}) },
        issues: outcome.issues,
      };
    });
  }

  /** Cards of the whole table (read-only; the staging persists them). */
  async decisionCards(scope: ImportValidateScope & ImportValidationPass, stagingRows: ImportStagingRow[] = []): Promise<ChartDecisionCard[]> {
    const live = stagingRows.filter((r) => r.status !== 'excluded');
    return (await this.previewPlan(live, scope)).cards;
  }

  // ── Seed pre-step (card `puc_seed`) ───────────────────────────────────────

  /**
   * Committed pre-step of the table (§6.1): with `puc_seed = 'seed'` and an
   * entity without plan, seeds the Colombian PUC ONLY through
   * `DefaultChartOfAccountsSeederService.seed()` (its own transaction and its
   * 2650 clash rule). Idempotent: a plan that already has accounts is never
   * seeded again. The seed is not undone (the card says so).
   */
  async seedChartIfDecided(
    snapshot: Pick<ImportJobSnapshot, 'organization_id' | 'store_id'>,
    decisions: Partial<Record<ImportDecisionKind, string>>,
  ): Promise<{ seeded: boolean; accounts_processed: number }> {
    if (decisions.puc_seed !== CHART_DECISION_VALUES.puc_seed.seed) {
      return { seeded: false, accounts_processed: 0 };
    }
    const entityId = await this.fiscalScope.findFiscalAccountingEntityId({
      organization_id: snapshot.organization_id,
      store_id: snapshot.store_id,
    });
    if (entityId !== null) {
      // The organization's inherited rows count as a plan too (as in the seeder).
      const count = await (this.prisma.withoutScope() as unknown as Db).chart_of_accounts.count({
        where: {
          organization_id: snapshot.organization_id,
          OR: [{ accounting_entity_id: entityId }, { accounting_entity_id: null }],
        },
      });
      if (count > 0) return { seeded: false, accounts_processed: 0 };
    }
    const result = await this.seeder.seed({
      organization_id: snapshot.organization_id,
      store_id: snapshot.store_id,
    });
    return { seeded: true, accounts_processed: result.accounts_processed };
  }

  /**
   * Runner hook: the seed, committed before the transaction of the table. The
   * seed is not an item of the run (it is not undone): its trace goes to
   * `audit_logs` (§5.5). What a retry does not change (a fiscal setup the
   * person has to complete, another refusal) never stops the whole import
   * here: {@link applyPage} finds the plan still empty and says it on the rows.
   */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'organization_id' | 'store_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Partial<Record<string, string>>,
  ): Promise<void> {
    let seed: { seeded: boolean; accounts_processed: number };
    try {
      seed = await this.seedChartIfDecided(snapshot, decisions as Partial<Record<ImportDecisionKind, string>>);
    } catch (error) {
      if (isAlreadySeeded(error)) return;
      if (!isPermanentRefusal(error)) throw error;
      this.logger.warn(`chart import ${snapshot.public_id}: seed not possible: ${(error as Error).message}`);
      return;
    }
    if (!seed.seeded) return;
    try {
      await (this.prisma.withoutScope() as unknown as Db).audit_logs.create({
        data: {
          user_id: snapshot.user_id,
          store_id: snapshot.store_id,
          organization_id: snapshot.organization_id,
          action: 'import.chart_seeded',
          resource: 'import_run',
          resource_id: snapshot.run_id,
          metadata: { public_id: snapshot.public_id, accounts_processed: seed.accounts_processed },
        },
      });
    } catch (error) {
      // The seed is committed: its trace never stops the load.
      this.logger.error(`chart import ${snapshot.public_id}: seed not audited: ${(error as Error).message}`);
    }
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /** Answers of each table, and the leaves each typed confirmation listed. */
  private async decisionsOf(
    tx: Db,
    run_id: number,
    store_id: number,
    table_ids: string[],
  ): Promise<Map<string, { answers: Partial<Record<ImportDecisionKind, string>>; confirmed: ConfirmedLeaves }>> {
    const found = await rows<{ kind: string; chosen: unknown; suggested: unknown; table_id: string | null }>(
      tx,
      importScopedSql`SELECT d."kind", d."chosen", d."suggested", d."table_id"::text AS table_id
        FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'd')}
          AND d."status" = 'resolved'
          AND (d."table_id" IS NULL OR d."table_id"::text = ANY(${table_ids}::text[]))`,
    );
    const byTable = new Map<string, { answers: Partial<Record<ImportDecisionKind, string>>; confirmed: ConfirmedLeaves }>();
    for (const tableId of table_ids) {
      const answers: Partial<Record<ImportDecisionKind, string>> = {};
      const confirmed: ConfirmedLeaves = {};
      // The answer of the table wins over the one of the run.
      for (const d of [...found.filter((x) => x.table_id === null), ...found.filter((x) => x.table_id === tableId)]) {
        const v = chosenValue(d.chosen);
        if (v === null) continue;
        answers[d.kind as ImportDecisionKind] = v;
        const listed = snap(snap(d.suggested).details).accounts;
        if ((d.kind === 'puc_leaf_with_entries' || d.kind === 'puc_leaf_mapped') && Array.isArray(listed)) {
          confirmed[d.kind] = new Set(listed.map(String));
        }
      }
      byTable.set(tableId, { answers, confirmed });
    }
    return byTable;
  }

  /** Advisory lock of the plan of one entity (`puc:<id>`), org-scoped. */
  private async lockPlan(tx: Db, organization_id: number, accounting_entity_id: number): Promise<void> {
    const owned = await rows<{ id: number }>(
      tx,
      importScopedSql`SELECT "id" FROM "accounting_entities"
        WHERE "id" = ${accounting_entity_id} AND ${tenantSql({ organization_id })}`,
    );
    // Fail closed: an entity of another organization is never locked nor written.
    if (owned.length !== 1) {
      throw new Error(`accounting entity ${accounting_entity_id} is not of organization ${organization_id}`);
    }
    await importScopedExecuteRaw(
      tx,
      importScopedSql`SELECT pg_advisory_xact_lock(hashtext(${`puc:${accounting_entity_id}`}::text))
        FROM "accounting_entities"
        WHERE "id" = ${accounting_entity_id} AND ${tenantSql({ organization_id })}`,
    );
  }

  private async setFields(
    tx: Db,
    organization_id: number,
    accounting_entity_id: number,
    account_id: number,
    data: Partial<Record<ChartUndoField, string | boolean>>,
  ): Promise<void> {
    const res = await tx.chart_of_accounts.updateMany({
      where: { id: account_id, organization_id, accounting_entity_id },
      data: { ...(data as ChartFieldsWrite), updated_at: new Date() },
    });
    if (res.count !== 1) {
      throw new Error(`chart_of_accounts ${account_id} is not of organization ${organization_id}`);
    }
  }

  private async readFields(
    tx: Db,
    organization_id: number,
    ids: number[],
    fields: readonly ChartUndoField[],
  ): Promise<Map<number, Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    const found = await tx.chart_of_accounts.findMany({
      where: { id: { in: ids }, organization_id },
      select: { id: true, name: true, is_active: true, accepts_entries: true },
    });
    return new Map(
      found.map((a) => [
        a.id,
        Object.fromEntries(fields.map((f) => [f, (a as Record<string, unknown>)[f]])),
      ]),
    );
  }

  /**
   * The whole table is one group, so the runner never splits the hierarchy in
   * pages. Its head is a row that loads: a row with an error is not the parent
   * of the table (its own subaccounts are rejected by the plan).
   */
  async previewTree(stagingRows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const live = stagingRows.filter((r) => r.status !== 'excluded' && r.status !== 'error');
    if (live.length === 0) return [];
    return [{ head_row_id: live[0].id, group_key: live[0].row_ref, row_ids: live.map((r) => r.id) }];
  }

  /**
   * Writes the table in `ctx.tx` (one transaction per table, D9). Order:
   * inactive ancestors that come back, leaves that become group accounts (and the B-option toggle), the new
   * accounts through `importAccountsForEntity`, the updates of existing
   * accounts. A `P2002` becomes {@link ChartCodeConflictError}.
   */
  async applyPage(
    stagingRows: ImportStagingRow[],
    ctx: ApplyCtx,
  ): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const organization_id = snapshot.organization_id;
    const store_id = snapshot.store_id;
    const run = (
      await rows<{ id: number }>(
        tx,
        importScopedSql`SELECT r."id" FROM "import_runs" r
          WHERE r."public_id" = ${ctx.run_public_id}::uuid AND ${tenantSql({ store_id }, 'r')}`,
      )
    )[0];
    if (!run) throw new Error(`Import run ${ctx.run_public_id} is not of store ${store_id}`);
    let accounting_entity_id: number;
    try {
      accounting_entity_id = (await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx })).id;
    } catch (error) {
      const message = fiscalSetupMessage(error);
      if (!message) throw error;
      return stagingRows
        .filter((r) => r.status !== 'excluded')
        .map((r): ImportApplyRowResult => ({ row_id: BigInt(r.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', message } }));
    }
    await this.lockPlan(tx, organization_id, accounting_entity_id);

    const live = stagingRows.filter((r) => r.status !== 'excluded');
    const tableIds = [...new Set(live.map((r) => String(r.table_id)))];
    const decisions = await this.decisionsOf(tx, toId(run.id), store_id, tableIds);
    const results: ImportApplyRowResult[] = [];
    for (const tableId of tableIds) {
      const tableRows = live.filter((r) => String(r.table_id) === tableId);
      const { answers: decided, confirmed } = decisions.get(tableId) ?? { answers: {}, confirmed: {} };
      const ids = new Set(tableRows.map((r) => r.id));
      // Rows with an error, which the runner does not load.
      const outside = (await this.tableRows(tx, store_id, tableId)).filter((r) => !ids.has(r.id));
      const plan = await this.evaluate(tx, tableRows, outside, decided, { organization_id, store_id, accounting_entity_id }, confirmed);
      if (plan.rows.size > 0 && plan.cards.some((c) => c.kind === 'puc_seed') && decided.puc_seed === CHART_DECISION_VALUES.puc_seed.seed) {
        // The seed was chosen and the plan is still empty (the pre-step was
        // refused): never load a custom plan over an empty one by accident.
        const message = 'No se pudo sembrar el PUC colombiano en tu tienda: revisa su configuración fiscal y vuelve a cargar, o deja fuera esta tabla.';
        results.push(...tableRows.map((row): ImportApplyRowResult => ({ row_id: BigInt(row.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', message } })));
        continue;
      }
      results.push(...(await this.writeTable(tx, tableRows, plan, organization_id, accounting_entity_id, toId(run.id))));
    }
    return results;
  }

  private async writeTable(
    tx: Db,
    tableRows: ImportStagingRow[],
    plan: ChartPlan,
    organization_id: number,
    accounting_entity_id: number,
    run_id: number,
  ): Promise<ImportApplyRowResult[]> {
    /** Accounts changed for a row besides its own, by that row. */
    const sides: { row_id: number; account_id: number; before: Record<string, unknown> | null; after: Record<string, unknown> }[] = [];

    // 0. Inactive ancestors reactivated for a row (reversible `updated`
    //    items), before their children are created or reactivated.
    for (const r of plan.reactivations) {
      const before = (await this.readFields(tx, organization_id, [r.account_id], ['is_active'])).get(r.account_id) ?? { is_active: false };
      await this.setFields(tx, organization_id, accounting_entity_id, r.account_id, { is_active: true });
      sides.push({ row_id: r.row_id, account_id: r.account_id, before, after: { is_active: true } });
    }

    // 1. Leaves that become group accounts (reversible `updated` items) and
    //    option B (kept postable): the planner never creates under a postable
    //    parent, so B lowers the flag only for the write and restores it.
    const toggled = [...plan.flips.map((f) => f.account_id), ...plan.keep_postable.map((k) => k.account_id)];
    const flipBefore = await this.readFields(tx, organization_id, toggled, ['accepts_entries']);
    for (const id of toggled) {
      await this.setFields(tx, organization_id, accounting_entity_id, id, { accepts_entries: false });
    }

    // 2. New accounts, parents before children, in this transaction.
    const created = new Map<string, number>();
    if (plan.creates.length > 0) {
      const input: ImportAccountForEntityRow[] = plan.creates.map((a) => ({
        code: a.code,
        name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        parent_code: a.parent_code,
      }));
      try {
        const res = await this.accounts.importAccountsForEntity(accounting_entity_id, input, { tx, organization_id });
        for (const c of res.created_accounts) created.set(c.code, c.id);
        if (res.created_accounts.length !== plan.creates.length) {
          // Another writer created one of the codes inside the lock window
          // (it does not take the lock): the plan is stale.
          const missing = plan.creates.find((a) => !created.has(a.code));
          throw new ChartCodeConflictError(missing?.code ?? null);
        }
      } catch (error) {
        if (error instanceof ChartCodeConflictError) throw error;
        if (isP2002(error)) {
          throw new ChartCodeConflictError(this.conflictCode(error, plan), error);
        }
        throw error;
      }
    }
    const inactive = plan.creates.filter((a) => a.inactive).map((a) => created.get(a.code) as number);
    if (inactive.length > 0) {
      await tx.chart_of_accounts.updateMany({
        where: { id: { in: inactive }, organization_id, accounting_entity_id },
        data: { is_active: false },
      });
    }
    const leaves = plan.creates.filter((a) => a.leaf).map((a) => created.get(a.code) as number);
    if (leaves.length > 0) {
      await tx.chart_of_accounts.updateMany({
        where: { id: { in: leaves }, organization_id, accounting_entity_id, accepts_entries: false },
        data: { accepts_entries: true },
      });
    }
    for (const k of plan.keep_postable) {
      await this.setFields(tx, organization_id, accounting_entity_id, k.account_id, { accepts_entries: true });
    }
    const reactivated = new Set(plan.updates.filter((u) => u.set.is_active === true).map((u) => u.row_id));
    const byRowNumber = [...tableRows].sort((a, b) => a.row_number - b.row_number);
    for (const f of plan.flips) {
      // Attached to the first written row whose account hangs from the leaf.
      const owner =
        byRowNumber.find((r) => {
          const outcome = plan.rows.get(r.id);
          const code = String(outcome?.data.code ?? '');
          if (code === f.code || !code.startsWith(f.code)) return false;
          return (outcome?.action === 'create' && created.has(code)) || reactivated.has(r.id);
        })?.id ?? f.row_id;
      sides.push({
        row_id: owner,
        account_id: f.account_id,
        before: flipBefore.get(f.account_id) ?? { accepts_entries: true },
        after: { accepts_entries: false },
      });
    }

    // 3. Existing accounts: name, is_active and, for a leaf that comes back, accepts_entries.
    const items = new ChartItems(
      await this.storedItems(tx, organization_id, run_id, [...plan.updates.map((u) => u.account_id), ...sides.map((s) => s.account_id)]),
    );
    const updated = new Map<number, number>();
    for (const u of plan.updates) {
      const fields = Object.keys(u.set) as ChartUndoField[];
      const before = (await this.readFields(tx, organization_id, [u.account_id], fields)).get(u.account_id) ?? {};
      await this.setFields(tx, organization_id, accounting_entity_id, u.account_id, u.set);
      items.add(u.row_id, { entity_id: u.account_id, action: 'updated', before, after: { ...u.set } });
      updated.set(u.row_id, u.account_id);
    }

    // 4. Items: the account of each row first, then the ones it dragged.
    const written = await this.readFields(tx, organization_id, [...created.values()], CHART_UNDO_FIELDS);
    const addCreated = (rowId: number, id: number) =>
      items.add(rowId, { entity_id: id, action: 'created', before: null, after: written.get(id) ?? null });
    for (const a of plan.creates) if (a.row_id !== null) addCreated(a.row_id, created.get(a.code) as number);
    // Each intermediate goes once, with the first created row that needs it.
    const attached = new Set<string>();
    for (const a of plan.creates) {
      if (a.row_id === null) continue;
      for (const code of plan.intermediates_by_row.get(a.row_id) ?? []) {
        const id = created.get(code);
        if (id === undefined || attached.has(code)) continue;
        attached.add(code);
        addCreated(a.row_id, id);
      }
    }
    for (const side of sides) {
      items.add(side.row_id, { entity_id: side.account_id, action: 'updated', before: side.before, after: side.after });
    }

    // An entry posted while this table loads (the engine does not take the
    // lock of the plan) may have reached a leaf that is now a group account:
    // load the table again, and it goes to its card.
    if (plan.flips.length > 0) {
      const [used] = await rows<{ code: string }>(
        tx,
        importScopedSql`SELECT a."code" FROM "chart_of_accounts" a
          WHERE a."id" = ANY(${plan.flips.map((f) => f.account_id)}::int[]) AND ${tenantSql({ organization_id }, 'a')}
            AND EXISTS (SELECT 1 FROM "accounting_entry_lines" l WHERE l."account_id" = a."id")
          LIMIT 1`,
      );
      if (used) throw new ChartCodeConflictError(used.code, undefined, `La cuenta ${used.code} recibió movimientos mientras se cargaba el plan; vuelve a intentar`);
    }

    // 5. One result per row.
    const results = tableRows
      .filter((r) => r.status !== 'excluded')
      .map((row): ImportApplyRowResult => {
        const outcome = plan.rows.get(row.id);
        const row_id = BigInt(row.id);
        const invalid = (message: string, field?: string): ImportApplyRowResult => ({
          row_id,
          status: 'error',
          error: { code: 'IMPORT_ROW_INVALID', field, message },
        });
        if (!outcome) return invalid('No se pudo evaluar la fila.');
        const pending = outcome.issues.find((i) => i.code === 'decision_required');
        if (outcome.action === 'error' || pending) {
          const first = pending ?? outcome.issues.find((i) => i.severity === 'error');
          return invalid(first?.message ?? 'Fila con error.', first?.field);
        }
        const id = outcome.action === 'create' ? created.get(String(outcome.data.code)) : outcome.action === 'update' ? updated.get(row.id) : undefined;
        if (id === undefined) return { row_id, status: 'skipped' };
        return {
          row_id,
          status: outcome.action === 'create' ? 'created' : 'updated',
          entity_id: id,
          // The group of the table only keeps its rows in one page: to undo,
          // each row stands on its own.
          group_key: row.row_ref,
          items: items.of(row.id),
        };
      });
    // An account changed for a row that reports nothing could not be undone.
    const reported = new Set(results.filter((r) => r.items).map((r) => Number(r.row_id)));
    if (items.rows().some((rowId) => !reported.has(rowId))) {
      throw new Error('chart_of_accounts: an account changed without a written row to record it');
    }
    return results;
  }

  /** Items earlier tables of this run left on these accounts. */
  private async storedItems(
    tx: Db,
    organization_id: number,
    run_id: number,
    ids: number[],
  ): Promise<Map<number, Pick<ChartRunItem, 'before' | 'after'>>> {
    if (ids.length === 0) return new Map();
    const found = await rows<{ entity_id: number; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
      tx,
      importScopedSql`SELECT i."entity_id", i."before", i."after" FROM "import_run_items" i
        WHERE i."run_id" = ${run_id} AND i."entity" = ${this.key} AND i."action" IN ('created', 'updated')
          AND i."entity_id" = ANY(${ids}::int[]) AND ${tenantSql({ organization_id }, 'i')}`,
    );
    return new Map(found.map((i) => [toId(i.entity_id), { before: i.before, after: i.after }]));
  }

  /** Code named by a `P2002`, when Prisma reports it; else the first create. */
  private conflictCode(error: Prisma.PrismaClientKnownRequestError, plan: ChartPlan): string | null {
    const meta = JSON.stringify(error.meta ?? {});
    const hit = plan.creates.find((a) => meta.includes(`"${a.code}"`));
    return hit?.code ?? plan.creates[0]?.code ?? null;
  }

  async snapshotBefore(
    ids: number[],
    fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>> {
    const allowed = fields.filter((f): f is ChartUndoField => (CHART_UNDO_FIELDS as readonly string[]).includes(f));
    const found = await this.readFields(ctx.tx, ctx.snapshot.organization_id, ids, allowed);
    return Object.fromEntries(found);
  }

  async captureAfter(
    ids: number[],
    fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>> {
    return this.snapshotBefore(ids, fields, ctx);
  }

  // ── Undo (§9.4, D2, S12) ───────────────────────────────────────────────────

  /**
   * Lines on a created account that keep it alive: any line except those of
   * an entry of this run whose effect was already compensated (and of its
   * compensating entry) — «un asiento vivo del mismo run que la use» blocks.
   * One this undo has not reached yet is not decided: it goes before its
   * accounts, which are probed again in their own transaction.
   */
  private async linesOn(
    tx: Db,
    probe: PosteriorActivityProbe,
    ids: number[],
  ): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    const found = await rows<{ account_id: number; entry_id: number }>(
      tx,
      importScopedSql`SELECT DISTINCT ON (l."account_id") l."account_id", l."entry_id"
        FROM "accounting_entry_lines" l
        JOIN "chart_of_accounts" a ON a."id" = l."account_id"
        WHERE l."account_id" = ANY(${ids}::int[]) AND ${tenantSql({ organization_id: probe.run.organization_id }, 'a')}
          AND NOT EXISTS (
            SELECT 1 FROM "import_run_effects" f
            WHERE f."run_id" = ${probe.run.run_id} AND f."store_id" = ${probe.run.store_id}
              AND f."kind" = 'accounting_entry' AND f."compensated_by_ref_id" IS NOT NULL
              AND (f."ref_id" = l."entry_id" OR f."compensated_by_ref_id" = l."entry_id"))
          AND NOT ${probe.ownEntryStillToFall(Prisma.sql`l."entry_id"`)}
        ORDER BY l."account_id", l."entry_id"`,
    );
    return new Map(found.map((r) => [toId(r.account_id), toId(r.entry_id)]));
  }

  /**
   * Accounts of `ids` someone saved in Mapeo de cuentas (configured or
   * effective). A key nobody configured shows its default code: that is no use
   * of the account, and its lines hold it once the engine posts there. Read
   * ONLY through `AccountMappingService.getMappings` (CONTRATO-CONTABLE).
   * Throws when the reader fails: the caller holds every item (fail closed).
   */
  private async mappedAccounts(
    tx: Db,
    run: { organization_id: number; store_id: number },
    ids: number[],
  ): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const accounts = await tx.chart_of_accounts.findMany({
      where: { id: { in: ids }, organization_id: run.organization_id },
      select: { id: true, code: true },
    });
    const entries = await this.mappings.getMappings(run.organization_id, undefined, run.store_id);
    const codes = new Set<string>();
    const mappedIds = new Set<number>();
    for (const m of entries) {
      if (m.source === 'default') continue;
      for (const c of [m.account_code, m.effective_account_code]) if (c) codes.add(c);
      for (const id of [m.account_id, m.effective_account_id]) if (typeof id === 'number') mappedIds.add(id);
    }
    return new Set(accounts.filter((a) => codes.has(a.code) || mappedIds.has(a.id)).map((a) => a.id));
  }

  /**
   * Active children of `ids` that this undo does not deactivate: an account
   * with one cannot go back to inactive nor to postable.
   */
  private async foreignActiveChildren(
    tx: Db,
    organization_id: number,
    ids: number[],
    leaving: Set<number>,
  ): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    const children = await tx.chart_of_accounts.findMany({
      where: { parent_id: { in: ids }, organization_id, is_active: true },
      select: { id: true, parent_id: true },
      orderBy: { id: 'asc' },
    });
    const out = new Map<number, number>();
    for (const c of children) {
      if (c.parent_id !== null && !leaving.has(c.id) && !out.has(c.parent_id)) out.set(c.parent_id, c.id);
    }
    return out;
  }

  /** Probe of later activity: never writes, never throws (§9.3). */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    try {
      const probe = await PosteriorActivityProbe.open(items, ctx);
      if (!probe) return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      const probed = probe.probed(items).filter((item) => item.entity === this.key);
      // `updated` items that deactivate (a reactivation) or make postable
      // again (a parent that became a group account) need the same guards
      // as a `created` one: lines, mappings and uses, and children left alive.
      const leavingItems = probed.filter((i) => deactivates(i) && i.entity_id !== null);
      const leaving = new Set(leavingItems.map((i) => i.entity_id as number));
      const guarded = probed.filter((i) => (deactivates(i) || restoresPostable(i)) && i.entity_id !== null);
      const org = probe.run.organization_id;

      const lines = await this.linesOn(ctx.tx, probe, leavingItems.map((i) => i.entity_id as number));
      const lineBlocks: LaterActivity[] = leavingItems
        .filter((i) => lines.has(i.entity_id as number))
        .map((i) => ({
          item_id: i.id,
          reason: 'used_downstream' as const,
          ref: { ref_table: 'accounting_entries', ref_id: lines.get(i.entity_id as number) as number },
        }));
      const mapped = await this.mappedAccounts(ctx.tx, probe.run, [...leaving]);
      const mappingBlocks: LaterActivity[] = leavingItems
        .filter((i) => mapped.has(i.entity_id as number))
        .map((i) => ({
          item_id: i.id,
          reason: 'used_downstream' as const,
          ref: { ref_table: 'chart_of_accounts', ref_id: i.entity_id as number },
        }));
      const children = await this.foreignActiveChildren(ctx.tx, org, guarded.map((i) => i.entity_id as number), leaving);
      const childBlocks: LaterActivity[] = guarded
        .filter((i) => children.has(i.entity_id as number))
        .map((i) => ({
          item_id: i.id,
          reason: 'used_downstream' as const,
          ref: { ref_table: 'chart_of_accounts', ref_id: children.get(i.entity_id as number) as number },
        }));
      const foreign: LaterActivity[] = probe
        .probed(items)
        .filter((item) => item.entity !== this.key)
        .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      return mergeLaterActivity(
        probe.outOfRun(items),
        foreign,
        probe.windowExpired(items),
        await probe.notFound(probed, PLAN_TABLE),
        lineBlocks,
        mappingBlocks,
        childBlocks,
        // The probe only looks at `created` items: a reactivation asks the same.
        await probe.createdDependents(leavingItems.map((i) => ({ ...i, action: 'created' as const })), CREATED_DEPENDENTS),
        await probe.changedAfterImport(probed, PLAN_TABLE),
      );
    } catch (error) {
      // Never throws (contract): every item stays held, `revert` re-checks.
      this.logger.warn(`chart import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  private blocked(item: ImportRunItem, reason: RevertBlockReason, ref?: LaterActivity['ref']): RevertOutcome {
    return {
      item_id: item.id,
      status: 'blocked',
      reason,
      message_key:
        reason === 'used_downstream' ? CHART_REVERT_MESSAGE_KEYS.used_downstream : `imports.revert.blocked.${reason}`,
      ...(ref ? { ref } : {}),
    };
  }

  /**
   * Undoes the items inside `ctx.tx` (D2, §9.4): `created` → `is_active =
   * false`; `updated` → restores `before` (name, is_active, accepts_entries)
   * while the record still hashes to `after_hash`. Blocks are decided first,
   * in the same transaction, without writing. Items that leave an account
   * inactive (`created`, a reactivation) go first, children before parents: a
   * child that stays alive keeps its parent active and keeps the leaf
   * it turned into a group account. A rename alone is never held by a child.
   * Accounts the file deactivated come back last, parents before children, and
   * only under an active parent.
   */
  async revert(
    items: ImportRunItem[],
    _effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]> {
    const outcomes = new Map<number, RevertOutcome>();
    const pending: ImportRunItem[] = [];
    for (const item of items) {
      if (item.revert_status === 'reverted') {
        outcomes.set(item.id, { item_id: item.id, status: 'reverted', reason: 'already_reverted' });
      } else if (item.revert_status === 'not_applicable') {
        outcomes.set(item.id, { item_id: item.id, status: 'not_applicable' });
      } else pending.push(item);
    }
    const first = pending[0];
    const organization_id = first
      ? toId(
          (
            await rows<{ organization_id: number }>(
              ctx.tx,
              importScopedSql`SELECT r."organization_id" FROM "import_runs" r
                WHERE r."id" = ${first.run_id} AND ${tenantSql({ store_id: first.store_id }, 'r')}`,
            )
          )[0]?.organization_id ?? 0,
        )
      : 0;
    const ids = [...new Set(pending.map((i) => i.entity_id).filter((id): id is number => id !== null))];
    const accounts =
      organization_id > 0 && ids.length > 0
        ? await ctx.tx.chart_of_accounts.findMany({
            where: { id: { in: ids }, organization_id },
            select: { id: true, code: true, accounting_entity_id: true },
          })
        : [];
    const codeOf = new Map(accounts.map((a) => [a.id, a.code]));
    const entityOf = new Map(accounts.map((a) => [a.id, a.accounting_entity_id]));
    // Same advisory lock as the load (`puc:<entity>`), taken before the guards
    // read the plan: a load and an undo of one plan never interleave (a child
    // created under a parent this undo is deactivating). Ascending order.
    const entities = [...new Set(accounts.map((a) => a.accounting_entity_id).filter((e): e is number => e !== null))].sort(
      (a, b) => a - b,
    );
    for (const entity of entities) await this.lockPlan(ctx.tx, organization_id, entity);
    const blocks = new Map<number, LaterActivity>();
    for (const b of await this.laterActivity(items, ctx)) if (!blocks.has(b.item_id)) blocks.set(b.item_id, b);
    const sorted = [...pending].sort((a, b) => {
      const rank = (i: ImportRunItem): number => (deactivates(i) ? 0 : activates(i) ? 2 : 1);
      const la = codeOf.get(a.entity_id ?? -1)?.length ?? 0;
      const lb = codeOf.get(b.entity_id ?? -1)?.length ?? 0;
      return rank(a) - rank(b) || (activates(a) ? la - lb : lb - la);
    });
    const aliveCodes: string[] = [];
    for (const item of sorted) {
      const code = item.entity_id !== null ? codeOf.get(item.entity_id) : undefined;
      const block = blocks.get(item.id);
      if (block) {
        outcomes.set(item.id, this.blocked(item, block.reason, block.ref));
        if (code && deactivates(item)) aliveCodes.push(code);
        continue;
      }
      if (!code || item.entity_id === null || item.entity !== this.key) {
        outcomes.set(item.id, this.blocked(item, 'not_found'));
        continue;
      }
      // A child of this account that stays alive keeps it active and a group
      // account (§9.5 drag); a rename alone is restored anyway. A rename
      // folded into the same item as a group-account flip (one item per
      // account, `ChartItems`) is held with it: the
      // item is undone whole or not at all, so its `after_hash` stays valid
      // for a later undo.
      const aliveChild =
        deactivates(item) || restoresPostable(item)
          ? aliveCodes.find((c) => c !== code && c.startsWith(code))
          : undefined;
      if (aliveChild) {
        outcomes.set(item.id, this.blocked(item, 'used_downstream', { ref_table: 'chart_of_accounts', ref_id: item.entity_id }));
        if (deactivates(item)) aliveCodes.push(code);
        continue;
      }
      const entityId = entityOf.get(item.entity_id) ?? null;
      if (item.action === 'created') {
        const res = await ctx.tx.chart_of_accounts.updateMany({
          where: { id: item.entity_id, organization_id, accounting_entity_id: entityId },
          data: { is_active: false, updated_at: ctx.now },
        });
        outcomes.set(item.id, res.count === 1 ? { item_id: item.id, status: 'reverted' } : this.blocked(item, 'not_found'));
        continue;
      }
      if (item.action !== 'updated' || !item.before) {
        outcomes.set(item.id, this.blocked(item, item.before ? 'not_found' : 'changed_after_import'));
        continue;
      }
      if (activates(item)) {
        // Parents came first: one that stays inactive (someone changed it
        // after the load) keeps its subaccount inactive too.
        const above = await ctx.tx.chart_of_accounts.findFirst({
          where: { id: item.entity_id, organization_id },
          select: { parent: { select: { id: true, is_active: true } } },
        });
        if (above?.parent && !above.parent.is_active) {
          outcomes.set(item.id, this.blocked(item, 'changed_after_import', { ref_table: 'chart_of_accounts', ref_id: above.parent.id }));
          continue;
        }
      }
      const restore: Partial<Record<ChartUndoField, string | boolean>> = {};
      for (const f of CHART_UNDO_FIELDS) {
        if (f in item.before) restore[f] = item.before[f] as string | boolean;
      }
      if (Object.keys(restore).length === 0) {
        outcomes.set(item.id, this.blocked(item, 'changed_after_import'));
        continue;
      }
      const res = await ctx.tx.chart_of_accounts.updateMany({
        where: { id: item.entity_id, organization_id, accounting_entity_id: entityId },
        data: { ...(restore as ChartFieldsWrite), updated_at: ctx.now },
      });
      outcomes.set(item.id, res.count === 1 ? { item_id: item.id, status: 'reverted' } : this.blocked(item, 'not_found'));
    }
    return items.map((item) => outcomes.get(item.id) as RevertOutcome);
  }
}

// ─── Registrar ──────────────────────────────────────────────────────────────

/**
 * Registers the PUC target (u3-09). There is no legacy handler to wrap: the
 * adapter calls `ChartOfAccountsService.importAccountsForEntity` directly.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports the modules that export
 * `ChartOfAccountsService`, `AccountMappingService`, `FiscalScopeService` and
 * `DefaultChartOfAccountsSeederService`, and runs `prisma-singleton:audit`).
 */
@Injectable()
export class ChartOfAccountsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly chartOfAccounts: ChartOfAccountsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly accountMappings: AccountMappingService,
    private readonly seeder: DefaultChartOfAccountsSeederService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new ChartOfAccountsImportTarget(
        this.prisma,
        this.chartOfAccounts,
        this.fiscalScope,
        this.accountMappings,
        this.seeder,
      ),
    );
  }
}
