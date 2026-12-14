import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { ActivatedRoute, Params, Router } from '@angular/router';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type { ImportRunView } from '../../../../../../shared/constants/imports-contract';
import { extractApiError } from '../../../../../../shared/utils/http-error.util';

/** `{ success, message, data }` of `ResponseService`. */
interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data: T;
}

/** A line matched with the catalog (`GET …/document-lines`, u3-16). */
export interface ImportDocumentLine {
  product_id: number;
  product_variant_id?: number;
  sku: string | null;
  name: string | null;
  quantity: number;
  unit_cost?: number;
}

/** A row that found no product: the assistant only shows its label. */
export interface ImportDocumentLineUnmatched {
  row_ref: string;
  label: string;
}

export interface ImportDocumentLines {
  lines: ImportDocumentLine[];
  unmatched: ImportDocumentLineUnmatched[];
}

/** `?import_run=<public_id>&table=<table_id>` of `tables[].handoff_url` (u3-16). */
export interface ImportDocumentLinesHandoff {
  public_id: string;
  table_id: string;
}

export const DOCUMENT_LINES_QUERY_PARAMS = { run: 'import_run', table: 'table' } as const;

/** `import_runs.public_id` is a UUID; `import_tables.id` a bigint (same check as the server). */
const PUBLIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TABLE_ID = /^\d{1,18}$/;

/**
 * The hand-off of «Llevar al asistente» in the query params of POP or
 * Remisiones. `null` when absent or malformed: the assistant then works as
 * today (D4) and asks the server nothing.
 */
export function readDocumentLinesHandoff(params: Params | null | undefined): ImportDocumentLinesHandoff | null {
  const publicId = params?.[DOCUMENT_LINES_QUERY_PARAMS.run];
  const tableId = params?.[DOCUMENT_LINES_QUERY_PARAMS.table];
  if (typeof publicId !== 'string' || typeof tableId !== 'string') return null;
  if (!PUBLIC_ID.test(publicId) || !TABLE_ID.test(tableId)) return null;
  return { public_id: publicId, table_id: tableId };
}

/**
 * Removes `import_run` and `table` from the URL (keeps the rest), so a reload
 * or «Crear otra» does not bring the same lines twice.
 */
export function clearDocumentLinesHandoff(router: Router, route: ActivatedRoute): Promise<boolean> {
  return router.navigate([], {
    relativeTo: route,
    queryParams: { [DOCUMENT_LINES_QUERY_PARAMS.run]: null, [DOCUMENT_LINES_QUERY_PARAMS.table]: null },
    queryParamsHandling: 'merge',
    replaceUrl: true,
  });
}

const lineCount = (count: number): string => (count === 1 ? '1 línea' : `${count} líneas`);

/** Texts of the receivers (POP and Remisiones). */
export const DOCUMENT_LINES_COPY = {
  unmatchedTitle: (count: number): string => `${lineCount(count)} sin producto`,
  unmatchedHint: 'No las encontramos en tu catálogo: agrégalas a mano.',
  withoutCodeTitle: (count: number): string => `${lineCount(count)} sin SKU en tu catálogo`,
  withoutCodeHint: 'La orden identifica cada producto por su SKU: agrégalas a mano.',
  loaded: (count: number): string =>
    count === 1 ? '1 línea de la importación cargada' : `${count} líneas de la importación cargadas`,
  loading: 'Cargando las líneas de la importación…',
  empty: 'La importación no trae líneas para cargar.',
  readError: 'No pudimos traer las líneas de la importación.',
  handOffError: 'Las líneas quedaron cargadas, pero la importación no se pudo cerrar.',
  dispatchHint:
    'Elige un traslado, una devolución o una recepción de compra: las líneas de la importación se cargan en «Ítems y bodega».',
  dismiss: 'Cerrar aviso',
} as const;

/** One block of the notice: title with the count, a hint and each label. */
export interface DocumentLinesNoticeGroup {
  key: 'unmatched' | 'without_code';
  title: string;
  hint: string;
  labels: string[];
}

/**
 * The notice of the lines that did not enter the assistant: «2 líneas sin
 * producto» with each label, and (POP only) lines whose product has no SKU.
 * Empty when every line entered.
 */
export function documentLinesNotice(
  unmatched: readonly ImportDocumentLineUnmatched[],
  withoutCode: readonly string[] = [],
): DocumentLinesNoticeGroup[] {
  const groups: DocumentLinesNoticeGroup[] = [];
  if (unmatched.length > 0) {
    groups.push({
      key: 'unmatched',
      title: DOCUMENT_LINES_COPY.unmatchedTitle(unmatched.length),
      hint: DOCUMENT_LINES_COPY.unmatchedHint,
      labels: unmatched.map((row) => row.label),
    });
  }
  if (withoutCode.length > 0) {
    groups.push({
      key: 'without_code',
      title: DOCUMENT_LINES_COPY.withoutCodeTitle(withoutCode.length),
      hint: DOCUMENT_LINES_COPY.withoutCodeHint,
      labels: [...withoutCode],
    });
  }
  return groups;
}

/** Business message of the server, else `fallback` (never the browser's jargon). */
export function documentLinesErrorMessage(err: unknown, fallback: string): string {
  return extractApiError(err).message ?? fallback;
}

/** Warning when the lines were placed but `handed-off` failed. */
export function documentLinesHandOffWarning(err: unknown): string {
  const detail = extractApiError(err).message;
  return detail ? `${DOCUMENT_LINES_COPY.handOffError} ${detail}` : DOCUMENT_LINES_COPY.handOffError;
}

/**
 * Receiving end of «Llevar al asistente» (u3-16 → u5-20, §5.3): POP and
 * Remisiones read the lines of a `document_lines` table and, once they took
 * them, close the import (`completed`, `close_reason = 'handed_off'`, 0
 * writes). The server checks author, tenant and the create permission.
 */
@Injectable({ providedIn: 'root' })
export class DocumentLinesApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports`;

  lines(handoff: ImportDocumentLinesHandoff): Observable<ImportDocumentLines> {
    return this.http
      .get<ApiEnvelope<ImportDocumentLines>>(this.url(handoff, 'document-lines'))
      .pipe(map((res) => ({ lines: res.data?.lines ?? [], unmatched: res.data?.unmatched ?? [] })));
  }

  /** Idempotent on the server: a second call answers the closed import. */
  handedOff(handoff: ImportDocumentLinesHandoff): Observable<ImportRunView> {
    return this.http
      .post<ApiEnvelope<ImportRunView>>(this.url(handoff, 'handed-off'), {})
      .pipe(map((res) => res.data));
  }

  private url(handoff: ImportDocumentLinesHandoff, leaf: 'document-lines' | 'handed-off'): string {
    return `${this.base}/${encodeURIComponent(handoff.public_id)}/tables/${encodeURIComponent(handoff.table_id)}/${leaf}`;
  }
}
