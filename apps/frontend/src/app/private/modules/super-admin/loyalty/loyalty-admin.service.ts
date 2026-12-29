import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../environments/environment';

export interface LoyaltyPlatform {
  /** Main switch: off wins over everything else. */
  enabled: boolean;
  /** Any store may use it; otherwise only the allowed ones. */
  all_stores: boolean;
  google: boolean;
}

export interface LoyaltyStore {
  store_id: number;
  name: string;
  /** Two organizations can have stores with the same name. */
  organization_name: string;
  /** The store turned it on. */
  enabled: boolean;
  /** Vendix lets this store use it. */
  allowed: boolean;
}

/** QUI-1492 · Switches of the loyalty card: the main one and the one of each store. */
@Injectable({ providedIn: 'root' })
export class LoyaltyAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/loyalty`;

  platform(): Observable<LoyaltyPlatform> {
    return this.http
      .get<{ data: LoyaltyPlatform }>(`${this.url}/config`)
      .pipe(map(({ data }) => data));
  }

  update(patch: Partial<LoyaltyPlatform>): Observable<unknown> {
    return this.http.patch(`${this.url}/config`, patch);
  }

  stores(page: number, limit: number, search: string): Observable<{ stores: LoyaltyStore[]; total: number }> {
    return this.http
      .get<{ data: LoyaltyStore[]; meta?: { total?: number } }>(`${this.url}/stores`, {
        params: { page, limit, ...(search ? { search } : {}) },
      })
      .pipe(map(({ data, meta }) => ({ stores: data, total: meta?.total ?? data.length })));
  }

  setAllowed(store_id: number, allowed: boolean): Observable<unknown> {
    return this.http.patch(`${this.url}/stores/${store_id}`, { allowed });
  }
}
