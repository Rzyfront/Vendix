import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { EMPTY, Observable, throwError } from 'rxjs';
import { catchError, expand, map, reduce, tap } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import type { ProductionApiScope } from './production-sse.service';
import {
  ProductionOrder,
  CreateProductionOrderDto,
  CompleteProductionOrderDto,
  ProductionOrderQuery,
  ProductionOrderStats,
  ProductionOrderStatus,
  ProductionDayResponse,
  ProductionDaySupplies,
  ProductionSaleMoveResult,
} from '../interfaces';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { productionStatusVariant } from '../../../../../../shared/utils/status-tone.util';
import { ProductionClockService } from './production-clock.service';
import { ProductionSessionService } from './production-session.service';
import {
  PRODUCTION_DAY_MAX_LIMIT,
  PRODUCTION_DAY_PAGE_SIZE,
  mergeDayPage,
  sortDayCards,
} from '../utils/production-day-pager';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: any;
}

interface PaginatedApiResponse<T> {
  success: boolean;
  data: T[];
  message?: string;
  /** Plano, como lo entrega `ResponseService.paginated`. */
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages?: number;
  };
}

/**
 * QUI-1013 — a Planta production session belongs to one plant: the day list and
 * its supplies are read for that plant only. The restaurant has no plants.
 */
function withPlantParam(
  params: HttpParams,
  scope: ProductionApiScope,
  plantId?: number | null,
): HttpParams {
  return scope === 'manufacturing' && plantId != null
    ? params.set('plant_id', String(plantId))
    : params;
}

/**
 * Store-scoped service for the Production Orders domain (Restaurant Suite
 * — Fase C). Mirrors the controller in
 * `apps/backend/src/domains/store/production/`.
 *
 * The service is `providedIn: 'root'` so it can be consumed by the
 * production admin module AND by future phases (D — fire-to-kitchen, F —
 * KDS) that may want to peek at production state.
 */
@Injectable({ providedIn: 'root' })
export class ProductionOrdersService {
  private readonly apiUrl = environment.apiUrl;
  private readonly basePath = '/store/production-orders';
  private http = inject(HttpClient);
  private clock = inject(ProductionClockService);
  private session = inject(ProductionSessionService);

  listPaginated(
    query: ProductionOrderQuery = {},
  ): Observable<PaginatedApiResponse<ProductionOrder>> {
    let params = new HttpParams();
    if (query.page != null) params = params.set('page', String(query.page));
    if (query.limit != null) params = params.set('limit', String(query.limit));
    if (query.search) params = params.set('search', query.search);
    if (query.status) params = params.set('status', query.status);
    if (query.product_id != null) {
      params = params.set('product_id', String(query.product_id));
    }
    if (query.recipe_id != null) {
      params = params.set('recipe_id', String(query.recipe_id));
    }
    if (query.order_id != null) {
      params = params.set('order_id', String(query.order_id));
    }
    if (query.sort_by) params = params.set('sort_by', query.sort_by);
    if (query.sort_order) params = params.set('sort_order', query.sort_order);

    return this.http
      .get<PaginatedApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}`,
        { params },
      )
      .pipe(catchError(this.handleError));
  }

  getById(id: number): Observable<ProductionOrder> {
    return this.http
      .get<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}/${id}`,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  getStats(): Observable<ProductionOrderStats> {
    return this.http
      .get<ApiResponse<ProductionOrderStats>>(
        `${this.apiUrl}${this.basePath}/stats`,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * T14: production list of one day (YYYY-MM-DD in the store timezone).
   * Planta reads it through its own controller (`manufacturing` scope).
   * S20: one page (`limit` + `cursor`); the response carries `next_cursor`.
   * S25: the response's `server_now` updates the shared stopwatch clock.
   */
  getDay(
    date: string,
    scope: ProductionApiScope = 'restaurant',
    page?: { limit?: number; cursor?: string | null },
    plantId?: number | null,
  ): Observable<ProductionDayResponse> {
    let params = new HttpParams().set('date', date);
    if (page?.limit != null) params = params.set('limit', String(page.limit));
    if (page?.cursor) params = params.set('cursor', page.cursor);
    params = withPlantParam(params, scope, plantId);
    const base = scope === 'manufacturing' ? '/store/manufacturing/orders' : this.basePath;
    return this.http
      .get<ApiResponse<ProductionDayResponse>>(
        `${this.apiUrl}${base}/day`,
        { params },
      )
      .pipe(
        map((res) => res.data),
        tap((day) => this.clock.sync(day.server_now)),
        catchError(this.handleError),
      );
  }

  /**
   * Supplies planned vs consumed by the orders of the day (same orders as the
   * day list, canceled excluded). Quantities only; Planta reads its own twin.
   */
  getDaySupplies(
    date: string,
    scope: ProductionApiScope = 'restaurant',
    plantId?: number | null,
  ): Observable<ProductionDaySupplies> {
    const base = scope === 'manufacturing' ? '/store/manufacturing/orders' : this.basePath;
    return this.http
      .get<ApiResponse<ProductionDaySupplies>>(`${this.apiUrl}${base}/day/supplies`, {
        params: withPlantParam(new HttpParams().set('date', date), scope, plantId),
      })
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** One page of the day at the standard page size (`limit=100`). */
  getDayPage(
    date: string,
    scope: ProductionApiScope,
    cursor: string | null,
    plantId?: number | null,
  ): Observable<ProductionDayResponse> {
    return this.getDay(date, scope, { limit: PRODUCTION_DAY_PAGE_SIZE, cursor }, plantId);
  }

  /**
   * The whole day: follows `next_cursor` until it is `null` and merges the
   * pages by card `key`. For screens that need every order at once (Producción
   * activa: the timeline must show every in-progress order). Pages use the
   * server maximum (500), so a normal day is still one request, as before
   * pagination. Unsubscribing cancels the page in flight.
   */
  getDayAllPages(
    date: string,
    scope: ProductionApiScope = 'restaurant',
    plantId?: number | null,
  ): Observable<ProductionDayResponse> {
    const page = (cursor: string | null) =>
      this.getDay(date, scope, { limit: PRODUCTION_DAY_MAX_LIMIT, cursor }, plantId);
    return page(null).pipe(
      expand((res) => (res.next_cursor ? page(res.next_cursor) : EMPTY)),
      reduce<ProductionDayResponse, ProductionDayResponse | null>(
        (acc, page) => (acc ? mergeDayPage(acc, page) : { ...page, cards: sortDayCards(page.cards) }),
        null,
      ),
      map((res) => res as ProductionDayResponse),
    );
  }

  create(dto: CreateProductionOrderDto): Observable<ProductionOrder> {
    return this.http
      .post<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  start(id: number): Observable<ProductionOrder> {
    return this.http
      .post<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/start`,
        {},
      )
      .pipe(
        map((res) => res.data),
        this.session.guard(),
        catchError(this.handleError),
      );
  }

  complete(
    id: number,
    dto: CompleteProductionOrderDto,
  ): Observable<ProductionOrder> {
    return this.http
      .post<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/complete`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        this.session.guard(),
        catchError(this.handleError),
      );
  }

  cancel(id: number): Observable<ProductionOrder> {
    return this.http
      .post<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/cancel`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** S21: "Volver a iniciar" — a cancelled order of an active sale goes back to draft. */
  restart(id: number): Observable<ProductionOrder> {
    return this.http
      .post<ApiResponse<ProductionOrder>>(`${this.apiUrl}${this.basePath}/${id}/restart`, {})
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** "Producto · Variante" when the order makes a variant (S19). */
  static displayName(productName: string, variantName?: string | null): string {
    return variantName ? `${productName} · ${variantName}` : productName;
  }

  /** QUI-1002: per-order estimated minutes override (null clears it). */
  updateEstimatedMinutes(
    id: number,
    minutes: number | null,
  ): Observable<ProductionOrder> {
    return this.http
      .patch<ApiResponse<ProductionOrder>>(
        `${this.apiUrl}${this.basePath}/${id}`,
        { estimated_minutes: minutes },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1002: starts every `draft` order of one sale card. */
  startSale(orderId: number): Observable<ProductionSaleMoveResult> {
    return this.http
      .post<ApiResponse<ProductionSaleMoveResult>>(
        `${this.apiUrl}${this.basePath}/sale/${orderId}/start`,
        {},
      )
      .pipe(
        map((res) => res.data),
        this.session.guard(),
        catchError(this.handleError),
      );
  }

  /** QUI-1002: finishes every `in_progress` order of one sale card. */
  completeSale(orderId: number): Observable<ProductionSaleMoveResult> {
    return this.http
      .post<ApiResponse<ProductionSaleMoveResult>>(
        `${this.apiUrl}${this.basePath}/sale/${orderId}/complete`,
        {},
      )
      .pipe(
        map((res) => res.data),
        this.session.guard(),
        catchError(this.handleError),
      );
  }

  private handleError = (error: any): Observable<never> => {
    // eslint-disable-next-line no-console
    console.error('ProductionOrdersService Error:', error);
    let message = 'Error al procesar la solicitud';
    const apiMessage = error?.error?.message;
    if (apiMessage) {
      message =
        typeof apiMessage === 'string'
          ? apiMessage
          : Array.isArray(apiMessage)
            ? apiMessage.join(', ')
            : message;
    } else if (error?.status === 401) {
      message = 'No autorizado';
    } else if (error?.status === 403) {
      message = 'No tienes permisos suficientes';
    } else if (error?.status === 404) {
      message = 'Orden de producción no encontrada';
    } else if (error?.status === 409) {
      message =
        typeof error?.error?.message === 'string'
          ? error.error.message
          : 'Conflicto: la orden ya cambió de estado';
    } else if (error?.status === 422) {
      message =
        typeof error?.error?.message === 'string'
          ? error.error.message
          : 'Operación no permitida';
    } else if (typeof error?.status === 'number' && error.status >= 500) {
      message = 'Error del servidor. Inténtalo más tarde';
    }
    return throwError(() => message);
  };

  /** Helper used by list/UI to map a status code to a Spanish label. */
  static statusLabel(status: ProductionOrderStatus): string {
    switch (status) {
      case 'draft':
        return 'En espera';
      case 'in_progress':
        return 'En producción';
      case 'completed':
        return 'Finalizada';
      case 'cancelled':
        return 'Cancelada';
      case 'partially_completed':
        return 'Parcialmente finalizada';
    }
  }

  /** Same as `statusLabel` but tolerant to statuses the restaurant flow does not know. */
  static statusLabelSafe(status: string): string {
    switch (status) {
      case 'draft':
      case 'in_progress':
      case 'completed':
      case 'cancelled':
        return ProductionOrdersService.statusLabel(status);
      case 'released':
        return 'Liberada';
      case 'partially_completed':
        return 'Parcialmente finalizada';
      default:
        return status;
    }
  }

  /**
   * Badge variant by status, from the platform-wide state scale (QUI-1014):
   * en espera neutro, en producción ámbar (como «En preparación» del KDS),
   * finalizada verde, cancelada roja.
   */
  static statusBadgeVariant(status: string): BadgeVariant {
    return productionStatusVariant(status);
  }
}
