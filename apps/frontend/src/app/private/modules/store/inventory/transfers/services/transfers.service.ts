import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map, shareReplay, tap } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  StoreScopedCache,
  activeStoreId,
} from '../../../../../../core/utils/store-scoped-cache';
import {
  StockTransfer,
  TransferQuery,
  TransferStats,
  CreateTransferRequest,
  ReceiveTransferRequest,
  TransferableProduct,
} from '../interfaces';
import type { TransferShortageRequest } from '../advanced/transfer-shortage';

/**
 * Stats cards cache, one entry per store and emptied on every store switch
 * (QUI-1021): the backend resolves the store from the session, so the URL
 * alone does not say whose stats a response holds.
 */
const transferStatsCache = new StoreScopedCache<TransferStats>(30_000);

@Injectable({
  providedIn: 'root',
})
export class TransfersService {
  private readonly apiUrl = `${environment.apiUrl}/store/stock-transfers`;
  private readonly authFacade = inject(AuthFacade);

  constructor(private http: HttpClient) {}

  getAll(query: TransferQuery = {}): Observable<StockTransfer[]> {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        params.append(key, value.toString());
      }
    });
    const url = `${this.apiUrl}?${params.toString()}`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => throwError(() => error)),
    );
  }

  getStats(): Observable<TransferStats> {
    const storeId = activeStoreId(this.authFacade);
    const cached = transferStatsCache.get(storeId);
    if (cached) {
      return cached;
    }
    const observable$ = this.http.get<any>(`${this.apiUrl}/stats`).pipe(
      map((r) => r.data || r),
      shareReplay({ bufferSize: 1, refCount: false }),
      tap(() => transferStatsCache.touch(storeId)),
      catchError((error) => {
        transferStatsCache.delete(storeId);
        return throwError(() => error);
      }),
    );
    transferStatsCache.set(storeId, observable$);
    return observable$;
  }

  getById(id: number): Observable<StockTransfer> {
    return this.http.get<any>(`${this.apiUrl}/${id}`).pipe(
      map((r) => r.data || r),
      catchError((error) => throwError(() => error)),
    );
  }

  create(dto: CreateTransferRequest): Observable<StockTransfer> {
    return this.http.post<any>(this.apiUrl, dto).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  createAndComplete(dto: CreateTransferRequest): Observable<StockTransfer> {
    return this.http.post<any>(`${this.apiUrl}/complete`, dto).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  update(id: number, dto: Partial<CreateTransferRequest>): Observable<StockTransfer> {
    return this.http.patch<any>(`${this.apiUrl}/${id}`, dto).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  approve(id: number): Observable<StockTransfer> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/approve`, {}).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  /** Recepción con conteos y, si faltó algo, qué pasa con ello (QUI-1452). */
  receive(id: number, body: ReceiveTransferRequest): Observable<StockTransfer> {
    return this.http.post<any>(`${this.apiUrl}/${id}/receive`, body).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  /** Despacho con conteo de salida por línea (D3). */
  dispatch(
    id: number,
    body: {
      items?: Array<{ id: number; quantity_dispatched: number; batch_id?: number }>;
      notes?: string;
    } = {},
  ): Observable<StockTransfer> {
    return this.http.post<any>(`${this.apiUrl}/${id}/dispatch`, body).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  /** Decidir qué pasa con lo que falta, reenviarlo o registrar que llegó. */
  shortage(id: number, request: TransferShortageRequest): Observable<StockTransfer> {
    return this.http.post<any>(`${this.apiUrl}/${id}/${request.path}`, request.body).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  cancel(id: number): Observable<StockTransfer> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/cancel`, {}).pipe(
      map((r) => r.data || r),
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  delete(id: number): Observable<void> {
    return this.http.delete<void>(`${this.apiUrl}/${id}`).pipe(
      tap(() => this.invalidateCache()),
      catchError((error) => throwError(() => error)),
    );
  }

  searchTransferableProducts(
    search: string,
    fromLocationId: number,
    toLocationId: number,
    limit = 10,
  ): Observable<TransferableProduct[]> {
    const params = new URLSearchParams({
      search,
      from_location_id: fromLocationId.toString(),
      to_location_id: toLocationId.toString(),
      limit: limit.toString(),
    });
    return this.http.get<any>(`${this.apiUrl}/search-products?${params.toString()}`).pipe(
      map((r) => r.data || r),
      catchError((error) => throwError(() => error)),
    );
  }

  invalidateCache(): void {
    transferStatsCache.clear();
  }
}
