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
  /** Vendix silences this notice in every store. */
  mute_reward_ready: boolean;
  mute_reward_expiring: boolean;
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

/** How the card is doing across Vendix. */
export interface LoyaltyHealth {
  /** Paid more than 10 minutes ago and still without stamps. */
  late_sales: number;
  unbalanced_cards: number;
  /** `null`: Google Wallet is off. */
  google: { waiting: number; stuck: number; limited: number } | null;
}

/** A Google Wallet issuer account. The key goes in and never comes back. */
export interface LoyaltyIssuer {
  id: number;
  label: string;
  issuer_id: string | null;
  service_account_email: string | null;
  status: 'draft' | 'testing' | 'active' | 'disabled' | 'revoked';
  /** `YYYY-MM-DD`, when Google gave the key an end date. */
  expires_on: string | null;
  days_left: number | null;
  last_check_at: string | null;
  last_error: string | null;
  /** Empty: the one Vendix uses for organizations without their own. */
  organization: { id: number; name: string } | null;
}

export interface LoyaltyIssuerInput {
  label: string;
  expires_on: string | null;
  /** Text of the JSON file that Google gives. */
  service_account_secret?: string;
  /** On edit, only to correct it. */
  issuer_id?: string;
  /** Only on create. */
  organization_id?: number | null;
}

/** QUI-1492 · Switches of the loyalty card and the Google Wallet issuers. */
@Injectable({ providedIn: 'root' })
export class LoyaltyAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/loyalty`;

  platform(): Observable<LoyaltyPlatform> {
    return this.http
      .get<{ data: LoyaltyPlatform }>(`${this.url}/config`)
      .pipe(map(({ data }) => data));
  }

  /** `null`: the card is off and there is nothing to check. */
  health(): Observable<LoyaltyHealth | null> {
    return this.http
      .get<{ data?: LoyaltyHealth | null }>(`${this.url}/health`)
      .pipe(map(({ data }) => data ?? null));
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

  issuers(): Observable<LoyaltyIssuer[]> {
    return this.http
      .get<{ data: LoyaltyIssuer[] }>(`${this.url}/issuers`)
      .pipe(map(({ data }) => data));
  }

  saveIssuer(id: number | null, input: LoyaltyIssuerInput): Observable<unknown> {
    return id === null
      ? this.http.post(`${this.url}/issuers`, input)
      : this.http.patch(`${this.url}/issuers/${id}`, input);
  }

  /** `signature`: only the key was tested; `connection`: Google also answered. */
  testIssuer(id: number): Observable<'signature' | 'connection'> {
    return this.http
      .post<{ data: { scope: 'signature' | 'connection' } }>(`${this.url}/issuers/${id}/test`, {})
      .pipe(map(({ data }) => data.scope));
  }

  turnIssuer(id: number, on: boolean): Observable<unknown> {
    return this.http.post(`${this.url}/issuers/${id}/${on ? 'activate' : 'deactivate'}`, {});
  }
}
