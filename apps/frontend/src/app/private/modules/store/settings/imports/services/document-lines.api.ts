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

const decimal = (value: number): string => String(value).replace('.', ',');

const lineCount = (count: number): string => (count === 1 ? '1 línea' : `${count} líneas`);

/** Texts of the receivers (POP and Remisiones). */
export const DOCUMENT_LINES_COPY = {
  unmatchedTitle: (count: number): string => `${lineCount(count)} sin producto`,
  unmatchedHint: 'No están en tu catálogo, o su cantidad o su costo no se pudo leer: agrégalas a mano.',
  fractionTitle: (count: number): string => `${lineCount(count)} con cantidad decimal`,
  fractionHint: 'Aquí solo se guardan cantidades enteras: ajústalas antes de guardar.',
  unpricedTitle: (count: number): string => `${lineCount(count)} sin costo`,
  unpricedOrderHint:
    'El archivo no trae su costo de compra, o lo trae en 0: escríbelo en la orden antes de guardarla.',
  unpricedReceiptHint:
    'La remisión queda sin el valor de estas líneas. El inventario conserva el costo que ya tiene.',
  unpricedDispatchHint:
    'El archivo no trae su costo, o lo trae en 0: la remisión queda sin el valor de estas líneas.',
  mixedTitle: (count: number): string =>
    `${count === 1 ? '1 producto' : `${count} productos`} con unidades sin costo`,
  mixedHint:
    'Se juntaron en una sola línea con otras del mismo producto. El costo que ves quedó en todas las unidades: revísalo antes de continuar.',
  mixedLabel: (name: string, units: number): string =>
    `${name}: ${units === 1 ? '1 unidad venía' : `${decimal(units)} unidades venían`} sin costo`,
  serialLookupError:
    'No pudimos consultar en el catálogo qué productos de la importación llevan serial: revísalos antes de confirmar la remisión.',
  lookupError: (count: number): string =>
    `No pudimos consultar en el catálogo el valor de ${lineCount(count)}: revisa los ítems en 0 antes de crear la remisión.`,
  loaded: (count: number, merged = 0, draft = false): string => {
    const loaded =
      count === 1 ? '1 línea de la importación cargada' : `${count} líneas de la importación cargadas`;
    const text = merged > 0 ? `${loaded}; las repetidas del mismo producto se sumaron en una.` : loaded;
    if (!draft) return text;
    return `${text}${merged > 0 ? '' : '.'} La orden ya tenía otras líneas: revisa que sean de la misma compra.`;
  },
  loading: 'Cargando las líneas de la importación…',
  alreadyLoaded:
    'La orden ya tiene líneas de esta importación, no se sumaron otra vez. Para traerlas de nuevo, quita esas líneas de la orden.',
  empty: 'La importación no trae líneas para cargar.',
  readError: 'No pudimos traer las líneas de la importación.',
  readRetryOrder: 'No pudimos traer las líneas de la importación. Recarga la página para volver a intentarlo.',
  readRetryStep:
    'No pudimos traer las líneas de la importación. Vuelve a entrar a «Ítems y bodega» para intentarlo de nuevo.',
  placeError: 'No pudimos cargar las líneas de la importación en la orden. Recarga la página para volver a intentarlo.',
  handOffError: 'Las líneas quedaron cargadas, pero la importación no se pudo cerrar.',
  existingOrder: 'Las líneas de la importación solo se cargan en una orden de compra nueva.',
  dispatchHint:
    'Elige un traslado, una devolución o una recepción de compra: las líneas de la importación se cargan en «Ítems y bodega».',
  dismiss: 'Cerrar aviso',
} as const;

export type DocumentLinesNoticeKind = 'unmatched' | 'unpriced' | 'mixed' | 'fraction';

/** A line of an import as it stands in the assistant. */
export interface DocumentLineInAssistant {
  /** Its identity there: what «Cerrar aviso» remembers. */
  key: string;
  name: string;
  quantity: number;
  unit_cost: number;
  /** Units that came without cost and joined others that have one. */
  uncosted?: number;
}

/** A notice about lines the person still has to look at. */
export interface DocumentLinesNotice {
  kind: DocumentLinesNoticeKind;
  title: string;
  hint: string;
  labels: string[];
  /** The lines it names, so closing it does not hide a later one. */
  keys: string[];
}

/** What «Cerrar aviso» leaves: this notice, for this line. */
export function documentLineDismissal(kind: DocumentLinesNoticeKind, key: string): string {
  return `${kind}|${key}`;
}

/**
 * The notices of the lines of an import that are in the assistant, without
 * those the person already closed for that same line.
 */
export function documentLinesNotices(
  lines: readonly DocumentLineInAssistant[],
  unpricedHint: string,
  dismissed: ReadonlySet<string>,
): DocumentLinesNotice[] {
  const open = (kind: DocumentLinesNoticeKind): DocumentLineInAssistant[] =>
    lines.filter((line) => !dismissed.has(documentLineDismissal(kind, line.key)));
  return [
    documentLinesUnpricedNotice(open('unpriced'), unpricedHint),
    documentLinesMixedNotice(open('mixed')),
    documentLinesFractionNotice(open('fraction')),
  ].filter((notice): notice is DocumentLinesNotice => notice !== null);
}

/** «2 líneas sin producto» with each label; `null` when every line entered. */
export function documentLinesNotice(
  unmatched: readonly ImportDocumentLineUnmatched[],
): DocumentLinesNotice | null {
  if (unmatched.length === 0) return null;
  return {
    kind: 'unmatched',
    title: DOCUMENT_LINES_COPY.unmatchedTitle(unmatched.length),
    hint: DOCUMENT_LINES_COPY.unmatchedHint,
    labels: unmatched.map((row) => row.label),
    keys: unmatched.map((row) => row.row_ref),
  };
}

/**
 * «1 línea con cantidad decimal»: the purchase order and the dispatch note
 * only save whole quantities, so the person is told before saving fails.
 */
export function documentLinesFractionNotice(
  lines: readonly Pick<DocumentLineInAssistant, 'key' | 'name' | 'quantity'>[],
): DocumentLinesNotice | null {
  const fractions = lines.filter((line) => !Number.isInteger(line.quantity));
  if (fractions.length === 0) return null;
  return {
    kind: 'fraction',
    title: DOCUMENT_LINES_COPY.fractionTitle(fractions.length),
    hint: DOCUMENT_LINES_COPY.fractionHint,
    labels: fractions.map((line) => `${line.name}: ${decimal(line.quantity)}`),
    keys: fractions.map((line) => line.key),
  };
}

/** «3 líneas sin costo»: they entered at 0, which the person must know. */
export function documentLinesUnpricedNotice(
  lines: readonly Pick<DocumentLineInAssistant, 'key' | 'name' | 'unit_cost'>[],
  hint: string,
): DocumentLinesNotice | null {
  const unpriced = lines.filter((line) => !(line.unit_cost > 0));
  if (unpriced.length === 0) return null;
  return {
    kind: 'unpriced',
    title: DOCUMENT_LINES_COPY.unpricedTitle(unpriced.length),
    hint,
    labels: unpriced.map((line) => line.name),
    keys: unpriced.map((line) => line.key),
  };
}

/**
 * «1 producto con unidades sin costo»: one line per product means its cost
 * now covers units the document brought without one, which changes the total.
 */
export function documentLinesMixedNotice(
  lines: readonly Pick<DocumentLineInAssistant, 'key' | 'name' | 'uncosted'>[],
): DocumentLinesNotice | null {
  const mixed = lines.filter((line) => !!line.uncosted);
  if (mixed.length === 0) return null;
  return {
    kind: 'mixed',
    title: DOCUMENT_LINES_COPY.mixedTitle(mixed.length),
    hint: DOCUMENT_LINES_COPY.mixedHint,
    labels: mixed.map((line) => DOCUMENT_LINES_COPY.mixedLabel(line.name, line.uncosted as number)),
    keys: mixed.map((line) => line.key),
  };
}

/** The name shown for a line: its product, else its code. */
export function documentLineName(line: ImportDocumentLine): string {
  return line.name || line.sku || `Producto ${line.product_id}`;
}

/** The name in a notice: a variant adds its code, since its siblings share the product name. */
export function documentLineLabel(name: string, variantId?: number | null, sku?: string | null): string {
  return variantId != null && sku && sku !== name ? `${name} (${sku})` : name;
}

/** Identity of a product (and variant) in an assistant. */
export function documentLineKey(productId: number, variantId?: number | null): string {
  return `${productId}:${variantId ?? ''}`;
}

/** To cents, the precision of the document (a formula in Excel brings 15 digits). */
export const roundMoney = (value: number): number => Math.round(value * 100) / 100;
/** Drops the float noise of a sum (1.1 + 2.2), so 5 whole units stay whole. */
export const sumQuantities = (a: number, b: number): number => Math.round((a + b) * 1e6) / 1e6;

/**
 * One line per product and variant, in the order of their first appearance:
 * repeated lines (same SKU in two rows of the document) add their
 * quantities, so no quantity is lost in an assistant that keeps one line per
 * product. The cost is the average weighted by quantity of the lines that
 * bring one, and none when no line has it. Every cost comes out in cents.
 * `merged` counts the lines folded into another; `uncosted`, by
 * `documentLineKey`, the units that came without cost (or at 0): once joined
 * to units with cost they take it, and the person must be told.
 */
export function mergeDocumentLines(lines: readonly ImportDocumentLine[]): {
  lines: ImportDocumentLine[];
  merged: number;
  uncosted: Map<string, number>;
} {
  const groups = new Map<string, ImportDocumentLine[]>();
  for (const line of lines) {
    const key = documentLineKey(line.product_id, line.product_variant_id);
    const group = groups.get(key);
    if (group) group.push(line);
    else groups.set(key, [line]);
  }
  const merged: ImportDocumentLine[] = [];
  const uncosted = new Map<string, number>();
  for (const [key, group] of groups) {
    const [first] = group;
    const units = group
      .filter((line) => !(line.unit_cost && line.unit_cost > 0))
      .reduce((sum, line) => sumQuantities(sum, line.quantity), 0);
    if (units > 0) uncosted.set(key, units);
    if (group.length === 1) {
      merged.push(first.unit_cost == null ? first : { ...first, unit_cost: roundMoney(first.unit_cost) });
      continue;
    }
    const quantity = group.reduce((sum, line) => sumQuantities(sum, line.quantity), 0);
    const priced = group.filter((line) => line.unit_cost != null);
    const pricedQuantity = priced.reduce((sum, line) => sum + line.quantity, 0);
    merged.push({
      product_id: first.product_id,
      ...(first.product_variant_id != null ? { product_variant_id: first.product_variant_id } : {}),
      sku: first.sku,
      name: first.name,
      quantity,
      ...(priced.length > 0 && pricedQuantity > 0
        ? {
            unit_cost: roundMoney(
              priced.reduce((sum, line) => sum + line.quantity * (line.unit_cost as number), 0) / pricedQuantity,
            ),
          }
        : {}),
    });
  }
  return { lines: merged, merged: lines.length - merged.length, uncosted };
}

/** Units of a line that came without cost and now carry the cost of others. */
export interface MixedCost {
  units: number;
  /** The cost they took: once the person changes it, there is nothing to warn. */
  unit_cost: number;
}

/** The units still to warn about: none once the cost of the line changed. */
export function pendingMixedUnits(mixed: MixedCost | undefined, unitCost: number, quantity: number): number {
  return mixed && mixed.unit_cost === unitCost ? Math.min(mixed.units, quantity) : 0;
}

/**
 * How many units without cost ended in the same line as units with cost, when
 * `line` enters the assistant (`units` of it without cost) and joins `prior`,
 * the line of that product already there. 0 when all have cost, or none does.
 */
export function mixedCostUnits(
  line: ImportDocumentLine,
  units: number,
  prior?: { quantity: number; unit_cost: number; uncosted: number },
): number {
  const priced = !!line.unit_cost || (prior?.unit_cost ?? 0) > 0;
  if (!priced) return 0;
  const before = !prior ? 0 : prior.unit_cost > 0 ? prior.uncosted : prior.quantity;
  return sumQuantities(units, before);
}

/** Business message of the server, else `fallback` (never the browser's jargon). */
export function documentLinesErrorMessage(err: unknown, fallback: string): string {
  return extractApiError(err).message ?? fallback;
}

/**
 * The server refused the lines (closed, foreign or missing import, no
 * permission), so asking again is useless. A network cut, an expired session,
 * a throttle or a 5xx is not a refusal: the URL keeps the params to retry.
 */
export function documentLinesRefused(err: unknown): boolean {
  const status = extractApiError(err).status ?? 0;
  return status >= 400 && status < 500 && ![401, 408, 429].includes(status);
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
