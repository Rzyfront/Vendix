import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  ImportRevertDocuments,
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
  /** «Deshacer también» the stock and receivables loaded without entry (D17). */
  include_soft?: boolean;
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
  /** Compensating adjustments and reversal entries this person can open. */
  documents?: ImportRevertDocuments[];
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

  /** The last undo, whoever started it and from any tab; `null` without one. */
  latest(publicId: string): Observable<ImportRevertView | null> {
    return this.http
      .get<{ data: ImportRevertView | null }>(`${this.url(publicId)}/reverts/latest`)
      .pipe(map((res) => res.data));
  }

  /** XLSX with everything that stays and why: of a selection, or as the last undo left it (`null`). */
  blockedFile(publicId: string, request: ImportRevertRequest | null): Observable<Blob> {
    const url = this.url(publicId);
    return request
      ? this.http.post(`${url}/revert/blocked`, request, { responseType: 'blob' })
      : this.http.get(`${url}/reverts/latest/blocked`, { responseType: 'blob' });
  }

  private post<T>(url: string, body: ImportRevertRequest): Observable<T> {
    return this.http.post<{ data: T }>(url, body).pipe(map((res) => res.data));
  }

  private url(publicId: string): string {
    return `${environment.apiUrl}/store/imports/${encodeURIComponent(publicId)}`;
  }
}
