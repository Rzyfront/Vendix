import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type { ImportRowOutcome, ImportRunStatus } from '../../../../../../shared/constants/imports-contract';

/**
 * What the person must know of a file when the load starts without its copy.
 * «Cargar» answers it once; the screens read it from the import (`importOriginalNotices`).
 */
export interface ImportConfirmNotice {
  code: 'original_deleted' | 'original_unavailable' | 'upload_incomplete';
  message: string;
}

export interface ImportConfirmResult {
  revision: number;
  confirmed_revision: number;
  status: ImportRunStatus;
  notices?: ImportConfirmNotice[];
}

export type ImportApprovalCheck = 'resumed' | 'waiting' | 'checking';

/** One row of the file with its result (`GET …/outcomes`). */
export interface ImportOutcomeRow {
  table_id: string | null;
  source_id: number;
  file_name: string;
  locator: string;
  row_number: number;
  outcome: ImportRowOutcome;
  failure_code: string | null;
  /** Clear text; `null` when the result says it all. */
  reason: string | null;
  /** The product as the file calls it, only of the rows without stock. */
  name?: string;
}

export interface ImportOutcomePage {
  rows: ImportOutcomeRow[];
  total: number;
}

/** HTTP client of «Confirmar», «Cargando» and «Listo» (ODD §14.11). «Detener» is `ImportRunApi.cancel`. */
@Injectable({ providedIn: 'root' })
export class ImportApplyApi {
  private readonly http = inject(HttpClient);

  /**
   * Only the revision on screen loads: a change since then answers 409 and nothing starts.
   * `ai_review_ack`: the person reviewed what the AI read; without it the server answers 422.
   */
  confirm(
    publicId: string,
    body: { revision: number; skip_invalid: boolean; ai_review_ack?: true },
  ): Observable<ImportConfirmResult> {
    return this.http
      .post<{ data: ImportConfirmResult }>(`${this.url(publicId)}/confirm`, body)
      .pipe(map((res) => res.data));
  }

  continue(publicId: string): Observable<{ status: ImportRunStatus }> {
    return this.http
      .post<{ data: { status: ImportRunStatus } }>(`${this.url(publicId)}/continue`, {})
      .pipe(map((res) => res.data));
  }

  /** With the load waiting for approvals: goes on without the adjustments still to load. */
  excludeAdjustments(publicId: string, revision: number): Observable<{ excluded: number }> {
    return this.http
      .post<{ data: { excluded: number } }>(`${this.url(publicId)}/exclude-adjustments`, { revision })
      .pipe(map((res) => res.data));
  }

  /** Asks for the approvals now; `checking`: there are many and the server is still at it. */
  checkApprovals(publicId: string): Observable<{ outcome: ImportApprovalCheck }> {
    return this.http
      .post<{ data: { outcome: ImportApprovalCheck } }>(`${this.url(publicId)}/check-approvals`, {})
      .pipe(map((res) => res.data));
  }

  /** The new import with the rows that ended with an error (or the one that already took them). */
  retryErrors(publicId: string): Observable<{ public_id: string; number: number }> {
    return this.http
      .post<{ data: { public_id: string; number: number } }>(`${this.url(publicId)}/retry-errors`, {})
      .pipe(map((res) => res.data));
  }

  /** `without_stock`: only the rows saved without their stock, each with its reason. */
  outcomes(
    publicId: string,
    query: { outcome: ImportRowOutcome; page: number; limit: number; without_stock?: true },
  ): Observable<ImportOutcomePage> {
    return this.http
      .get<{ data: ImportOutcomeRow[]; meta: { total: number } }>(`${this.url(publicId)}/outcomes`, {
        params: new HttpParams({ fromObject: query }),
      })
      .pipe(map(({ data, meta }) => ({ rows: data, total: meta.total })));
  }

  /** XLSX with what did not load and why. */
  errorsFile(publicId: string): Observable<Blob> {
    return this.http.get(`${this.url(publicId)}/export/errors`, { responseType: 'blob' });
  }

  importedFile(publicId: string): Observable<Blob> {
    return this.http.get(`${this.url(publicId)}/export/imported`, { responseType: 'blob' });
  }

  private url(publicId: string): string {
    return `${environment.apiUrl}/store/imports/${encodeURIComponent(publicId)}`;
  }
}
