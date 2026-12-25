import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export interface McpStore {
  store_id: number;
  name: string;
  /** Two organizations can have stores with the same name. */
  organization_name: string;
  /** The store turned it on. */
  enabled: boolean;
  /** Vendix turned it off for this store. */
  blocked: boolean;
}

/** QUI-1385 · Main switch of the outside AI connections, and the one of each store. */
@Injectable({ providedIn: 'root' })
export class McpAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/mcp`;

  enabled(): Observable<boolean> {
    return this.http
      .get<{ data: { enabled: boolean } }>(`${this.url}/config`)
      .pipe(map(({ data }) => data.enabled));
  }

  setEnabled(enabled: boolean): Observable<unknown> {
    return this.http.patch(`${this.url}/config`, { enabled });
  }

  stores(page: number, limit: number, search: string): Observable<{ stores: McpStore[]; total: number }> {
    return this.http
      .get<{ data: McpStore[]; meta?: { total?: number } }>(`${this.url}/stores`, {
        params: { page, limit, ...(search ? { search } : {}) },
      })
      .pipe(map(({ data, meta }) => ({ stores: data, total: meta?.total ?? data.length })));
  }

  setBlocked(store_id: number, blocked: boolean): Observable<unknown> {
    return this.http.patch(`${this.url}/stores/${store_id}`, { blocked });
  }
}
