import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type { ImportRowOutcome } from '../../../../../../shared/constants/imports-contract';

/** `match` · «Cuadra»; `review` · «Revisar»; `no_data` · «Sin dato para comparar». */
export type ReconciliationStatus = 'match' | 'review' | 'no_data';

/** One total of the report. The texts are the ones of the PDF and the workbook: the server writes them once. */
export interface ReconciliationLine {
  key: string;
  label: string;
  money: boolean;
  origin: string | null;
  origin_text: string;
  origin_from: 'person' | 'file_total' | 'file_rows' | null;
  vendix: string;
  vendix_text: string;
  difference: string | null;
  difference_text: string | null;
  status: ReconciliationStatus;
  status_text: string;
  /** What is missing and why, in one line. */
  headline: string | null;
  reasons: { outcome: string; code: string | null; rows: number; amount_text: string; text: string }[];
  missing_rows: number;
  notes: string[];
}

export interface ReconciliationImport {
  public_id: string;
  number: number;
  file_names: string[];
  received: number;
  /** Its rows that failed can still be corrected: the preview is purged seven days later. */
  can_fix: boolean;
  outcomes: Partial<Record<ImportRowOutcome, number>>;
  tables: {
    label: string;
    file_name: string;
    locator: string;
    received: number | null;
    outcomes: Partial<Record<ImportRowOutcome, number>> | null;
  }[];
}

export interface ReconciliationReport {
  public_id: string;
  number: number;
  /** Only who made the import writes totals and says which imports go together. */
  can_edit: boolean;
  status: ReconciliationStatus;
  subtitle: string;
  lines: ReconciliationLine[];
  imports: ReconciliationImport[];
  /** What stayed only to be consulted, and why. */
  consult: { import_number: number; label: string; file_name: string; rows: number; reason: string }[];
  /** Modules with figures the file brought and the importer did not load: the business is not whole here. */
  not_loaded: string[];
  notices: string[];
}

/** A row that did not get to Vendix, with where it is in the file. */
export interface ReconciliationRow {
  import_public_id: string;
  import_number: number;
  file_name: string;
  locator: string;
  row_number: number;
  document: string | null;
  amount_text: string | null;
  outcome: string;
  reason: string;
}

export interface ReconciliationCandidate {
  public_id: string;
  number: number;
  file_names: string[];
  /** Numbers of its retries and of the other parts of its file: they come and go with it. */
  with: number[];
  /** Already in the format of the store. */
  date: string;
  /** Why its totals are not in the report; `null`, they are. */
  state: string | null;
  included: boolean;
}

export type ReconciliationFormat = 'pdf' | 'xlsx';

/** HTTP client of the report that compares a migration with the previous system (ODD §18.2, S26b). */
@Injectable({ providedIn: 'root' })
export class ImportReconciliationApi {
  private readonly http = inject(HttpClient);

  report(publicId: string): Observable<ReconciliationReport> {
    return this.http.get<{ data: ReconciliationReport }>(this.url(publicId)).pipe(map((res) => res.data));
  }

  rows(publicId: string, query: { line: string; page: number; limit: number }): Observable<{ rows: ReconciliationRow[]; total: number }> {
    return this.http
      .get<{ data: ReconciliationRow[]; meta: { total: number } }>(`${this.url(publicId)}/rows`, {
        params: new HttpParams({ fromObject: query }),
      })
      .pipe(map(({ data, meta }) => ({ rows: data, total: meta.total })));
  }

  /** `null` takes the total away. */
  saveTotal(publicId: string, line: string, amount: string | null): Observable<ReconciliationReport> {
    return this.http
      .put<{ data: ReconciliationReport }>(`${this.url(publicId)}/source-totals`, { line, amount })
      .pipe(map((res) => res.data));
  }

  imports(publicId: string): Observable<ReconciliationCandidate[]> {
    return this.http.get<{ data: ReconciliationCandidate[] }>(`${this.url(publicId)}/imports`).pipe(map((res) => res.data));
  }

  /** The other imports of the same migration: the ones not named stop being. */
  saveImports(publicId: string, publicIds: readonly string[]): Observable<ReconciliationReport> {
    return this.http
      .put<{ data: ReconciliationReport }>(`${this.url(publicId)}/imports`, { public_ids: publicIds })
      .pipe(map((res) => res.data));
  }

  file(publicId: string, format: ReconciliationFormat): Observable<Blob> {
    return this.http.get(`${this.url(publicId)}/${format}`, { responseType: 'blob' });
  }

  private url(publicId: string): string {
    return `${environment.apiUrl}/store/imports/${encodeURIComponent(publicId)}/reconciliation`;
  }
}
