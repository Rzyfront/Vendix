import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  ImportRevertNode,
  ImportRevertPreview,
  ImportRevertRecords,
  ImportRunStatus,
} from '../../../../../../shared/constants/imports-contract';

export type ImportRevertRetry = 'blocked' | 'failed';

/** What the person chose to undo (`ImportRevertRequestDto`, §9.5 «Alcance»). */
export interface ImportRevertRequest {
  scope: 'all' | 'modules';
  modules?: ImportRevertNode[];
  retry?: ImportRevertRetry;
}

export type ImportRevertStop =
  | 'forbidden'
  | 'lock_wait_exhausted'
  | 'lock_lost'
  | 'job_deadline'
  | 'enqueue_failed'
  | 'abandoned';

/** One undo of an import (`ImportRevertView` of the server). */
export interface ImportRevertView {
  public_id: string;
  run_public_id: string;
  status: 'previewing' | 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  counts: {
    total: number;
    reverted: number;
    already_reverted: number;
    blocked: number;
    failed: number;
    not_applicable: number;
  };
  finished_at: string | null;
  run_status: ImportRunStatus;
  /** Why it ended before finishing; `null` when it did not. */
  stop: ImportRevertStop | null;
  /** Rows of an interrupted load nobody could recognise: they stay, to check by hand. */
  unrecognised: number;
  /** How the undos so far left the whole import, once this one ended. */
  so_far?: ImportRevertRecords[];
}

/** HTTP client of «Deshacer» (ODD §14.11). */
@Injectable({ providedIn: 'root' })
export class ImportRevertApi {
  private readonly http = inject(HttpClient);

  /** Read only: what would be undone, what stays and why. */
  preview(publicId: string, request: ImportRevertRequest): Observable<ImportRevertPreview> {
    return this.post(`${this.url(publicId)}/revert/preview`, request);
  }

  start(publicId: string, request: ImportRevertRequest): Observable<ImportRevertView> {
    return this.post(`${this.url(publicId)}/revert`, request);
  }

  requestApproval(publicId: string, request: ImportRevertRequest): Observable<unknown> {
    return this.post(`${this.url(publicId)}/revert/approval`, request);
  }

  status(publicId: string, revertPublicId: string): Observable<ImportRevertView> {
    return this.http
      .get<{ data: ImportRevertView }>(`${this.url(publicId)}/reverts/${encodeURIComponent(revertPublicId)}`)
      .pipe(map((res) => res.data));
  }

  private post<T>(url: string, body: ImportRevertRequest): Observable<T> {
    return this.http.post<{ data: T }>(url, body).pipe(map((res) => res.data));
  }

  private url(publicId: string): string {
    return `${environment.apiUrl}/store/imports/${encodeURIComponent(publicId)}`;
  }
}

const STORAGE_KEY = 'vendix.imports.last-revert';

/**
 * The import does not say which undo was the last one, so this tab remembers
 * it to tell why it stopped. Without it, the counters of the import remain.
 */
export function rememberImportRevert(revert: Pick<ImportRevertView, 'public_id' | 'run_public_id'>): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ run: revert.run_public_id, revert: revert.public_id }));
  } catch {
    // Without storage the result still has the counters.
  }
}

export function recallImportRevert(runPublicId: string): string | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
    return saved?.['run'] === runPublicId && typeof saved['revert'] === 'string' ? saved['revert'] : null;
  } catch {
    return null;
  }
}
