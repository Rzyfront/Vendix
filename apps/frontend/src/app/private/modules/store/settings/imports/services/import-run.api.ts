import { HttpClient, HttpEvent, HttpEventType, HttpHeaders, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, filter, from, map, switchMap } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import { IMPORT_LIMITS } from '../../../../../../shared/constants/import-decisions';
import type {
  ImportLargeMode,
  ImportRunStatus,
  ImportRunView,
  ImportTargetKey,
  MovementKind,
} from '../../../../../../shared/constants/imports-contract';
import type { ImportTemplateEntry } from '../constants/import-templates';
import { sha256ByPieces } from './import-sha256';

/** `{ success, message, data }` of `ResponseService`. */
interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data: T;
}

export interface ImportCreateContext {
  module: ImportTargetKey;
  movement?: MovementKind;
  /** Only the adjustments of the organization (SP33): they write in warehouses of every store. */
  scope?: 'organization';
}

/** Pages of one file. */
export interface ImportPagesOfSource {
  source_id: number;
  pages: readonly number[];
}

/** Progress of one file upload: `percent` 0..100, then `done` with its source. */
export type ImportUploadProgress =
  | { kind: 'progress'; percent: number }
  | { kind: 'done'; source_id: number };

interface ImportUploadUrlResponse {
  source_id: number;
  upload_url: string;
  headers?: Record<string, string>;
  expires_at: string;
}

/** Extension → MIME for files the browser leaves without a type. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  json: 'application/json',
  xml: 'application/xml',
  ofx: 'application/x-ofx',
  qfx: 'application/x-ofx',
  mt940: 'text/plain',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
  zip: 'application/zip',
};

export const importFileExtension = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
};

export const importFileMime = (file: File): string =>
  file.type || MIME_BY_EXTENSION[importFileExtension(file.name)] || 'application/octet-stream';

/** Over this, a file is read by pieces to work out its sha256: 500 MB at once closes the tab of a small computer. */
const WHOLE_SHA256_MAX_BYTES = 25 * 1024 * 1024;

/** Lowercase hex sha256 of the file (the server checks it, §11.2). */
export async function importFileSha256(file: Blob): Promise<string> {
  if (file.size > WHOLE_SHA256_MAX_BYTES) return sha256ByPieces(file);
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * HTTP client of «Importación inteligente» shared by every screen (ODD
 * §14.11): the import, its files, analysis, discard and the module
 * templates. Screen-specific endpoints live in each screen's own `*.api.ts`.
 */
@Injectable({ providedIn: 'root' })
export class ImportRunApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports`;

  create(context?: ImportCreateContext | null): Observable<ImportRunView> {
    return this.http
      .post<ApiEnvelope<ImportRunView>>(this.base, context ? { context } : {})
      .pipe(map((res) => res.data));
  }

  get(publicId: string): Observable<ImportRunView> {
    return this.http
      .get<ApiEnvelope<ImportRunView>>(`${this.base}/${encodeURIComponent(publicId)}`)
      .pipe(map((res) => res.data));
  }

  /**
   * Removes the «Desde: <módulo>» hint (`context_hint: null`, §14.4). Pending
   * backend endpoint: no unit of the ODD owns `PATCH store/imports/:public_id`
   * yet (u5-01 BLOQUEO).
   */
  patch(publicId: string, body: { context_hint: null }): Observable<ImportRunView> {
    return this.http
      .patch<ApiEnvelope<ImportRunView>>(`${this.base}/${encodeURIComponent(publicId)}`, body)
      .pipe(map((res) => res.data));
  }

  analyze(publicId: string, revision: number): Observable<{ revision: number; status: ImportRunStatus }> {
    return this.http
      .post<ApiEnvelope<{ revision: number; status: ImportRunStatus }>>(
        `${this.base}/${encodeURIComponent(publicId)}/analyze`,
        { revision },
      )
      .pipe(map((res) => res.data));
  }

  cancel(publicId: string): Observable<ImportRunView> {
    return this.http
      .post<ApiEnvelope<ImportRunView>>(`${this.base}/${encodeURIComponent(publicId)}/cancel`, {})
      .pipe(map((res) => res.data));
  }

  /** «Dividir en 2 importaciones»: this import keeps part 1 and its analysis starts (u2-10). */
  split(publicId: string): Observable<{ public_id: string }> {
    return this.http
      .post<ApiEnvelope<{ public_id: string }>>(`${this.base}/${encodeURIComponent(publicId)}/split`, {})
      .pipe(map((res) => res.data));
  }

  /** What to do with a file over the reading cap: its analysis goes on with the answer (u6-12). */
  chooseLarge(publicId: string, mode: ImportLargeMode, revision: number): Observable<{ public_id: string; status: ImportRunStatus }> {
    return this.http
      .post<ApiEnvelope<{ public_id: string; status: ImportRunStatus }>>(`${this.base}/${encodeURIComponent(publicId)}/large`, { mode, revision })
      .pipe(map((res) => res.data));
  }

  /** «Continuar» with the parts of a file shared out by periods; the loaded ones are never read again (u6-12). */
  resumePeriods(publicId: string): Observable<{ public_id: string; part: number }> {
    return this.http
      .post<ApiEnvelope<{ public_id: string; part: number }>>(`${this.base}/${encodeURIComponent(publicId)}/periods/continue`, {})
      .pipe(map((res) => res.data));
  }

  /**
   * «Quitar archivo» of a file already stored in the import (2+ files; with one
   * the store discards the draft with `cancel`). A change since `revision`
   * answers 409 and nothing is removed.
   */
  removeSource(publicId: string, sourceId: number, revision: number): Observable<unknown> {
    const params = new HttpParams({ fromObject: { revision } });
    return this.http.delete(`${this.base}/${encodeURIComponent(publicId)}/sources/${sourceId}`, { params });
  }

  /**
   * Corrections of the person that would go with those pages of a file or,
   * without them, with every page still waiting for the AI. Nothing changes.
   */
  editsLost(publicId: string, asked?: ImportPagesOfSource): Observable<number> {
    const params = new HttpParams({
      fromObject: asked ? { source_id: asked.source_id, pages: asked.pages.join(',') } : {},
    });
    return this.http
      .get<ApiEnvelope<{ edits_lost: number }>>(`${this.base}/${encodeURIComponent(publicId)}/edits-lost`, { params })
      .pipe(map((res) => res.data.edits_lost));
  }

  /**
   * Uploads one file: multipart up to `presignedUploadAboveBytes` (5 MB), a
   * presigned PUT straight to storage above it. Emits the percentage and
   * finishes with the new `source_id`. `replaces` is the file this one corrects
   * («Subir versión corregida»): only its rows are replaced.
   */
  upload(publicId: string, file: File, replaces?: number): Observable<ImportUploadProgress> {
    return from(importFileSha256(file)).pipe(
      switchMap((sha256) =>
        file.size > IMPORT_LIMITS.presignedUploadAboveBytes
          ? this.uploadPresigned(publicId, file, sha256, replaces)
          : this.uploadSmall(publicId, file, sha256, replaces),
      ),
    );
  }

  downloadTemplate(entry: ImportTemplateEntry): Observable<Blob> {
    const params = new HttpParams({ fromObject: { ...(entry.params ?? {}) } });
    return this.http.get(`${environment.apiUrl}/${entry.path}`, { params, responseType: 'blob' });
  }

  private uploadSmall(publicId: string, file: File, sha256: string, replaces?: number): Observable<ImportUploadProgress> {
    const body = new FormData();
    body.append('file', file, file.name);
    body.append('sha256', sha256);
    if (replaces !== undefined) body.append('replaces_source_id', String(replaces));
    return this.http
      .post<ApiEnvelope<{ source_id: number }>>(`${this.base}/${encodeURIComponent(publicId)}/sources`, body, {
        reportProgress: true,
        observe: 'events',
      })
      .pipe(
        map((event) => toProgress(event, (res) => res.data.source_id)),
        filter(isProgress),
      );
  }

  private uploadPresigned(publicId: string, file: File, sha256: string, replaces?: number): Observable<ImportUploadProgress> {
    return this.http
      .post<ApiEnvelope<ImportUploadUrlResponse>>(`${this.base}/${encodeURIComponent(publicId)}/upload-url`, {
        file_name: file.name,
        size_bytes: file.size,
        mime: importFileMime(file),
        sha256,
        ...(replaces !== undefined ? { replaces_source_id: replaces } : {}),
      })
      .pipe(
        switchMap((res) => {
          const signed = res.data;
          const headers = new HttpHeaders({
            'Content-Type': importFileMime(file),
            ...(signed.headers ?? {}),
          });
          return this.http
            .put(signed.upload_url, file, { headers, reportProgress: true, observe: 'events' })
            .pipe(
              map((event) => toProgress(event, () => signed.source_id)),
              filter(isProgress),
            );
        }),
      );
  }
}

function toProgress<T>(event: HttpEvent<T>, sourceOf: (body: T) => number): ImportUploadProgress | null {
  if (event.type === HttpEventType.Response) {
    return { kind: 'done', source_id: sourceOf(event.body as T) };
  }
  if (event.type === HttpEventType.UploadProgress && event.total) {
    // 99 at most until the server answers: the file is not stored yet.
    return { kind: 'progress', percent: Math.min(99, Math.round((event.loaded / event.total) * 100)) };
  }
  return null;
}

const isProgress = (value: ImportUploadProgress | null): value is ImportUploadProgress => value !== null;
