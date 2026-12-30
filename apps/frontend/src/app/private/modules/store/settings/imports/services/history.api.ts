import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  ImportRunCloseReason,
  ImportRunStatus,
  ImportTargetKey,
  NeedsInputReason,
} from '../../../../../../shared/constants/imports-contract';
import type { BulkUploadLog, BulkUploadStatus } from '../../../bulk-uploads/bulk-upload-log.interface';
import type { IMPORT_HISTORY_STATUS_LABELS, ImportHistoryVia } from '../constants/copy/history';

export type ImportHistoryStatusGroup = keyof typeof IMPORT_HISTORY_STATUS_LABELS;

interface ImportHistoryRowBase {
  key: string;
  created_at: string;
  user_name: string | null;
  is_me: boolean;
  files: { name: string; chat_attachment: 'deleted' | 'linked' | null }[];
  modules: { target: ImportTargetKey; count: number }[];
  /** Share of the month's balance; `null` without AI. */
  ai_percent: number | null;
  /** `false`: the person sees the row but not its detail. */
  can_open: boolean;
  /** What this person can do with the row (the server decides). */
  available_actions: ('discard' | 'revert')[];
}

/** One import: the row with `public_id`, whatever its «Vía» (`vex` when it was started in the chat). */
export interface ImportHistoryImportRow extends ImportHistoryRowBase {
  via: ImportHistoryVia;
  number: number;
  public_id: string;
  log_id: null;
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  close_reason: ImportRunCloseReason | null;
}

/** One load of the module's own template or of Vex: the row with `log_id` (`store/bulk-uploads`). */
export interface ImportHistoryLoadRow extends ImportHistoryRowBase {
  via: ImportHistoryVia;
  number: null;
  public_id: null;
  log_id: number;
  status: BulkUploadStatus;
  needs_input_reason: null;
  close_reason: null;
}

export type ImportHistoryRow = ImportHistoryImportRow | ImportHistoryLoadRow;

export interface ImportHistoryStats {
  imports: number;
  records: number;
  /** `null` while this delivery does not use AI (§16.1). */
  ai_percent: number | null;
  /** `null` while this delivery does not undo (§16.1). */
  undoable: number | null;
}

export interface ImportHistoryQuery {
  page: number;
  limit: number;
  search?: string;
  status?: ImportHistoryStatusGroup;
  module?: ImportTargetKey;
  via?: ImportHistoryVia;
}

export interface ImportHistoryPage {
  rows: ImportHistoryRow[];
  total: number;
  page: number;
  stats: ImportHistoryStats;
}

/** A module type an import keeps busy now; `public_id` only when this person may open it. */
export interface ImportActiveLock {
  lock_type: string;
  status: Extract<ImportRunStatus, 'applying' | 'reverting'>;
  public_id?: string;
}

/** The import that created a record («Creado por la importación #12»). */
export interface ImportOrigin {
  public_id: string;
  number: number;
}

/** HTTP client of the screen «Historial» (ODD §14.7, §14.11). */
@Injectable({ providedIn: 'root' })
export class ImportHistoryApi {
  private readonly http = inject(HttpClient);

  list(query: ImportHistoryQuery): Observable<ImportHistoryPage> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params = params.set(key, String(value));
    }
    return this.http
      .get<{ data: ImportHistoryRow[]; meta: { total: number; page: number; stats: ImportHistoryStats } }>(
        `${environment.apiUrl}/store/imports/history`,
        { params },
      )
      .pipe(map(({ data, meta }) => ({ rows: data, total: meta.total, page: meta.page, stats: meta.stats })));
  }

  /** Imports loading or being undone right now (line «importación en curso» of the lists, §14.2). */
  active(): Observable<ImportActiveLock[]> {
    return this.http
      .get<{ data: ImportActiveLock[] }>(`${environment.apiUrl}/store/imports/history`, {
        params: { active: 'true' },
      })
      .pipe(map((res) => res.data));
  }

  /** The import that created this product or customer; `null` when none did (needs `store:imports:read`). */
  origin(entity: 'products' | 'customers', entityId: number): Observable<ImportOrigin | null> {
    return this.http
      .get<{ data: ImportOrigin | null }>(`${environment.apiUrl}/store/imports/origin`, {
        params: { entity, entity_id: entityId },
      })
      .pipe(map((res) => res.data));
  }

  /** Detail of a template or Vex load, as today (needs `store:bulk_uploads:read`). */
  load(id: number): Observable<BulkUploadLog> {
    return this.http
      .get<{ data: BulkUploadLog }>(`${environment.apiUrl}/store/bulk-uploads/${id}`)
      .pipe(map((res) => res.data));
  }
}
