import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, EMPTY, expand, map, reduce } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';

/** Rows of one type of data, for its card. */
export interface ImportArchiveKind {
  kind: string;
  label: string;
  total: number;
  sets: number;
  /** Sets that ask for a permission this person does not have. */
  locked_sets: number;
  missing_permissions: string[];
}

/** An import whose rows are not kept: still being saved, tried again after a failure, or `lost` because nobody could read its file. */
export interface ImportArchiveUnsaved {
  state: 'saving' | 'failed' | 'lost';
  import_number: number;
}

export interface ImportArchiveOriginal {
  source_id: number;
  file_name: string;
  available: boolean;
}

/** One table kept from an import. */
export interface ImportArchiveSet {
  id: number;
  kind: string;
  label: string;
  name: string;
  source_system: string | null;
  row_count: number;
  status: string;
  period: { from: string; to: string } | null;
  import: { public_id: string; number: number; completed_at: string | null };
  original: ImportArchiveOriginal;
  missing_permissions: string[];
  /** It stayed out and Vendix loads it now: «Importar ahora». */
  can_import: boolean;
}

export interface ImportArchiveSetDetail extends ImportArchiveSet {
  /** What its sheet had above the table. */
  above: string[][];
}

export type ImportArchiveState = 'loaded' | 'reverted' | 'erased' | 'archive_only';

export interface ImportArchiveEntry {
  archive_id: number;
  row_number: number;
  /** `YYYY-MM-DD`. */
  entry_date: string | null;
  document_number: string | null;
  total: string | null;
  state: ImportArchiveState;
  /** `state` may still change: only `state_text` is shown. */
  provisional: boolean;
  state_text: string;
  reason: string | null;
  detail: string;
  entity: string | null;
  entity_id: number | null;
}

export interface ImportArchiveListEntry extends ImportArchiveEntry {
  third_party: string | null;
  /** What the previous system said of it («Pagada»). */
  source_state: string | null;
  content_note: string | null;
}

export interface ImportArchiveRow extends ImportArchiveEntry {
  page: number | null;
  columns: { name: string; value: string }[];
  original: ImportArchiveOriginal & { public_id: string };
}

export interface ImportArchiveFilter {
  date_from?: string;
  date_to?: string;
  number?: string;
  document?: string;
  name?: string;
  total_min?: number;
  total_max?: number;
  state?: ImportArchiveState;
}

export interface ImportArchivePage {
  rows: ImportArchiveListEntry[];
  next_cursor: string | null;
  /** Only in the first page. */
  total: number | null;
  notice: string | null;
  /** Nothing was found and no row of these files («some»: of some of them) has a number to look for. */
  without_number: 'all' | 'some' | null;
  locked_sets: number;
}

export interface ImportArchiveExport {
  export_id: string;
  status: 'queued' | 'running' | 'ready' | 'failed';
  rows_done: number;
  rows: number;
  file_name: string;
  made_at: string | null;
  message: string | null;
}

const SETS_PAGE = 100;

/** HTTP client of «Datos del sistema anterior» (ODD §18.5). Nothing here changes what is kept. */
@Injectable({ providedIn: 'root' })
export class ImportArchiveApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports/archive`;

  kinds(): Observable<{ kinds: ImportArchiveKind[]; unsaved: ImportArchiveUnsaved | null }> {
    return this.http
      .get<{ data: ImportArchiveKind[]; meta?: { unsaved?: ImportArchiveUnsaved | null } }>(`${this.base}/kinds`)
      .pipe(map(({ data, meta }) => ({ kinds: data, unsaved: meta?.unsaved ?? null })));
  }

  /** Every set of a type. */
  sets(kind: string): Observable<ImportArchiveSet[]> {
    const page = (n: number) =>
      this.http
        .get<{ data: ImportArchiveSet[]; meta: { total: number } }>(this.base, {
          params: new HttpParams({ fromObject: { kind, page: n, limit: SETS_PAGE } }),
        })
        .pipe(map(({ data, meta }) => ({ data, more: data.length > 0 && n * SETS_PAGE < meta.total, n })));
    return page(1).pipe(
      expand(({ more, n }) => (more ? page(n + 1) : EMPTY)),
      reduce<{ data: ImportArchiveSet[] }, ImportArchiveSet[]>((all, { data }) => [...all, ...data], []),
    );
  }

  set(id: number): Observable<ImportArchiveSetDetail> {
    return this.http.get<{ data: ImportArchiveSetDetail }>(`${this.base}/${id}`).pipe(map((res) => res.data));
  }

  /** A POST so that the name or the document somebody looks for never goes in an address. */
  search(kind: string, filter: ImportArchiveFilter, cursor?: string): Observable<ImportArchivePage> {
    return this.http
      .post<{
        data: ImportArchiveListEntry[];
        meta: { next_cursor: string | null; total?: number; notice?: string; without_number?: 'all' | 'some'; locked_sets: number };
      }>(`${this.base}/kinds/${encodeURIComponent(kind)}/entries`, { ...filter, ...(cursor ? { cursor } : {}) })
      .pipe(
        map(({ data, meta }) => ({
          rows: data,
          next_cursor: meta.next_cursor,
          total: meta.total ?? null,
          notice: meta.notice ?? null,
          without_number: meta.without_number ?? null,
          locked_sets: meta.locked_sets,
        })),
      );
  }

  row(archiveId: number, rowNumber: number): Observable<ImportArchiveRow> {
    return this.http
      .get<{ data: ImportArchiveRow }>(`${this.base}/${archiveId}/entries/${rowNumber}`)
      .pipe(map((res) => res.data));
  }

  /**
   * «Importar ahora»: a new import of the kept file, with its own preview and
   * confirmation. `again`, after the person read that it was already imported.
   */
  importNow(archiveId: number, again: boolean): Observable<{ public_id: string }> {
    return this.http
      .post<{ data: { public_id: string } }>(`${this.base}/${archiveId}/import`, again ? { again } : {})
      .pipe(map((res) => res.data));
  }

  requestExport(archiveId: number, filter: ImportArchiveFilter): Observable<ImportArchiveExport> {
    return this.http
      .post<{ data: ImportArchiveExport }>(`${this.base}/${archiveId}/export`, filter)
      .pipe(map((res) => res.data));
  }

  exportStatus(exportId: string): Observable<ImportArchiveExport> {
    return this.http
      .get<{ data: ImportArchiveExport }>(`${this.base}/exports/${exportId}`)
      .pipe(map((res) => res.data));
  }

  exportFile(exportId: string): Observable<Blob> {
    return this.http.get(`${this.base}/exports/${exportId}/file`, { responseType: 'blob' });
  }
}
