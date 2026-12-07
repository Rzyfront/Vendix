import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  CollectionActivitiesResponse,
  CollectionActivity,
  CreateCollectionActivityDto,
} from '../interfaces/cartera.interface';

export type CarteraScope = 'store' | 'organization';

/**
 * QUI-1113 — Gestiones de cobro de una cuenta por cobrar. Mismo contrato en la
 * tienda y en la organización (esta última con `?store_id` opcional).
 */
@Injectable({ providedIn: 'root' })
export class CollectionActivitiesService {
  private http = inject(HttpClient);

  private url(scope: CarteraScope, id: number): string {
    return `${environment.apiUrl}/${scope}/accounts-receivable/${id}/collection-activities`;
  }

  private params(storeId?: string | null): HttpParams {
    return storeId ? new HttpParams().set('store_id', storeId) : new HttpParams();
  }

  list(scope: CarteraScope, id: number, storeId?: string | null): Observable<{ data: CollectionActivitiesResponse }> {
    return this.http.get<{ data: CollectionActivitiesResponse }>(this.url(scope, id), {
      params: this.params(storeId),
    });
  }

  create(
    scope: CarteraScope,
    id: number,
    dto: CreateCollectionActivityDto,
    storeId?: string | null,
  ): Observable<{ data: CollectionActivity }> {
    return this.http.post<{ data: CollectionActivity }>(this.url(scope, id), dto, {
      params: this.params(storeId),
    });
  }
}
