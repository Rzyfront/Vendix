import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { UndeliveredReturn } from '../interfaces/undelivered-return.interface';

/** QUI-1383 — entregas parciales de órdenes facturadas que faltan por resolver. */
@Injectable({ providedIn: 'root' })
export class UndeliveredReturnsService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/undelivered-returns`;

  list(params: { order_id: number } | { route_id: number }): Observable<UndeliveredReturn[]> {
    return this.http
      .get<{ data: UndeliveredReturn[] }>(this.url, { params: { ...params } })
      .pipe(map((response) => response.data ?? []));
  }

  decide(id: number, decision: 'replacement' | 'later'): Observable<unknown> {
    return this.http.post(`${this.url}/${id}/decision`, { decision });
  }
}
