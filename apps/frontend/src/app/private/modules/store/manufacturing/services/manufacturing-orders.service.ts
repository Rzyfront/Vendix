import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import {
  CompleteManufacturingOrderDto,
  CreateManufacturingOrderDto,
  ManufacturingOrder,
  ManufacturingOrderQuery,
  ManufacturingShortage,
  ProductionListOrder,
  ProductionListQuery,
  UpdateManufacturingOrderDto,
} from '../interfaces';
import {
  ApiResponse,
  PaginatedApiResponse,
  handleManufacturingError,
} from './manufacturing-api.util';
import { ProductionSessionService } from '../../restaurant-ops/production/services/production-session.service';
import type { ProductionOrder } from '../../restaurant-ops/production/interfaces/production-order.interface';

function listParams(query: ProductionListQuery): HttpParams {
  let params = new HttpParams();
  if (query.page != null) params = params.set('page', String(query.page));
  if (query.limit != null) params = params.set('limit', String(query.limit));
  if (query.status) params = params.set('status', query.status);
  if (query.product_id != null) {
    params = params.set('product_id', String(query.product_id));
  }
  if (query.plant_id != null) {
    params = params.set('plant_id', String(query.plant_id));
  }
  if (query.date_from) params = params.set('date_from', query.date_from);
  if (query.date_to) params = params.set('date_to', query.date_to);
  if (query.search) params = params.set('search', query.search);
  if (query.origin) params = params.set('origin', query.origin);
  return params;
}

/** Órdenes de producción de manufactura (`/store/manufacturing/orders`). */
@Injectable({ providedIn: 'root' })
export class ManufacturingOrdersService {
  private readonly apiUrl = environment.apiUrl;
  private readonly basePath = '/store/manufacturing/orders';
  private readonly http = inject(HttpClient);
  private readonly session = inject(ProductionSessionService);

  listPaginated(
    query: ManufacturingOrderQuery = {},
  ): Observable<PaginatedApiResponse<ManufacturingOrder>> {
    return this.http
      .get<PaginatedApiResponse<ManufacturingOrder>>(
        `${this.apiUrl}${this.basePath}`,
        { params: listParams(query) },
      )
      .pipe(catchError((e) => handleManufacturingError(e)));
  }

  /** QUI-1532: kitchen and plant orders in one list, each row with its `site`. */
  listAll(query: ProductionListQuery = {}): Observable<PaginatedApiResponse<ProductionListOrder>> {
    return this.http
      .get<PaginatedApiResponse<ProductionListOrder>>(`${this.apiUrl}${this.basePath}/all`, {
        params: listParams(query),
      })
      .pipe(catchError((e) => handleManufacturingError(e)));
  }

  getById(id: number): Observable<ManufacturingOrder> {
    return this.http
      .get<ApiResponse<ManufacturingOrder>>(`${this.apiUrl}${this.basePath}/${id}`)
      .pipe(
        map((res) => res.data),
        catchError((e) => handleManufacturingError(e, 'Orden no encontrada')),
      );
  }

  /**
   * QUI-1011 — batch record (documentación del lote) of one order as a PDF
   * blob. The backend leaves out the cost columns for users without access.
   */
  getBatchDocument(id: number): Observable<Blob> {
    return this.http
      .get(`${this.apiUrl}${this.basePath}/${id}/batch-document`, { responseType: 'blob' })
      .pipe(catchError((e) => handleManufacturingError(e, 'No se pudo generar el documento')));
  }

  create(dto: CreateManufacturingOrderDto): Observable<ManufacturingOrder> {
    return this.http
      .post<ApiResponse<ManufacturingOrder>>(`${this.apiUrl}${this.basePath}`, dto)
      .pipe(
        map((res) => res.data),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  update(
    id: number,
    dto: UpdateManufacturingOrderDto,
  ): Observable<ManufacturingOrder> {
    return this.http
      .patch<ApiResponse<ManufacturingOrder>>(
        `${this.apiUrl}${this.basePath}/${id}`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  release(id: number): Observable<ManufacturingOrder> {
    return this.transition(id, 'release');
  }

  start(id: number): Observable<ManufacturingOrder> {
    return this.transition(id, 'start');
  }

  cancel(id: number): Observable<ManufacturingOrder> {
    return this.transition(id, 'cancel');
  }

  /** S21: "Volver a iniciar" — a cancelled order of an active sale goes back to draft. */
  restart(id: number): Observable<ManufacturingOrder> {
    return this.http
      .post<ApiResponse<ManufacturingOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/restart`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  complete(
    id: number,
    dto: CompleteManufacturingOrderDto,
  ): Observable<ManufacturingOrder> {
    return this.http
      .post<ApiResponse<ManufacturingOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/complete`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        this.session.guard('plant'),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  /**
   * The sale a Planta order serves: sale note and sale lines (notes, add-ons).
   * Works in a manufacturing-only store (no restaurant endpoint needed).
   */
  getSaleDetail(id: number): Observable<Pick<ProductionOrder, 'sale_order' | 'order_lines'>> {
    return this.http
      .get<ApiResponse<Pick<ProductionOrder, 'sale_order' | 'order_lines'>>>(
        `${this.apiUrl}${this.basePath}/${id}/sale-detail`,
      )
      .pipe(
        map((res) => res.data),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  getShortages(id: number): Observable<ManufacturingShortage[]> {
    return this.http
      .get<ApiResponse<ManufacturingShortage[]>>(
        `${this.apiUrl}${this.basePath}/${id}/shortages`,
      )
      .pipe(
        map((res) => res.data ?? []),
        catchError((e) => handleManufacturingError(e)),
      );
  }

  private transition(
    id: number,
    action: 'release' | 'start' | 'cancel',
  ): Observable<ManufacturingOrder> {
    return this.http
      .post<ApiResponse<ManufacturingOrder>>(
        `${this.apiUrl}${this.basePath}/${id}/${action}`,
        {},
      )
      .pipe(
        map((res) => res.data),
        // Only `start` meets the session rule; release/cancel never answer it.
        this.session.guard('plant'),
        catchError((e) => handleManufacturingError(e)),
      );
  }
}
