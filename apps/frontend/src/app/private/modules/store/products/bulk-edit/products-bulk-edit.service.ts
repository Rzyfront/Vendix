/**
 * Servicio HTTP del módulo de edición masiva de productos (QUI-567).
 *
 * ## Por qué vive aquí y no en `services/products.service.ts`
 *
 * Todo lo que este servicio expone es exclusivo del flujo de edición masiva
 * (troceado en lotes, progreso, agregación de resultados parciales). Mantenerlo
 * en el módulo evita engordar el servicio compartido de productos, que ya lo
 * consumen el listado, el POS, el catálogo y el formulario individual.
 *
 * ## El troceado es responsabilidad del cliente, por contrato
 *
 * `BulkEditProductsDto` declara `@ArrayMaxSize(100)`, así que un lote de 101
 * ids devuelve 400 del `ValidationPipe` global. El backend NO trocea: expone un
 * tope y lo hace cumplir. Por tanto el cliente:
 *
 *  1. Parte la selección en lotes de `MAX_BULK_EDIT_IDS`.
 *  2. Los envía **en serie** (`concatMap`, no `mergeMap`): cada lote son N
 *     transacciones fila por fila en el backend, y paralelizarlos multiplicaría
 *     la presión sobre el pool de conexiones sin ganancia perceptible.
 *  3. **No aborta la cadena cuando un lote falla.** El `catchError` está DENTRO
 *     del `concatMap`, así que degrada ese lote a "todos sus ids fallaron" y
 *     continúa con el siguiente. Un 500 en el lote 2 de 5 no puede dejar al
 *     operador sin saber qué pasó con los lotes 3, 4 y 5.
 *  4. Agrega los resultados de TODOS los lotes en un único informe.
 *
 * El progreso se publica como señal (`progress`) para que la barra de la UI sea
 * reactiva sin que ningún componente tenga que suscribirse a nada.
 */

import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, concatMap, from, map, of, toArray } from 'rxjs';
import { catchError, defaultIfEmpty, tap } from 'rxjs/operators';

import { environment } from '../../../../../../environments/environment';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import type { Product, ProductQueryDto, ProductState } from '../interfaces';
import type { BulkSelectionFilters } from './bulk-catalog-filters.util';
import {
  MAX_BULK_EDIT_IDS,
  type BulkArchivePreviewItem,
  type BulkArchivePreviewResult,
  type BulkArchiveResult,
  type BulkArchiveResultItem,
  type BulkEditPreviewItem,
  type BulkEditPreviewResult,
  type BulkEditResult,
  type BulkEditableChanges,
} from './bulk-edit.interface';

/** Envoltorio estándar de `ResponseService` del backend. */
interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: unknown;
}

/**
 * Query de productos ampliada con `ids`.
 *
 * El backend ya acepta `ids` en `ProductQueryDto`
 * (`apps/backend/.../products/dto/index.ts:834-847`, con `@Transform` que admite
 * `?ids=1&ids=2` y `?ids=1,2`), pero la interfaz espejo del frontend vive en
 * `interfaces/product.interface.ts`, archivo fuera del alcance de este módulo.
 * Se extiende aquí en lugar de editarlo.
 */
export type BulkEditProductQuery = ProductQueryDto & {
  ids?: number[];
  /** En cualquiera de estas categorías; con `without_category`, o en ninguna. */
  category_ids?: number[];
  /** Solo productos sin ninguna categoría. Se envía únicamente si es `true`. */
  without_category?: boolean;
  /** Solo productos sin marca. Se envía únicamente si es `true`. */
  without_brand?: boolean;
  // QUI-1410 — dentro de un filtro los valores se unen; entre filtros se combinan.
  brand_ids?: number[];
  product_types?: string[];
  channels?: string[];
  tax_category_ids?: number[];
  without_tax?: boolean;
  price_tier_ids?: number[];
  without_price_tier?: boolean;
  kds_ids?: number[];
  without_kds?: boolean;
  kds_delivery_modes?: string[];
  uses?: string[];
  has_stock?: boolean;
  is_on_sale?: boolean;
  has_image?: boolean;
};

/**
 * Traduce los filtros del panel a la query del backend. ÚNICA traducción: la
 * usan la lista y «Seleccionar los N del filtro», para que nunca se editen
 * productos que la lista no muestra.
 *
 * Los vacíos se OMITEN en lugar de mandarse como `''`: `state=` llegaría al
 * `where` de Prisma como un estado literal vacío y el listado saldría en cero.
 * El servicio también los descarta, pero no se delega una regla de correctitud
 * a la capa de transporte.
 */
export function buildBulkSelectionQuery(
  filters: BulkSelectionFilters,
): BulkEditProductQuery {
  const query: BulkEditProductQuery = {};
  if (filters.search) {
    query.search = filters.search;
  }
  if (filters.state) {
    query.state = filters.state as ProductState;
  }
  if (filters.import_run) {
    query.import_run = filters.import_run;
  }
  const target = query as Record<string, unknown>;
  for (const key of LIST_FILTER_KEYS) {
    if (filters[key].length) target[key] = filters[key];
  }
  for (const key of WITHOUT_FILTER_KEYS) {
    if (filters[key]) target[key] = true;
  }
  for (const key of YES_NO_FILTER_KEYS) {
    if (filters[key] !== null) target[key] = filters[key];
  }
  return query;
}

const LIST_FILTER_KEYS = [
  'product_types',
  'category_ids',
  'brand_ids',
  'channels',
  'tax_category_ids',
  'price_tier_ids',
  'kds_ids',
  'kds_delivery_modes',
  'uses',
] as const satisfies readonly (keyof BulkSelectionFilters)[];

const WITHOUT_FILTER_KEYS = [
  'without_category',
  'without_brand',
  'without_tax',
  'without_price_tier',
  'without_kds',
] as const satisfies readonly (keyof BulkSelectionFilters)[];

const YES_NO_FILTER_KEYS = [
  'has_stock',
  'is_on_sale',
  'has_image',
] as const satisfies readonly (keyof BulkSelectionFilters)[];

type AssertNever<T extends never> = T;

/** Falla la compilación si un filtro nuevo no se traduce a la consulta. */
export type _NoUntranslatedBulkFilters = AssertNever<
  Exclude<
    keyof BulkSelectionFilters,
    | 'search'
    | 'state'
    | 'import_run'
    | (typeof LIST_FILTER_KEYS)[number]
    | (typeof WITHOUT_FILTER_KEYS)[number]
    | (typeof YES_NO_FILTER_KEYS)[number]
  >
>;

/** Respuesta de `GET /store/products/ids`. */
export interface ProductIdsResult {
  ids: number[];
  total: number;
  /**
   * `true` cuando el filtro devuelve más ids que el tope del endpoint
   * (`MAX_PRODUCT_IDS = 1000`). La UI debe decirlo en voz alta: la selección
   * quedó recortada y el operador tiene que estrechar el filtro.
   */
  capped: boolean;
}

/**
 * Fase del troceado, para que la UI sepa qué está midiendo la barra.
 *
 * `archive-preview` / `archive` son el flujo de la zona peligrosa. Comparten la
 * MISMA señal de progreso que la edición a propósito: los dos modales son
 * mutuamente excluyentes (uno se abre desde el header, el otro desde el panel de
 * cambios) y nunca hay dos troceados vivos a la vez, así que duplicar la señal
 * solo añadiría estado que sincronizar.
 */
export type BulkEditProgressPhase =
  | 'idle'
  | 'preview'
  | 'apply'
  | 'archive-preview'
  | 'archive';

export interface BulkEditProgress {
  phase: BulkEditProgressPhase;
  totalBatches: number;
  doneBatches: number;
  totalIds: number;
  doneIds: number;
}

const IDLE_PROGRESS: BulkEditProgress = {
  phase: 'idle',
  totalBatches: 0,
  doneBatches: 0,
  totalIds: 0,
  doneIds: 0,
};

/** Resuelve el nombre de un id cuando el backend no pudo devolverlo. */
export type ProductNameResolver = (id: number) => string | undefined;

/** Página de resultados con su total, para alimentar `app-pagination`. */
export interface ProductPageResult {
  data: Product[];
  total: number;
}

/** `meta` del envoltorio paginado de `ResponseService.paginated()`. */
interface PaginatedMeta {
  total?: number;
}

@Injectable({ providedIn: 'root' })
export class ProductsBulkEditService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  private readonly progressState = signal<BulkEditProgress>(IDLE_PROGRESS);

  /** Progreso del troceado en curso. Señal de solo lectura para la barra. */
  readonly progress = this.progressState.asReadonly();

  /** Vuelve el progreso a cero (al cerrar el modal, p. ej.). */
  resetProgress(): void {
    this.progressState.set(IDLE_PROGRESS);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Selección
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Una página de resultados del listado, con `meta.total`.
   *
   * Se lee aquí y no en `products.service.ts` porque ese servicio está fuera del
   * alcance de este módulo; además, esta vista necesita el `total` crudo para
   * `app-pagination` y para redactar "seleccionar los N del filtro", y no la
   * forma enriquecida que consume el listado principal.
   */
  getProductsPage(
    query: BulkEditProductQuery = {},
  ): Observable<ProductPageResult> {
    return this.http
      .get<
        ApiEnvelope<Product[]>
      >(`${this.apiUrl}/store/products`, { params: this.buildParams(query) })
      .pipe(
        map((res) => {
          const data = res.data ?? [];
          const meta = (res.meta ?? {}) as PaginatedMeta;
          return { data, total: meta.total ?? data.length };
        }),
      );
  }

  /**
   * Catálogo de plantillas de recolección de datos, para los selectores
   * `consultation_template_id` / `preconsultation_template_id`.
   *
   * Mismo endpoint que consume `loadDataCollectionTemplates()` del formulario
   * individual. Degrada a lista vacía: sin plantillas los dos selectores quedan
   * sin opciones, que es exactamente lo que debe pasar.
   */
  getDataCollectionTemplates(): Observable<
    { value: number; label: string }[]
  > {
    return this.http
      .get<
        ApiEnvelope<{ id: number; name: string }[]>
      >(`${this.apiUrl}/store/data-collection/templates`)
      .pipe(
        map((res) =>
          (res.data ?? []).map((template) => ({
            value: template.id,
            label: template.name,
          })),
        ),
        catchError(() => of([] as { value: number; label: string }[])),
      );
  }

  /**
   * Ids que satisfacen un filtro, para "seleccionar todos los resultados" sin
   * materializar productos completos.
   */
  getProductIds(query: BulkEditProductQuery = {}): Observable<ProductIdsResult> {
    return this.http
      .get<
        ApiEnvelope<ProductIdsResult>
      >(`${this.apiUrl}/store/products/ids`, { params: this.buildParams(query) })
      .pipe(map((res) => res.data));
  }

  /**
   * Hidrata el stack con productos que no están en la página cargada.
   *
   * Trocea igual que la edición: `?ids=` con 500 valores sería una URL absurda,
   * y el `limit` se fija al tamaño del lote porque `findAll` pagina con
   * `limit = 10` por defecto y devolvería solo los 10 primeros.
   */
  getProductsByIds(ids: readonly number[]): Observable<Product[]> {
    const batches = chunk([...ids], MAX_BULK_EDIT_IDS);
    if (batches.length === 0) {
      return of([]);
    }

    return from(batches).pipe(
      concatMap((batch) =>
        this.http
          .get<ApiEnvelope<Product[]>>(`${this.apiUrl}/store/products`, {
            params: this.buildParams({
              ids: batch,
              page: 1,
              limit: batch.length,
            }),
          })
          .pipe(
            map((res) => res.data ?? []),
            // Una hidratación fallida degrada la ficha del stack, no la
            // operación: los ids siguen seleccionados y el backend los editará.
            catchError(() => of([] as Product[])),
          ),
      ),
      toArray(),
      map((parts) => parts.flat()),
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Preview y aplicación (troceadas)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Dry-run troceado. Devuelve UN informe agregado de todos los lotes.
   */
  previewInBatches(
    ids: readonly number[],
    changes: BulkEditableChanges,
    resolveName?: ProductNameResolver,
  ): Observable<BulkEditPreviewResult> {
    const batches = this.startPhase('preview', ids);
    if (batches.length === 0) {
      return of({ total: 0, ok: 0, warnings: 0, errors: 0, items: [] });
    }

    return from(batches).pipe(
      concatMap((batch) =>
        this.http
          .post<
            ApiEnvelope<BulkEditPreviewResult>
          >(`${this.apiUrl}/store/products/bulk-edit/preview`, { ids: batch, changes })
          .pipe(
            map((res) => res.data),
            catchError((err: unknown) =>
              of(this.previewFallback(batch, err, resolveName)),
            ),
            tap(() => this.advance(batch.length)),
          ),
      ),
      toArray(),
      map((parts) => mergePreviewResults(parts)),
    );
  }

  /**
   * Aplicación troceada. Un lote que falla NO detiene los siguientes y sus ids
   * aparecen como fallidos en el informe final, nunca desaparecen.
   */
  applyInBatches(
    ids: readonly number[],
    changes: BulkEditableChanges,
    resolveName?: ProductNameResolver,
  ): Observable<BulkEditResult> {
    const batches = this.startPhase('apply', ids);
    if (batches.length === 0) {
      return of({ total: 0, successful: 0, failed: 0, results: [] });
    }

    return from(batches).pipe(
      concatMap((batch) =>
        this.http
          .post<
            ApiEnvelope<BulkEditResult>
          >(`${this.apiUrl}/store/products/bulk-edit`, { ids: batch, changes })
          .pipe(
            map((res) => res.data),
            catchError((err: unknown) =>
              of(buildApplyFallback(batch, err, changes, resolveName)),
            ),
            // El interceptor de auth completa SIN emitir cuando la sesión
            // termina (401 sin renovación, o reintento tras renovar que
            // falla): sin esto el lote desaparecía del informe. Con ajustes relativos queda «sin confirmar» (defensa:
            // no se puede descartar que un reintento haya escrito).
            defaultIfEmpty(
              buildSessionEndedFallback(batch, changes, resolveName),
            ),
            tap(() => this.advance(batch.length)),
          ),
      ),
      toArray(),
      map((parts) => mergeApplyResults(parts)),
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Archivado masivo (zona peligrosa) — troceado idéntico
  // ───────────────────────────────────────────────────────────────────────────
  //
  // Mismo contrato de troceado que la edición y por el mismo motivo:
  // `BulkArchiveProductsDto` reutiliza `MAX_BULK_EDIT_IDS` (`@ArrayMaxSize(100)`),
  // así que el tope es del backend y el troceado del cliente. Lotes EN SERIE
  // (`concatMap`) y `catchError` DENTRO del `concatMap`, para que un lote caído
  // degrade a "sus ids fallaron" sin abortar los siguientes.
  //
  // Aquí eso importa más todavía que en la edición: el archivado es
  // IRREVERSIBLE. Si el lote 2 de 5 se cae y la cadena abortara, el operador se
  // quedaría sin saber qué productos quedaron archivados y qué no, sobre una
  // operación que no puede revertir desde la aplicación.

  /**
   * Dry-run del archivado. Devuelve UN informe agregado de todos los lotes.
   * No escribe nada: es la antesala obligatoria de la confirmación reforzada.
   */
  previewArchiveInBatches(
    ids: readonly number[],
    resolveName?: ProductNameResolver,
  ): Observable<BulkArchivePreviewResult> {
    const batches = this.startPhase('archive-preview', ids);
    if (batches.length === 0) {
      return of({
        total: 0,
        ok: 0,
        warnings: 0,
        errors: 0,
        items: [],
        total_units_to_write_off: 0,
        total_value_to_write_off: 0,
        requires_confirmation: false,
      });
    }

    return from(batches).pipe(
      concatMap((batch) =>
        this.http
          .post<
            ApiEnvelope<BulkArchivePreviewResult>
          >(`${this.apiUrl}/store/products/bulk-edit/archive/preview`, { ids: batch })
          .pipe(
            map((res) => res.data),
            catchError((err: unknown) =>
              of(this.archivePreviewFallback(batch, err, resolveName)),
            ),
            tap(() => this.advance(batch.length)),
          ),
      ),
      toArray(),
      map((parts) => mergeArchivePreviewResults(parts)),
    );
  }

  /**
   * Archivado troceado (soft-delete: `state = 'archived'`). Un lote que falla NO
   * detiene los siguientes y sus ids aparecen como fallidos en el informe final,
   * nunca desaparecen.
   */
  archiveInBatches(
    ids: readonly number[],
    resolveName?: ProductNameResolver,
    confirmStockWriteOff = false,
  ): Observable<BulkArchiveResult> {
    const batches = this.startPhase('archive', ids);
    if (batches.length === 0) {
      return of({
        total: 0,
        successful: 0,
        failed: 0,
        results: [],
        written_off_units: 0,
        written_off_value: 0,
      });
    }

    return from(batches).pipe(
      concatMap((batch) =>
        this.http
          .post<
            ApiEnvelope<BulkArchiveResult>
          >(`${this.apiUrl}/store/products/bulk-edit/archive`, {
            ids: batch,
            // CP-PURCHASE-TRANSPARENCY D.6 — la confirmación viaja POR LOTE, y
            // tiene que viajar en TODOS: el troceado del cliente es invisible
            // para el operador, que confirmó una vez sobre la selección entera.
            // Mandarla sólo en el primero dejaría los lotes 2..N rechazados
            // producto a producto con un 409 que nadie pidió.
            confirm_stock_write_off: confirmStockWriteOff,
          })
          .pipe(
            map((res) => res.data),
            catchError((err: unknown) =>
              of(this.archiveFallback(batch, err, resolveName)),
            ),
            tap(() => this.advance(batch.length)),
          ),
      ),
      toArray(),
      map((parts) => mergeArchiveResults(parts)),
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Internos
  // ───────────────────────────────────────────────────────────────────────────

  private startPhase(
    phase: Exclude<BulkEditProgressPhase, 'idle'>,
    ids: readonly number[],
  ): number[][] {
    const batches = chunk([...ids], MAX_BULK_EDIT_IDS);
    this.progressState.set({
      phase,
      totalBatches: batches.length,
      doneBatches: 0,
      totalIds: ids.length,
      doneIds: 0,
    });
    return batches;
  }

  private advance(processedIds: number): void {
    this.progressState.update((prev) => ({
      ...prev,
      doneBatches: prev.doneBatches + 1,
      doneIds: prev.doneIds + processedIds,
    }));
  }

  /** Lote de preview caído → todos sus ids en estado `error` con el motivo. */
  private previewFallback(
    batch: readonly number[],
    err: unknown,
    resolveName?: ProductNameResolver,
  ): BulkEditPreviewResult {
    const { errorCode, userMessage } = parseApiError(err);
    const items: BulkEditPreviewItem[] = batch.map((id) => ({
      id,
      name: resolveName?.(id) ?? `Producto #${id}`,
      sku: null,
      status: 'error',
      changes: [],
      code: errorCode ?? undefined,
      message: userMessage,
    }));
    return {
      total: batch.length,
      ok: 0,
      warnings: 0,
      errors: batch.length,
      items,
    };
  }

  /**
   * Lote de preview de archivado caído → todos sus ids en `error` con el motivo.
   *
   * Degradar a `error` y no a `ok` es deliberado: un preview que no se pudo
   * calcular NO autoriza a archivar. Con todas las filas en `error` el modal deja
   * el conteo de archivables en 0 y el botón de confirmar inhabilitado, que es el
   * comportamiento seguro para una operación irreversible.
   */
  private archivePreviewFallback(
    batch: readonly number[],
    err: unknown,
    resolveName?: ProductNameResolver,
  ): BulkArchivePreviewResult {
    const { errorCode, userMessage } = parseApiError(err);
    const items: BulkArchivePreviewItem[] = batch.map((id) => ({
      id,
      name: resolveName?.(id) ?? `Producto #${id}`,
      sku: null,
      status: 'error',
      code: errorCode ?? undefined,
      message: userMessage,
      // Los campos del castigo se OMITEN, no se ponen en 0: un lote cuyo
      // preview no se pudo calcular no autoriza a afirmar que esos productos no
      // tienen existencias. `undefined` es «no se sabe»; 0 sería una cifra
      // inventada sobre la que el operador tomaría una decisión irreversible.
    }));
    return {
      total: batch.length,
      ok: 0,
      warnings: 0,
      errors: batch.length,
      items,
      total_units_to_write_off: 0,
      total_value_to_write_off: 0,
      requires_confirmation: false,
    };
  }

  /** Lote de archivado caído → todos sus ids como fallidos, nunca perdidos. */
  private archiveFallback(
    batch: readonly number[],
    err: unknown,
    resolveName?: ProductNameResolver,
  ): BulkArchiveResult {
    const { errorCode, userMessage } = parseApiError(err);
    const results: BulkArchiveResultItem[] = batch.map((id) => ({
      id,
      name: resolveName?.(id) ?? `Producto #${id}`,
      status: 'error',
      code: errorCode ?? undefined,
      message: userMessage,
      written_off_units: 0,
      written_off_value: 0,
    }));
    return {
      total: batch.length,
      successful: 0,
      failed: batch.length,
      results,
      // Un lote que no llegó no destruyó nada. Aquí el 0 SÍ es una afirmación
      // verificable, a diferencia del preview: el `catchError` está dentro del
      // `concatMap`, así que la petición terminó y nada de este lote se aplicó.
      written_off_units: 0,
      written_off_value: 0,
    };
  }

  /**
   * Serializa la query. Omite vacíos (para no mandar `state=` y que el backend
   * lo interprete como filtro) y aplana arrays en CSV, la forma que el
   * `@Transform` de `ProductQueryDto.ids` acepta.
   */
  private buildParams(query: BulkEditProductQuery): HttpParams {
    let params = new HttpParams();
    for (const [key, raw] of Object.entries(query)) {
      if (raw === undefined || raw === null || raw === '') {
        continue;
      }
      // Filtros de ausencia: `false` equivale a no filtrar, no se envían.
      if (
        (key === 'without_category' || key === 'without_brand') &&
        raw !== true
      ) {
        continue;
      }
      if (Array.isArray(raw)) {
        if (raw.length === 0) {
          continue;
        }
        params = params.set(key, raw.join(','));
        continue;
      }
      params = params.set(key, String(raw));
    }
    return params;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers puros
// ─────────────────────────────────────────────────────────────────────────────

/** Parte un arreglo en lotes de `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) {
    return items.length > 0 ? [items] : [];
  }
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

/** Suma los informes de preview de todos los lotes en uno solo. */
export function mergePreviewResults(
  parts: readonly BulkEditPreviewResult[],
): BulkEditPreviewResult {
  return parts.reduce<BulkEditPreviewResult>(
    (acc, part) => ({
      total: acc.total + (part?.total ?? 0),
      ok: acc.ok + (part?.ok ?? 0),
      warnings: acc.warnings + (part?.warnings ?? 0),
      errors: acc.errors + (part?.errors ?? 0),
      ...sumPriceTierChanges(acc, part),
      items: [...acc.items, ...(part?.items ?? [])],
    }),
    { total: 0, ok: 0, warnings: 0, errors: 0, items: [] },
  );
}

/**
 * `price_tier_changes` solo viaja con la acción de tarifas: se suma cuando
 * algún lote lo trae y se omite en caso contrario.
 */
function sumPriceTierChanges(
  acc: { price_tier_changes?: number },
  part: { price_tier_changes?: number } | undefined,
): { price_tier_changes?: number } {
  if (
    acc.price_tier_changes === undefined &&
    part?.price_tier_changes === undefined
  ) {
    return {};
  }
  return {
    price_tier_changes:
      (acc.price_tier_changes ?? 0) + (part?.price_tier_changes ?? 0),
  };
}

/** `unconfirmed` solo aparece en el informe si algún lote lo trae. */
function sumUnconfirmed(
  acc: BulkEditResult,
  part: BulkEditResult | undefined,
): Pick<BulkEditResult, 'unconfirmed'> {
  if (acc.unconfirmed === undefined && part?.unconfirmed === undefined) {
    return {};
  }
  return { unconfirmed: (acc.unconfirmed ?? 0) + (part?.unconfirmed ?? 0) };
}

/**
 * Estados con los que el servidor rechaza el lote entero antes de tocar un
 * producto. Otros 4xx (408, 499…) los puede emitir un proxy cuando el backend
 * ya empezó a escribir, así que no se pueden afirmar.
 */
const REJECTED_BEFORE_WRITING_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 409, 422, 429,
]);

/**
 * `true` si el servidor rechazó el lote entero antes de tocar un producto. Sin
 * estado (red caída, timeout), 5xx u otro 4xx no se puede afirmar.
 */
function isRejectedBeforeWriting(err: unknown): boolean {
  const status =
    typeof err === 'object' && err !== null
      ? (err as { status?: unknown }).status
      : undefined;
  return (
    typeof status === 'number' && REJECTED_BEFORE_WRITING_STATUSES.has(status)
  );
}

/** Aviso de una fila cuyo lote no se envió porque la sesión terminó. */
export const BULK_APPLY_SESSION_ENDED_MESSAGE =
  'La sesión terminó antes de aplicar este lote: no se aplicó. Inicia sesión y vuelve a intentarlo';

/**
 * Lote que el interceptor de auth cortó sin respuesta (sesión terminada).
 *
 * Con valores absolutos el corte se trata como fallo llano: reintentar es
 * inofensivo. Con ajustes RELATIVOS las filas salen «sin confirmar», igual que
 * un lote caído: el interceptor también completa en vacío cuando falla el
 * REINTENTO tras renovar el token (409, 5xx, red caída), y ese reintento pudo
 * llegar al backend y escribir; decir «no se aplicó» invitaría a sumar el
 * ajuste dos veces.
 */
export function buildSessionEndedFallback(
  batch: readonly number[],
  changes: BulkEditableChanges,
  resolveName?: ProductNameResolver,
): BulkEditResult {
  if (hasRelativePriceAdjustments(changes)) {
    return buildUnconfirmedFallback(batch, resolveName);
  }
  return {
    total: batch.length,
    successful: 0,
    failed: batch.length,
    results: batch.map((id) => ({
      id,
      name: resolveName?.(id) ?? `Producto #${id}`,
      status: 'error',
      message: BULK_APPLY_SESSION_ENDED_MESSAGE,
    })),
  };
}

/** Aviso de una fila cuyo lote cayó llevando ajustes relativos de precio. */
export const BULK_APPLY_UNCONFIRMED_MESSAGE =
  'No se pudo confirmar si se aplicó; revisa los precios antes de reintentar';

/**
 * Lote de aplicación caído → todos sus ids en el informe, nunca perdidos.
 *
 * Con valores absolutos («Fijar», categorías, marca…) reintentar es inofensivo,
 * así que la fila sale `error` con el motivo. Con ajustes RELATIVOS no: el
 * backend escribe producto por producto y un timeout o 502 a mitad del lote
 * puede dejar parte ya ajustada; reintentar sumaría el ajuste otra vez. Por eso
 * esas filas salen `unknown` con un aviso propio, y no cuentan como fallidas.
 *
 * Excepción: un 400/401/403/404/409/422/429 es un rechazo del servidor ANTES
 * de escribir. El apply del backend envuelve cada producto en su propio
 * try/catch y devuelve su error en la fila, así que ese 4xx del lote entero
 * solo sale de la validación previa
 * (DTO, permisos, categoría archivada, «fijar y ajustar el mismo campo»…).
 * Ahí se muestra el motivo real como fallo llano.
 */
export function buildApplyFallback(
  batch: readonly number[],
  err: unknown,
  changes: BulkEditableChanges,
  resolveName?: ProductNameResolver,
): BulkEditResult {
  const nameOf = (id: number) => resolveName?.(id) ?? `Producto #${id}`;

  if (hasRelativePriceAdjustments(changes) && !isRejectedBeforeWriting(err)) {
    return buildUnconfirmedFallback(batch, resolveName);
  }

  const { errorCode, userMessage } = parseApiError(err);
  return {
    total: batch.length,
    successful: 0,
    failed: batch.length,
    results: batch.map((id) => ({
      id,
      name: nameOf(id),
      status: 'error',
      code: errorCode ?? undefined,
      message: userMessage,
    })),
  };
}

function hasRelativePriceAdjustments(changes: BulkEditableChanges): boolean {
  return Object.keys(changes.price_adjustments ?? {}).length > 0;
}

/** Todas las filas del lote como «sin confirmar»: no cuentan como fallidas. */
function buildUnconfirmedFallback(
  batch: readonly number[],
  resolveName?: ProductNameResolver,
): BulkEditResult {
  return {
    total: batch.length,
    successful: 0,
    failed: 0,
    unconfirmed: batch.length,
    results: batch.map((id) => ({
      id,
      name: resolveName?.(id) ?? `Producto #${id}`,
      status: 'unknown',
      message: BULK_APPLY_UNCONFIRMED_MESSAGE,
    })),
  };
}

/** Suma los informes de aplicación de todos los lotes en uno solo. */
export function mergeApplyResults(
  parts: readonly BulkEditResult[],
): BulkEditResult {
  return parts.reduce<BulkEditResult>(
    (acc, part) => ({
      total: acc.total + (part?.total ?? 0),
      successful: acc.successful + (part?.successful ?? 0),
      failed: acc.failed + (part?.failed ?? 0),
      ...sumUnconfirmed(acc, part),
      ...sumPriceTierChanges(acc, part),
      results: [...acc.results, ...(part?.results ?? [])],
    }),
    { total: 0, successful: 0, failed: 0, results: [] },
  );
}

/**
 * Suma los previews de archivado de todos los lotes en uno solo.
 *
 * Funciones propias y no genéricas compartidas con las de edición: los shapes se
 * PARECEN pero son contratos distintos (`BulkEditPreviewItem` lleva `changes[]`,
 * `BulkArchivePreviewItem` no). Generalizarlas obligaría a un tipo común que
 * ninguno de los dos DTO del backend declara, y ese tipo inventado sería el
 * primer sitio donde el espejo se desincronizaría.
 */
export function mergeArchivePreviewResults(
  parts: readonly BulkArchivePreviewResult[],
): BulkArchivePreviewResult {
  return parts.reduce<BulkArchivePreviewResult>(
    (acc, part) => ({
      total: acc.total + (part?.total ?? 0),
      ok: acc.ok + (part?.ok ?? 0),
      warnings: acc.warnings + (part?.warnings ?? 0),
      errors: acc.errors + (part?.errors ?? 0),
      items: [...acc.items, ...(part?.items ?? [])],
      // D.6 — las cifras del castigo también se agregan. Sin esto el modal
      // enseñaría el total del ÚLTIMO lote como si fuera el de la selección
      // entera, que es exactamente la clase de número equivocado que este plan
      // existe para eliminar.
      total_units_to_write_off:
        (acc.total_units_to_write_off ?? 0) + (part?.total_units_to_write_off ?? 0),
      total_value_to_write_off:
        (acc.total_value_to_write_off ?? 0) + (part?.total_value_to_write_off ?? 0),
      // OR entre lotes: basta que UNO tenga existencias para que la
      // confirmación sea obligatoria en toda la operación.
      requires_confirmation:
        (acc.requires_confirmation ?? false) ||
        (part?.requires_confirmation ?? false),
    }),
    {
      total: 0,
      ok: 0,
      warnings: 0,
      errors: 0,
      items: [],
      total_units_to_write_off: 0,
      total_value_to_write_off: 0,
      requires_confirmation: false,
    },
  );
}

/** Suma los informes de archivado de todos los lotes en uno solo. */
export function mergeArchiveResults(
  parts: readonly BulkArchiveResult[],
): BulkArchiveResult {
  return parts.reduce<BulkArchiveResult>(
    (acc, part) => ({
      total: acc.total + (part?.total ?? 0),
      successful: acc.successful + (part?.successful ?? 0),
      failed: acc.failed + (part?.failed ?? 0),
      results: [...acc.results, ...(part?.results ?? [])],
      written_off_units:
        (acc.written_off_units ?? 0) + (part?.written_off_units ?? 0),
      written_off_value:
        (acc.written_off_value ?? 0) + (part?.written_off_value ?? 0),
    }),
    {
      total: 0,
      successful: 0,
      failed: 0,
      results: [],
      written_off_units: 0,
      written_off_value: 0,
    },
  );
}
