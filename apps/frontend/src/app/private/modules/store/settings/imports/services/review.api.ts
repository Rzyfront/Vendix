import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  ImportDecisionView,
  ImportExistingMatch,
  ImportRowAction,
  ImportExistingFieldChange,
  ImportRowChoice,
  ImportRowIssue,
  ImportRowStatus,
  ImportSetExistingChoiceResult,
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
}

/** A table as `GET store/imports/:public_id` serves it to «Revisar». */
export interface ImportReviewTable extends ImportTableView {
  columns?: ImportReviewTableColumn[];
  existing?: ImportExistingCounts;
  /** «No importar esta hoja»: the person left it out and it can come back. */
  left_out?: true;
  /** Rows the file brings in a table that is not loaded. */
  received_rows?: number;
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
}

export type ImportRowChange = ImportExistingFieldChange;

/** What a repeated row matched; without `by`, the record an update changes. */
export type ImportRowMatch = Partial<Omit<ImportExistingMatch, 'changes'>> & { id?: number; code?: string };

export interface ImportReviewRow {
  row_ref: string;
  row_number: number;
  row_version: number;
  action: ImportRowAction;
  status: ImportRowStatus;
  excluded: boolean;
  edited: boolean;
  cells: ImportReviewCell[];
  issues: ImportRowIssue[];
  match?: ImportRowMatch;
  /** Only a repeated row: what the person chose and the answers it accepts. */
  existing_choice?: ImportRowChoice;
  existing_choices?: ImportRowChoice[];
  changes?: ImportRowChange[];
}

export interface ImportRowsPage {
  table_id: string;
  revision: number;
  page: number;
  page_size: number;
  total: number;
  rows: ImportReviewRow[];
}

export interface ImportRowsQuery {
  page?: number;
  page_size?: number;
  status?: ImportRowStatus;
  action?: ImportRowAction;
  error_code?: string;
  /** `none`: the rows that repeat nothing. */
  match?: 'existing' | 'possible' | 'other_store' | 'none';
}

export interface ImportReviewColumn {
  column: string;
  header: string;
  /** Up to 3 values of the column. */
  samples: string[];
  field: string | null;
  decided_by: string;
  movement?: MovementKind;
}

export interface ImportReviewField {
  key: string;
  label: string;
  required: boolean;
}

export interface ImportReviewColumns {
  table_id: string;
  revision: number;
  columns: ImportReviewColumn[];
  /** Fields the file has no column for and the row takes from another cell. */
  derived_columns: { column: string; header: string; field: string }[];
  /** Keys of the required fields nobody mapped. */
  required_missing: string[];
  fields: ImportReviewField[];
}

export interface ImportRowsBulkEdit {
  filter: { error_code: string; column?: string };
  set?: { column: string; value: string };
  exclude?: true;
}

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
    return this.data(
      this.http.post<ApiEnvelope<Revised>>(
        `${this.row(publicId, tableId, rowRef)}/${excluded ? 'exclude' : 'include'}`,
        { revision },
      ),
    );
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

  private data<T>(response: Observable<ApiEnvelope<T>>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
