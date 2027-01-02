import type { ImportExistingChoice } from '../contracts/import-decisions';
import { IMPORT_ENABLED_SCOPE, IMPORT_EXISTING_CHOICES } from '../contracts/import-decisions';
import { importRunRequestId, type ImportExistingFieldChange, type ImportRowAction, type ImportRowIssue, type MovementKind } from '../contracts/imports-contract';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import {
  IMPORT_EXISTING_CODES,
  IMPORT_MATCHED_OTHER_STORE,
  type ImportExistingChange,
  type ImportExistingVerdict,
  type ImportMatchIssue,
  type ImportMatchRow,
  type ImportMatchedBy,
  type ImportTogetherScope,
} from './import-existing.types';
import type { ImportApplyRowResult } from '../apply/import-apply.types';

/**
 * What the person does with a repeated row (odd/tasks/importador-universal.md
 * §18.4.3, R21-3 = C; u6-17).
 *
 * Como dueño que vuelve a subir su lista, quiero elegir en cada repetido, o en
 * todos a la vez, si lo actualizo, lo reemplazo, creo otro aparte o lo dejo
 * como está, viendo el antes y el después, para poner al día mi tienda sin
 * perder nada.
 *
 * The rule of the repeated rows says WHAT a row repeats (`skip` with
 * `matched_by`); the choice stored in the row says what happens then. `keep`
 * is the default and leaves everything as in §18.4.1.
 */

export type ImportChangingChoice = Extract<ImportExistingChoice, 'update' | 'replace'>;

export const isImportExistingChoice = (value: unknown): value is ImportExistingChoice =>
  (IMPORT_EXISTING_CHOICES as readonly unknown[]).includes(value);

export const isChangingChoice = (value: unknown): value is ImportChangingChoice => value === 'update' || value === 'replace';

/** Movement a chosen row counts as: it asks for «Crear» and «Actualizar» of its module. */
export const IMPORT_CHOSEN_MOVEMENT: MovementKind = 'upsert';

/** The quantity of a product the store already has: a count (§18.4.3). */
export const IMPORT_CHOSEN_STOCK_MOVEMENT: MovementKind = 'stock_count';

/** Modules whose repeated rows can be chosen. */
export const IMPORT_CHOICE_TARGETS: readonly string[] = ['products', 'customers', 'suppliers'];

/**
 * Movement of a table nobody decided. Where the repeated rows are chosen it is
 * «Crear»: they stay as they are until the person chooses (§18.4.3). «Crear y
 * actualizar» changes them all without asking, so the person picks it.
 */
export const importDefaultMovement = (target: string, movements: readonly MovementKind[]): MovementKind | undefined => {
  if (movements.includes('create') && (IMPORT_CHOICE_TARGETS.includes(target) || !movements.includes('upsert'))) return 'create';
  return movements.includes('upsert') ? 'upsert' : movements[0];
};

export const IMPORT_CHOICE_CODES = {
  /** «Crear aparte» with a key somebody else has: the row asks for another one. */
  keyInUse: 'separate_key_in_use',
  /** «Crear aparte» without a key of its own. */
  keyRequired: 'separate_key_required',
  /** The record is no longer the one the preview showed. */
  changed: 'changed_since_preview',
  /** The file says what the record already has. */
  nothing: 'nothing_to_change',
  /** Another row of the import already changed this record. */
  repeated: 'record_already_updated',
} as const;

/** `import_staging_rows` of a repeated row whose record the load changes. */
export const isChosenRow = (row: Pick<ImportMatchRow, 'action' | 'matched_by'>): boolean =>
  row.action === 'update' && !!row.matched_by;

/** What the row turns into once its choice is applied. */
export interface ChosenRow {
  action: ImportRowAction;
  matched_by: ImportMatchedBy;
  existing_id: number | null;
  issue: ImportMatchIssue;
}

type SkipVerdict = Extract<ImportExistingVerdict, { kind: 'skip' }>;

const KEY_NAMES: Readonly<Record<string, string>> = {
  sku: 'SKU',
  parent_sku: 'SKU del producto',
  barcode: 'código de barras',
  document: 'documento',
  document_number: 'documento',
  email: 'correo',
  code: 'código',
  nit: 'NIT',
};

/** The reason without what happens next: «Ya existe: mismo SKU CAFE-1». */
const reasonOf = (message: string): string => message.split('. No se carga')[0].split('. Podrás')[0].split('. Elige')[0];

const LOADED: Readonly<Record<ImportChangingChoice, string>> = {
  update: 'Se actualiza solo lo que trae el archivo; una celda vacía no borra nada.',
  replace: 'Se reemplaza: las columnas del archivo quedan como en el archivo y una celda vacía limpia el dato.',
};

function chosen(verdict: SkipVerdict, action: ImportRowAction, issue: Partial<ImportMatchIssue>): ChosenRow {
  return {
    action,
    matched_by: verdict.matched_by,
    existing_id: verdict.existing_id,
    issue: { ...verdict.issue, ...issue },
  };
}

/**
 * State of a repeated row with its choice. Pure: the preview and the load ask
 * the same question and get the same answer.
 *
 * - A row that repeats another row of the file, or a record a person archived,
 *   has nothing to update.
 * - Of a customer of another store only the link can be added: `replace` is
 *   not an answer there.
 */
export function applyExistingChoice(verdict: SkipVerdict, choice: ImportExistingChoice): ChosenRow {
  const kept = chosen(verdict, 'skip', {});
  if (choice === 'keep') return kept;
  const otherStore = verdict.matched_by === IMPORT_MATCHED_OTHER_STORE;
  const { match, field } = verdict.issue;

  if (choice === 'create_separate') {
    if (verdict.matched_by === 'name') {
      return chosen(verdict, 'error', {
        ...(verdict.separate ? { field: verdict.separate.field } : {}),
        code: IMPORT_CHOICE_CODES.keyRequired,
        message: `Para crearlo aparte escribe ${verdict.separate?.ask ?? 'un código o documento propio'} que no esté en uso.`,
        severity: 'error',
      });
    }
    const name = KEY_NAMES[field ?? ''] ?? KEY_NAMES[match?.by ?? ''] ?? 'código';
    const value = match?.value ? ` ${match.value}` : '';
    if (verdict.through) {
      return chosen(verdict, 'error', {
        code: IMPORT_CHOICE_CODES.keyInUse,
        message: `El ${name}${value}, de otra fila de este mismo producto, ya está en uso. Cámbialo allí para crear el producto aparte.`,
        severity: 'error',
      });
    }
    return chosen(verdict, 'error', {
      code: IMPORT_CHOICE_CODES.keyInUse,
      message: otherStore
        ? `Ese ${name} ya está en uso en tu organización. Escribe otro para crearlo aparte.`
        : `El ${name}${value} ya está en uso. Escribe otro para crearlo aparte.`,
      severity: 'error',
    });
  }

  if (otherStore) {
    if (choice === 'replace') return kept;
    return chosen(verdict, 'update', {
      message: verdict.archived
        ? 'Ya existe y está archivado en otra tienda de tu organización. Se reactiva y se agrega a esta tienda sin cambiar ni mostrar sus datos; también volverá a verse activo en la otra.'
        : 'Ya existe en otra tienda de tu organización. Se agrega a esta tienda sin cambiar ni mostrar sus datos.',
    });
  }
  // The module of Suppliers does not let this store edit it either.
  if (match?.shared) return kept;
  // The same person twice in one file: there is no record to change.
  if (verdict.existing_id === null) return kept;
  if (verdict.archived === 'person') {
    return chosen(verdict, 'skip', {
      message: `${reasonOf(verdict.issue.message)}. Está archivado: actívalo primero en su módulo para poder cambiarlo.`,
    });
  }
  const back = verdict.archived === 'import' ? ' Se reactiva.' : '';
  return chosen(verdict, 'update', { message: `${reasonOf(verdict.issue.message)}.${back} ${LOADED[choice]}` });
}

/**
 * Record a choice that changes it was taken for. Of another store the row
 * never says which record it is: its key stands for it.
 */
export function choiceRecordOf(verdict: Pick<SkipVerdict, 'matched_by' | 'existing_id' | 'issue'>, data: Record<string, unknown>): string {
  if (verdict.existing_id !== null) return String(verdict.existing_id);
  const field = verdict.issue.field ?? '';
  return `${verdict.matched_by}:${field}:${String(data[field] ?? '').trim().toLowerCase()}`;
}

/** The issues of a row say that its record is of the whole organization. */
export const isSharedRow = (issues: unknown): boolean =>
  Array.isArray(issues) && (issues as Partial<ImportMatchIssue>[]).some((issue) => issue?.match?.shared === true);

/**
 * Answers a repeated row accepts, `keep` first. `scope`: the ones this phase
 * lets choose (`IMPORT_ENABLED_SCOPE.existing_choices`).
 */
export function choicesFor(
  row: { matched_by?: string | null; existing_id?: number | null; errors?: unknown },
  scope: readonly ImportExistingChoice[] = IMPORT_ENABLED_SCOPE.existing_choices,
): ImportExistingChoice[] {
  if (!row.matched_by) return [];
  const otherStore = row.matched_by === IMPORT_MATCHED_OTHER_STORE;
  const refused: ImportExistingChoice[] = otherStore ? ['replace'] : (row.existing_id ?? null) === null || isSharedRow(row.errors) ? ['update', 'replace'] : [];
  return IMPORT_EXISTING_CHOICES.filter((choice) => scope.includes(choice) && !refused.includes(choice));
}

// ─── What a chosen row writes ───────────────────────────────────────────────

/** What the preview showed of a chosen row; the load compares it before writing. */
export interface ImportShownChanges {
  changes: ImportExistingChange[];
  /** Quantity of the file for a product the store has: it sets the stock of that SKU. */
  count?: { sku: string; quantity: number };
  /** That count at its warehouse; missing while nothing moves or nobody said which one. */
  stock?: ImportShownStock;
  /** Why the quantity of the row moves no stock. */
  stock_note?: { code: string; message: string };
  /** What the row creates, or brings back, and takes stock as a new product. */
  creates?: ImportShownOwner[];
}

export interface ImportShownStock {
  sku: string;
  product_id: number;
  variant_id: number | null;
  location_id: number;
  location: string;
  before: number;
  after: number;
}

/** A variant the row adds, or a product or variant an undo archived and the row brings back. */
export interface ImportShownOwner {
  sku: string;
  /** Only variants: SKU its product has in the store, whose batches they all share. */
  product_sku?: string;
  name: string;
  tracks: boolean;
  /** Its own cost and the one of its product (0 = none). */
  cost: number;
  product_cost: number;
  /** A product whose stock goes by variant. */
  variant_skus?: string[];
  /** Quantity of the row, when it has one single owner. */
  quantity?: number;
}

/** What the file changes in the record of a chosen row, with the problems found. */
export interface ImportExistingPlan extends Omit<ImportShownChanges, 'stock'> {
  issues: ImportRowIssue[];
}

/** A chosen row as the target reads it. `mapped`: fields the file has a column for. */
export interface ImportChosenRow extends ImportMatchRow {
  choice: ImportChangingChoice;
}

export interface ImportChosenScope {
  /** Fields with a column in the file: only those are ever touched. */
  mapped: ReadonlySet<string>;
}

/** Fields the file has a column for (`import_tables.column_map`). */
export const mappedFields = (columnMap: unknown): ReadonlySet<string> =>
  new Set((Array.isArray(columnMap) ? (columnMap as { field?: unknown }[]) : []).flatMap((entry) => (typeof entry?.field === 'string' && entry.field ? [entry.field] : [])));

const changeKey = (change: ImportExistingChange): string => JSON.stringify([change.field, change.before, change.after]);

/** Same fields, with the same before and after, in any order. */
export function sameChanges(a: readonly ImportExistingChange[], b: readonly ImportExistingChange[]): boolean {
  if (a.length !== b.length) return false;
  const other = new Set(b.map(changeKey));
  return a.every((change) => other.has(changeKey(change)));
}

/** `raw.shown` of a staging row, or `null` when nothing was stored. */
export function shownChanges(raw: unknown): ImportShownChanges | null {
  const shown = raw && typeof raw === 'object' ? (raw as { shown?: ImportShownChanges }).shown : undefined;
  return shown && Array.isArray(shown.changes) ? shown : null;
}

/** The count of a chosen row as the stock target reads it: the same for its approval and for its write. */
export const shownCountRow = (row: ImportMatchRow, { sku, after }: Pick<ImportShownStock, 'sku' | 'after'>): ImportMatchRow => ({
  ...row,
  data: { sku, quantity: after },
  action: 'create',
  status: 'valid',
  issues: [],
  raw: null,
});

/** Those changes as the person reads them: the quantity is of high impact (D13). */
export const shownFieldChanges = ({ changes, stock }: ImportShownChanges): ImportExistingFieldChange[] => [
  ...changes,
  ...(stock
    ? [{ field: 'stock_quantity', before: String(stock.before), after: String(stock.after), high_impact: true as const, location: stock.location }]
    : []),
];

/** Hooks of a target whose repeated rows can be changed. */
export interface ImportChoiceHooks {
  /** Preview: what each row would change now. Nothing is written. */
  planExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<Map<number, ImportExistingPlan>>;
  /**
   * Load: locks each record, works out the same changes again and writes only
   * those, in `ctx.tx`. A record that no longer says what the preview showed
   * (`raw.shown`) is left as it is and its row says why.
   */
  applyExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ImportApplyRowResult[]>;
  /** Rows that take the choice together: a product with its variants. */
  choiceGroup?(rows: ImportMatchRow[], scope: ImportTogetherScope): Promise<number[]>;
}

export const hasChoiceHooks = <T>(handler: T): handler is T & ImportChoiceHooks =>
  !!handler && typeof (handler as Partial<ImportChoiceHooks>).planExisting === 'function';

/**
 * Value the record ends with. `undefined`: the row does not touch the field —
 * the file has no column for it, or its cell is empty and the choice is
 * `update` (or the field is `required`, which nobody clears).
 */
export function chosenValue(
  row: Pick<ImportChosenRow, 'choice' | 'data'>,
  field: string,
  scope: ImportChosenScope,
  options: { required?: boolean } = {},
): unknown {
  const value = row.data[field];
  const empty = value === undefined || value === null || String(value).trim() === '';
  if (!empty) return value;
  return row.choice === 'replace' && scope.mapped.has(field) && !options.required ? null : undefined;
}

/**
 * Read-only context of the preview for the hooks written for the load: the
 * store-scoped client as `tx` and the tenant of the run explicit.
 */
export function importReadCtx(
  prisma: unknown,
  run: { id: number; public_id: string; store_id: number; organization_id: number },
  viewer: { user_id?: number; roles?: string[]; permissions?: string[] },
): ApplyCtx {
  return {
    tx: prisma as ApplyCtx['tx'],
    snapshot: {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: viewer.user_id as number,
      roles: viewer.roles ?? [],
      permissions: viewer.permissions ?? [],
      request_id: importRunRequestId(run.public_id),
    },
    run_public_id: run.public_id,
  };
}
