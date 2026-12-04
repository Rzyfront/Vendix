import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import {
  TaxCategory,
  TaxCategoryQuery,
  CreateTaxCategoryDto,
  UpdateTaxCategoryDto,
  TaxCategoryStats,
} from '../interfaces';
import { toApiErrorView } from '../../../../../core/utils/api-error-view';
import { TaxRequestError } from './tax-request-error';
import { TAXES_API_CONFIG } from './taxes-api.token';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: any;
}

/**
 * Envelope real de `ResponseService.paginated()`: `meta` es PLANO
 * (`{ total, page, limit, totalPages, ... }`), no `meta.pagination`.
 */
interface PaginatedApiResponse<T> {
  success: boolean;
  data: T[];
  message?: string;
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages?: number;
  };
}

/**
 * Servicio store-scoped para categorías de impuesto (IVA, INC, exentos...).
 *
 * Espejo de `PriceTiersService` sin caché (prohibida para este módulo):
 * cada lectura pega al backend.
 *
 * Base URL = `environment.apiUrl + '/store/taxes'`
 * (`@Controller('store/taxes')` en el backend).
 *
 * Nota de contrato: `TaxCategoryQueryDto` del backend NO acepta `is_active`
 * (el filtro de estado no existe en `tax_categories`), así que el query solo
 * lleva `page/limit/search`.
 */
@Injectable({ providedIn: 'root' })
export class TaxesService {
  private readonly apiUrl = environment.apiUrl;
  /** `store/taxes` by default; the organization panel provides its own (F6). */
  private readonly basePath = inject(TAXES_API_CONFIG).basePath;
  private http = inject(HttpClient);

  /** Lista paginada con envelope completo (la usa la página admin). */
  listPaginated(
    query: TaxCategoryQuery = {},
  ): Observable<PaginatedApiResponse<TaxCategory>> {
    let params = new HttpParams();
    if (query.page != null) params = params.set('page', String(query.page));
    if (query.limit != null) params = params.set('limit', String(query.limit));
    if (query.search) params = params.set('search', query.search);
    if (query.status) params = params.set('status', query.status);
    if (query.store_id != null) params = params.set('store_id', String(query.store_id));

    return this.http
      .get<PaginatedApiResponse<TaxCategory>>(
        `${this.apiUrl}${this.basePath}`,
        { params },
      )
      .pipe(catchError(this.handleError));
  }

  /** Lista plana (selectores y consumidores sin paginación). */
  list(query: TaxCategoryQuery = {}): Observable<TaxCategory[]> {
    return this.listPaginated(query).pipe(map((res) => res.data || []));
  }

  /** KPIs de todas las categorías de la tienda (no solo la página actual). */
  getStats(storeId?: number): Observable<TaxCategoryStats> {
    // F6: under fiscal_scope STORE the organization reads one store's KPIs.
    const params = storeId != null ? new HttpParams().set('store_id', String(storeId)) : undefined;
    return this.http
      .get<ApiResponse<TaxCategoryStats>>(`${this.apiUrl}${this.basePath}/stats`, { params })
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  getById(id: number): Observable<TaxCategory> {
    return this.http
      .get<ApiResponse<TaxCategory>>(`${this.apiUrl}${this.basePath}/${id}`)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  create(dto: CreateTaxCategoryDto): Observable<TaxCategory> {
    return this.http
      .post<ApiResponse<TaxCategory>>(`${this.apiUrl}${this.basePath}`, dto)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  update(id: number, dto: UpdateTaxCategoryDto): Observable<TaxCategory> {
    return this.http
      .patch<ApiResponse<TaxCategory>>(
        `${this.apiUrl}${this.basePath}/${id}`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** «Archivar»: el backend marca la categoría como archivada, no la borra. */
  remove(id: number): Observable<void> {
    return this.http
      .delete<void>(`${this.apiUrl}${this.basePath}/${id}`)
      .pipe(catchError(this.handleError));
  }

  /** Devuelve una categoría archivada al catálogo activo (FQ5 RQ5.8). */
  restore(id: number): Observable<TaxCategory> {
    return this.http
      .post<ApiResponse<TaxCategory>>(
        `${this.apiUrl}${this.basePath}/${id}/restore`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * Crea de una vez los impuestos estándar colombianos de la tienda
   * (`POST /store/taxes/seed-default`, permiso `store:taxes:create`).
   */
  seedDefault(force = false, storeId?: number | null): Observable<unknown> {
    return this.http
      .post<ApiResponse<unknown>>(`${this.apiUrl}${this.basePath}/seed-default`, {
        force,
        ...(storeId != null ? { store_id: storeId } : {}),
      })
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  private handleError(error: any): Observable<never> {
    // eslint-disable-next-line no-console
    console.error('TaxesService Error:', error);
    // FQ2 (RQ2.3): el 4xx real del backend se entrega con su mensaje y acción.
    const status = error?.status;
    const fallback =
      status === 401
        ? 'No autorizado'
        : status === 403
          ? 'No tienes permisos suficientes'
          : status === 404
            ? 'Impuesto no encontrado'
            : 'Error al procesar la solicitud';
    return throwError(() => new TaxRequestError(toApiErrorView(error, fallback)));
  }
}
