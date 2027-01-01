import type { ImportStagingRow, ImportExistingMatch, ImportExistingMatchBy, ImportRowIssue } from '../contracts/imports-contract';
import type { ApplyCtx, ImportValidateScope } from '../contracts/import-target-handler.types';

/**
 * Repeated rows (odd/tasks/importador-universal.md §18.4.1, R21-3 = C; u6-20).
 *
 * Como dueño de una tienda, quiero que el importador cree lo nuevo y me
 * muestre lo que ya tengo sin tocarlo, para subir mi lista completa sin miedo
 * a duplicar ni a cambiar precios.
 *
 * The preview decides with {@link ImportExistingHooks}; the runner asks again
 * right before it writes a page. A row that repeats a record is `skip` with
 * `matched_by` and never reaches the writer.
 */

/** `import_staging_rows.matched_by` of a customer of another store of the organization. */
export const IMPORT_MATCHED_OTHER_STORE = 'other_store';

export type ImportMatchedBy = ImportExistingMatchBy | typeof IMPORT_MATCHED_OTHER_STORE;

/** Issue codes of the rule. */
export const IMPORT_EXISTING_CODES = {
  /** «Ya existe». */
  existing: 'already_exists',
  /** «Posible repetido». */
  possible: 'possible_duplicate',
  /** Customer of another store of the organization. */
  otherStore: 'exists_other_store',
  /** Two keys of the row belong to different records. */
  conflict: 'match_conflict',
  /** Same name as a record, but its own key is new: it is created. */
  sameName: 'same_name_exists',
  /** Same name as a previous row of the file, with another phone: both are created. */
  sameNameInFile: 'same_name_in_file',
  /** The SKU or the supplier code was taken from another field of the row. */
  derived: 'derived_key',
} as const;

/** States the preview filters by (`GET …/rows?match=`); `none`: the rows that repeat nothing. */
export const IMPORT_MATCH_FILTERS = ['existing', 'possible', 'other_store', 'none'] as const;
export type ImportMatchFilter = (typeof IMPORT_MATCH_FILTERS)[number];

/** `matched_by` of the rows a filter asks for; without one, of every repeated row. */
export const importMatchedByFilter = (match?: ImportMatchFilter): string | null | { not: null; notIn?: string[] } =>
  match === 'possible'
    ? 'name'
    : match === 'other_store'
      ? IMPORT_MATCHED_OTHER_STORE
      : match === 'none'
        ? null
        : { not: null, ...(match === 'existing' ? { notIn: ['name', IMPORT_MATCHED_OTHER_STORE] } : {}) };

/** Row with its stored `matched_by`: a `skip` that is still part of its table. */
export type ImportMatchRow = ImportStagingRow & { matched_by?: string | null; existing_choice?: string | null };

/** `true` for a row left out of the table: a `skip` that is not a repeated record. */
export const isLeftOutRow = (row: ImportMatchRow): boolean => row.action === 'skip' && !row.matched_by;

/** What the rule stores of a match, inside its issue. */
export type ImportStoredMatch = Pick<ImportExistingMatch, 'by' | 'value' | 'other_store' | 'same_file_row'> & {
  /** Of the whole organization: the store only leaves it as it is or creates another one. */
  shared?: true;
};

/** Issue of a repeated row: the reason the person reads plus what matched. */
export type ImportMatchIssue = ImportRowIssue & { match?: ImportStoredMatch };

/** What the rule says of one row; no entry = new, nothing to say. */
export type ImportExistingVerdict =
  /** Not loaded: `matched_by` and the reason go to the row. */
  | {
      kind: 'skip';
      matched_by: ImportMatchedBy;
      existing_id: number | null;
      issue: ImportMatchIssue;
      /** The record is archived: by the undo of an import, or by a person. */
      archived?: 'import' | 'person';
      /** The key is of another row of its product. */
      through?: 'product_row' | 'variant_row';
      /** «Crear aparte» of a row without a key of its own: what to write, and where. */
      separate?: { field: string; ask: string };
    }
  /** Row error (two keys, two records). */
  | { kind: 'error'; issue: ImportRowIssue }
  /** The row is created, with a warning. */
  | { kind: 'warning'; issue: ImportRowIssue };

export type ImportExistingVerdicts = Map<number, ImportExistingVerdict>;

export interface ImportExistingChange {
  field: string;
  before: string | null;
  after: string | null;
}

export interface ImportExistingDetail {
  label: string;
  changes: ImportExistingChange[];
}

/** Identity of a row with no document nor email, to compare it with the other rows of its file. */
export interface ImportHomonym {
  names: string[];
  /** Comparable phone (`phoneKey`), or `null` without one. */
  phone: string | null;
  /** The row brings a key of its own. */
  strong: boolean;
}

/**
 * Hooks of a target whose repeated rows are detected (products, customers and
 * suppliers). Same place as `ImportApplyHandlerHooks`: they are not part of
 * the frozen contract.
 */
export interface ImportExistingHooks {
  /** Fields {@link deriveKeys} can fill; editable even without a column. */
  readonly derivedFields: readonly string[];
  /**
   * The one place of the target that takes a missing key from another field of
   * the row (R21-4 = A). It never invents a value. `issue` tells the person.
   */
  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown>; issue?: ImportRowIssue };
  /** Preview: compares `rows` (a page of the table) with the records of the store. */
  findExisting(rows: ImportMatchRow[], scope: ImportValidateScope): Promise<ImportExistingVerdicts>;
  /**
   * Load: the same comparison right before the page is written, over whole
   * groups, without the records this run created.
   */
  recheckExisting(rows: ImportMatchRow[], ctx: ApplyCtx): Promise<ImportExistingVerdicts>;
  /**
   * Other rows whose verdict depends on `rows` (their data as stored and as
   * given): of the table, or of `table_ids` when the target compares the
   * whole file (`homonymOf`).
   */
  rowsTogether(rows: ImportMatchRow[], scope: ImportTogetherScope): Promise<number[]>;
  /** Only customers: identity to look for homonyms inside the file. */
  homonymOf?(data: Record<string, unknown>): ImportHomonym;
  /** Current label of the matched record and what the file would change in it. */
  describeExisting(
    rows: { id: number; existing_id: number; matched_by: string; data: Record<string, unknown> }[],
    ctx: ApplyCtx,
  ): Promise<Map<number, ImportExistingDetail>>;
}

/** `table_ids`: the tables of the file whose rows are compared with each other. */
export type ImportTogetherScope = ImportValidateScope & { table_ids?: readonly string[] };

export function hasExistingHooks<T>(handler: T): handler is T & ImportExistingHooks {
  return (
    !!handler &&
    typeof handler === 'object' &&
    typeof (handler as Partial<ImportExistingHooks>).findExisting === 'function' &&
    typeof (handler as Partial<ImportExistingHooks>).recheckExisting === 'function'
  );
}

/**
 * The table only creates (`existing_choices = ['keep']`): its repeated rows
 * are left as they are. The other movements change records and are O2 (u6-17).
 */
export const importKeepsExisting = (movement: string | null | undefined): boolean =>
  !movement || movement === 'create';
