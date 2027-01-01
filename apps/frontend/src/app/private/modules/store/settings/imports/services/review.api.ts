import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map, of, switchMap } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  FieldSpecType,
  ImportAiEstimate,
  ImportDecisionView,
  ImportExistingMatch,
  ImportRowAction,
  ImportExistingFieldChange,
  ImportRowChoice,
  ImportRowIssue,
  ImportRowStatus,
  ImportSetExistingChoiceResult,
  ImportRelationTarget,
  ImportRunStatus,
  ImportRunView,
  ImportTableView,
  ImportTargetKey,
  MovementKind,
} from '../../../../../../shared/constants/imports-contract';

/** What a repeated row matched: a code or document, only its name, or a customer of another store. */
export type ImportExistingGroup = 'existing' | 'possible' | 'other_store';

/** Repeated rows by what happens to them (§18.4.3); the ones with something else to correct are in none. */
export interface ImportExistingChoiceCounts {
  update: number;
  replace: number;
  /** «Crear aparte» still without a code of its own. */
  create_separate: number;
  keep: number;
}

/** Repeated rows of a table by what they matched, whatever was chosen for them. */
export interface ImportExistingCounts extends Record<ImportExistingGroup, number> {
  /** Absent when the table repeats nothing. */
  choices?: Record<ImportExistingGroup, ImportExistingChoiceCounts>;
}

export interface ImportReviewTableColumn {
  column: string;
  field: string | null;
  movement?: MovementKind;
  /** Name of the column in the file, only of one with its own `movement`. */
  header?: string;
}

/** An electronic document (XML): it is registered in «Documentos recibidos», not loaded (u3-18). */
export interface ImportReceivedDocument {
  status: 'pending' | 'registering' | 'registered' | 'failed';
  document_id?: number;
  /** Why it was not registered. */
  message?: string;
  action: 'register' | 'retry' | null;
}

/** A table as `GET store/imports/:public_id` serves it to «Revisar». */
export interface ImportReviewTable extends ImportTableView {
  columns?: ImportReviewTableColumn[];
  existing?: ImportExistingCounts;
  /** Only kept, in the archive of the import: «Se guarda para consulta» (§18.3). */
  destination?: 'archive';
  /** Modules «Cambiar destino» may offer for a table of the archive; none when it goes to no module. */
  move_to?: ImportTargetKey[];
  /** «No importar esta hoja»: the person left it out and it can come back. */
  left_out?: true;
  /** Opened by hand for a page and still with nothing written in it, blank rows included. */
  unwritten?: true;
  /** Rows the file brings in a table that is not loaded. */
  received_rows?: number;
  received_document?: ImportReceivedDocument;
  /** Employees only: accesses to Vendix the load creates, each with its email. */
  new_accesses?: number;
}

/** A module (or the stock of a column) this person cannot load. */
export interface ImportMissingPermission {
  table_id: string;
  target: ImportTargetKey;
  movement: MovementKind;
  column?: string;
  message: string;
}

/** What `GET store/imports/:public_id` adds for «Revisar» (§14.12). */
export interface ImportReviewView extends ImportRunView {
  tables: ImportReviewTable[];
  decisions?: ImportDecisionView[];
  missing_permissions?: ImportMissingPermission[];
}

export interface ImportReviewCell {
  column: string;
  value: string;
  /** Taken from another cell of the row (the barcode, the NIT). */
  derived?: true;
  before?: string;
  error?: { code: string; message: string };
  /** The AI read it with doubt. */
  confidence?: 'low';
  /** Why the cell is doubtful. */
  doubt?: { code: string; message: string };
}

export type ImportRowChange = ImportExistingFieldChange;

/** What a repeated row matched; without `by`, the record an update changes. */
export type ImportRowMatch = Partial<Omit<ImportExistingMatch, 'changes'>> & { id?: number; code?: string };

/** A notice of a row, with what it is about apart from its words. */
export interface ImportReviewIssue extends ImportRowIssue {
  /** Category or brand the load creates (`will_create_reference`). */
  reference?: string;
}

export interface ImportReviewRow {
  row_ref: string;
  row_number: number;
  row_version: number;
  action: ImportRowAction;
  status: ImportRowStatus;
  excluded: boolean;
  edited: boolean;
  cells: ImportReviewCell[];
  issues: ImportReviewIssue[];
  match?: ImportRowMatch;
  /** Only a repeated row: what the person chose and the answers it accepts. */
  existing_choice?: ImportRowChoice;
  existing_choices?: ImportRowChoice[];
  changes?: ImportRowChange[];
}

/** A reason of the rows that do not load, counted in the whole table. */
export interface ImportRowErrorGroup {
  code: string;
  field: string | null;
  message: string;
  count: number;
  /** Of an account nobody has yet: the cells of its first row. */
  cells?: ImportReviewCell[];
}

export interface ImportRowsPage {
  table_id: string;
  revision: number;
  page: number;
  page_size: number;
  total: number;
  rows: ImportReviewRow[];
  /** With `action: 'error'`. */
  error_groups?: ImportRowErrorGroup[];
  /** Reasons the server did not list: the list is cut. */
  error_groups_left?: number;
}

export interface ImportRowsQuery {
  page?: number;
  page_size?: number;
  status?: ImportRowStatus;
  action?: ImportRowAction;
  /** `none`: the rows that repeat nothing. */
  match?: 'existing' | 'possible' | 'other_store' | 'none';
  /** Rows with a cell read with doubt from a document. */
  doubtful?: true;
  /** Rows repeated inside the file, each one beside the ones it repeats. */
  repeated?: true;
}

export interface ImportReviewColumn {
  column: string;
  header: string;
  /** Up to 3 values of the column. */
  samples: string[];
  field: string | null;
  decided_by: string;
  movement?: MovementKind;
  relation?: { to_target: ImportRelationTarget; to_field: string };
  /** The header names this data and no row brings it: nobody assigned it, so nothing is cleared. */
  empty_of?: { field: string; label: string };
}

export interface ImportReviewField {
  key: string;
  label: string;
  required: boolean;
  /** Decides the control of «Poner el mismo valor». */
  type?: FieldSpecType;
  enum_values?: string[];
  description?: string;
}

/** `;`, `|`, a tab, two or more spaces, or a text («' talla '»). */
export type ImportLayoutSeparator = ';' | '|' | '\t' | '  ' | { text: string };

/** Adjustments of a table (§7.6). `suggested_by` travels back as it came. */
export type ImportLayoutOp = (
  | { op: 'split'; col: number; separator: ImportLayoutSeparator }
  | { op: 'parse'; col: number; date_order?: string; decimal?: string; unit?: string }
  | { op: 'header_row'; row_ref: string }
  | { op: 'merge'; cols: [number, number] }
  | { op: 'drop_rows'; row_refs: string[] }
) & { suggested_by?: string };

export interface ImportReviewColumns {
  table_id: string;
  revision: number;
  columns: ImportReviewColumn[];
  /** Fields the file has no column for and the row takes from another cell. */
  derived_columns: { column: string; header: string; field: string }[];
  /** Keys of the required fields nobody mapped. */
  required_missing: string[];
  fields: ImportReviewField[];
  /** Adjustments in force; a change sends the whole list again. */
  layout_ops?: ImportLayoutOp[];
  /** Its rows and columns can be rearranged (a PDF without a grid, pasted text). */
  structural?: boolean;
}

/** One page of a file, as the viewer shows it. */
export interface ImportPageContent {
  /** Signed address, valid for 5 minutes. */
  image_url?: string;
  text?: string;
  text_truncated?: boolean;
}

export interface ImportRereadPage {
  source_id: number;
  n: number;
}

/** Which pages are read again: these ones, the failed ones or the ones AI has not read. */
export type ImportRereadScope = { pages: ImportRereadPage[] } | { selector: 'failed_ai' | 'improvable' };

/** What reading again costs and replaces, before doing it. */
export interface ImportRereadPreview {
  pages: (ImportRereadPage & { mode: string })[];
  estimate: ImportAiEstimate;
  rows_replaced: number;
  /** Pages that did not fit in this request. */
  pages_left: number;
  edits_lost: number;
  provider_note: string | null;
}

/** «18 coinciden · 6 nuevas» of a relation still not saved. */
export interface ImportRelationCounts {
  matched_count: number;
  new_count: number;
}

export type ImportHeaderChange = { value: string } | { header_key: string } | null;

export interface ImportRowsBulkEdit {
  /**
   * `message`: only the rows with that very reason (one missing account of
   * several). `field`: the data of a reason without a column in the file;
   * `null` when it is about the whole row.
   */
  filter: { error_code: string; column?: string; field?: string | null; message?: string };
  set?: { column: string; value: string };
  exclude?: true;
}

/** Lists of the store a value is chosen from. */
export type ImportListKind = 'categories' | 'taxes' | 'locations';

const LIST_PATHS: Readonly<Record<ImportListKind, string>> = {
  categories: 'categories',
  taxes: 'taxes',
  locations: 'inventory/locations',
};
const LIST_LIMIT = 200;
/** Up to 2.000 names; beyond, what is missing is written by hand. */
const LIST_PAGES = 10;

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
}

interface Revised {
  revision: number;
}

/** Endpoints of «Revisar» (ODD §7.6, §14.12). Every edit sends the revision on screen and answers the new one. */
@Injectable({ providedIn: 'root' })
export class ImportReviewApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports`;

  /** Names of a list of the store, to choose one. */
  list(kind: ImportListKind): Observable<string[]> {
    return this.listFrom(kind, 1, []);
  }

  /** One page after another while they come full. */
  private listFrom(kind: ImportListKind, page: number, before: readonly string[]): Observable<string[]> {
    const params = new HttpParams({ fromObject: { limit: LIST_LIMIT, page } });
    return this.data(
      this.http.get<ApiEnvelope<{ name: string }[]>>(`${environment.apiUrl}/store/${LIST_PATHS[kind]}`, { params }),
    ).pipe(
      switchMap((items) => {
        const names = (Array.isArray(items) ? items : []).map((item) => item.name);
        const all = [...new Set([...before, ...names])];
        const more = names.length >= LIST_LIMIT && all.length > before.length && page < LIST_PAGES;
        return more ? this.listFrom(kind, page + 1, all) : of(all);
      }),
    );
  }

  rows(publicId: string, tableId: string, query: ImportRowsQuery): Observable<ImportRowsPage> {
    const params = new HttpParams({
      fromObject: Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)),
    });
    return this.data(this.http.get<ApiEnvelope<ImportRowsPage>>(`${this.table(publicId, tableId)}/rows`, { params }));
  }

  columns(publicId: string, tableId: string): Observable<ImportReviewColumns> {
    return this.data(this.http.get<ApiEnvelope<ImportReviewColumns>>(`${this.table(publicId, tableId)}/columns`));
  }

  /** `null` leaves the table out («No importar esta hoja»). */
  setTarget(publicId: string, tableId: string, revision: number, target: ImportTargetKey | null): Observable<Revised> {
    return this.patch(`${this.table(publicId, tableId)}/target`, { revision, target_key: target });
  }

  setMovement(publicId: string, tableId: string, revision: number, movement: MovementKind): Observable<Revised> {
    return this.patch(`${this.table(publicId, tableId)}/movement`, { revision, movement });
  }

  /** `null`: «No importar esta columna». */
  setColumn(publicId: string, tableId: string, revision: number, column: string, field: string | null): Observable<Revised> {
    return this.patch(`${this.table(publicId, tableId)}/columns/${encodeURIComponent(column)}`, { revision, field });
  }

  editRow(
    publicId: string,
    tableId: string,
    revision: number,
    row: Pick<ImportReviewRow, 'row_ref' | 'row_version'>,
    cells: Record<string, string | null>,
  ): Observable<Revised & { row?: ImportReviewRow }> {
    return this.patch(this.row(publicId, tableId, row.row_ref), { revision, row_version: row.row_version, cells });
  }

  setExcluded(publicId: string, tableId: string, revision: number, rowRef: string, excluded: boolean): Observable<Revised> {
    return this.post(`${this.row(publicId, tableId, rowRef)}/${excluded ? 'exclude' : 'include'}`, { revision });
  }

  /** The same value, or the exclusion, for every row with an error. */
  editRows(publicId: string, tableId: string, revision: number, edit: ImportRowsBulkEdit): Observable<Revised & { updated: number }> {
    return this.patch(`${this.table(publicId, tableId)}/rows/bulk`, { revision, ...edit });
  }

  /** What to do with a repeated row; in Productos it goes with its whole product. */
  setExistingChoice(
    publicId: string,
    tableId: string,
    revision: number,
    rowRef: string,
    choice: ImportRowChoice,
  ): Observable<ImportSetExistingChoiceResult & { row?: ImportReviewRow | null }> {
    return this.patch(`${this.row(publicId, tableId, rowRef)}/existing-choice`, { revision, choice });
  }

  /** The same for every row of one group; the other groups stay as they were. */
  setExistingChoices(
    publicId: string,
    tableId: string,
    revision: number,
    choice: ImportRowChoice,
    match: ImportExistingGroup,
  ): Observable<ImportSetExistingChoiceResult> {
    return this.patch(`${this.table(publicId, tableId)}/rows/existing-choice`, { revision, choice, match });
  }

  decide(
    publicId: string,
    decisionId: string,
    revision: number,
    value: string,
    typedConfirmation?: string,
  ): Observable<Revised> {
    return this.patch(`${this.run(publicId)}/decisions/${encodeURIComponent(decisionId)}`, {
      revision,
      value,
      ...(typedConfirmation ? { typed_confirmation: typedConfirmation } : {}),
    });
  }

  // ─── Table by hand and document (§7.6) ────────────────────────────────────

  /** An empty table of a module; with a page, it stands for that page. */
  createTable(
    publicId: string,
    revision: number,
    table: { target_key: ImportTargetKey; movement?: MovementKind; source_id?: number; page?: number },
  ): Observable<Revised & { table_id: string }> {
    return this.post(`${this.run(publicId)}/tables`, { revision, ...table });
  }

  addRows(publicId: string, tableId: string, revision: number, count: number): Observable<Revised & { row_refs: string[] }> {
    return this.post(`${this.table(publicId, tableId)}/rows`, { revision, count });
  }

  /** Only of a table written by hand. */
  removeRow(publicId: string, tableId: string, revision: number, rowRef: string): Observable<Revised> {
    const params = new HttpParams({ fromObject: { revision } });
    return this.data(this.http.delete<ApiEnvelope<Revised>>(this.row(publicId, tableId, rowRef), { params }));
  }

  setHeader(
    publicId: string,
    tableId: string,
    revision: number,
    fields: Record<string, ImportHeaderChange>,
  ): Observable<Revised> {
    return this.patch(`${this.table(publicId, tableId)}/header`, { revision, fields });
  }

  /** `ops` replaces every adjustment the table had. */
  setLayout(
    publicId: string,
    tableId: string,
    revision: number,
    ops: readonly ImportLayoutOp[],
  ): Observable<Revised & { edits_lost: number }> {
    return this.patch(`${this.table(publicId, tableId)}/layout`, { revision, ops });
  }

  /** `to_target: null`: «No relacionar». */
  setRelation(
    publicId: string,
    tableId: string,
    revision: number,
    relation: { column: string; to_target: ImportRelationTarget | null; to_field?: string },
  ): Observable<Revised> {
    return this.patch(`${this.table(publicId, tableId)}/relation`, { revision, ...relation });
  }

  /** How many values match, before saving the relation; nothing is written. */
  relationPreview(
    publicId: string,
    tableId: string,
    relation: { column: string; to_target: ImportRelationTarget; to_field: string },
  ): Observable<ImportRelationCounts> {
    const params = new HttpParams({ fromObject: relation });
    return this.data(
      this.http.get<ApiEnvelope<ImportRelationCounts>>(`${this.table(publicId, tableId)}/relation-preview`, { params }),
    );
  }

  // ─── Pages (u4-06) ────────────────────────────────────────────────────────

  page(publicId: string, sourceId: number, page: number): Observable<ImportPageContent> {
    return this.data(
      this.http.get<ApiEnvelope<ImportPageContent>>(`${this.run(publicId)}/sources/${sourceId}/pages/${page}`),
    );
  }

  excludePages(publicId: string, sourceId: number, revision: number, pages: readonly number[]): Observable<Revised & { rows_removed: number }> {
    return this.post(`${this.run(publicId)}/sources/${sourceId}/pages/exclude`, { revision, pages });
  }

  /** What it would cost; nothing is read nor charged. */
  previewReread(publicId: string, revision: number, scope: ImportRereadScope): Observable<ImportRereadPreview> {
    return this.post(`${this.run(publicId)}/pages/reread`, { revision, ...scope });
  }

  /** Reads them again: this one spends the balance. */
  confirmReread(
    publicId: string,
    revision: number,
    scope: ImportRereadScope,
  ): Observable<ImportRereadPreview & Revised & { status: ImportRunStatus }> {
    return this.post(`${this.run(publicId)}/pages/reread`, { revision, ...scope, confirm_replace: true });
  }

  /** «Registrar en Documentos recibidos» and «Reintentar». */
  registerDocument(publicId: string, tableId: string): Observable<ImportReviewView> {
    return this.post(`${this.table(publicId, tableId)}/received-document`, {});
  }

  /** «Guardar 2 días más». */
  extend(publicId: string): Observable<unknown> {
    return this.http.post(`${this.run(publicId)}/extend`, {});
  }

  private run(publicId: string): string {
    return `${this.base}/${encodeURIComponent(publicId)}`;
  }

  private table(publicId: string, tableId: string): string {
    return `${this.run(publicId)}/tables/${encodeURIComponent(tableId)}`;
  }

  private row(publicId: string, tableId: string, rowRef: string): string {
    return `${this.table(publicId, tableId)}/rows/${encodeURIComponent(rowRef)}`;
  }

  private patch<T>(url: string, body: object): Observable<T> {
    return this.data(this.http.patch<ApiEnvelope<T>>(url, body));
  }

  private post<T>(url: string, body: object): Observable<T> {
    return this.data(this.http.post<ApiEnvelope<T>>(url, body));
  }

  private data<T>(response: Observable<ApiEnvelope<T>>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
