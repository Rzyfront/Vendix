import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export interface ChannelConfig {
  /** Main switch: off, no store sends anything. */
  enabled: boolean;
  /** Owners and administrators can ask about their store in the chat. */
  assistant_enabled: boolean;
  /** They can also approve changes in the chat. */
  approvals_enabled: boolean;
  /** It has everything Meta asks for to send and receive. */
  configured: boolean;
  app_id: string | null;
  waba_id: string | null;
  phone_number_id: string | null;
  display_phone_number: string | null;
  graph_version: string;
  default_monthly_limit: number;
  price_per_message: number;
  app_secret_masked: string | null;
  verify_token_masked: string | null;
  access_token_masked: string | null;
}

export interface ChannelConfigChanges {
  enabled?: boolean;
  assistant_enabled?: boolean;
  approvals_enabled?: boolean;
  app_id?: string;
  app_secret?: string;
  verify_token?: string;
  access_token?: string;
  waba_id?: string;
  phone_number_id?: string;
  display_phone_number?: string;
  graph_version?: string;
  default_monthly_limit?: number;
  price_per_message?: number;
}

export interface ChannelTemplate {
  key: string;
  name: string;
  body: string;
  status: string;
  category: string | null;
  rejection_reason: string | null;
  /** Approved, and Meta did not turn it into advertising. */
  sendable: boolean;
}

export interface ChannelStore {
  store_id: number;
  name: string;
  /** Two organizations can have stores with the same name. */
  organization_name: string;
  /** The store turned on its notices. */
  enabled: boolean;
  /** The store turned on Vex by WhatsApp. */
  assistant_enabled: boolean;
  /** Vendix turned it off for this store. */
  blocked: boolean;
  /** `null`: the general limit. */
  monthly_limit: number | null;
  effective_limit: number;
  messages: number;
  cost_usd: number;
}

export interface ChannelStorePage {
  stores: ChannelStore[];
  total: number;
}

/** QUI-1380 · The WhatsApp number of Vendix, managed only by the super admin. */
@Injectable({ providedIn: 'root' })
export class VendixWhatsappAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/vendix-whatsapp`;

  /** Address that Meta calls for this number; the one of the stores is another. */
  readonly webhookUrl = `${environment.apiUrl}/public/meta/vendix-whatsapp/webhook`;

  config(): Observable<ChannelConfig> {
    return this.data(this.http.get<{ data: ChannelConfig }>(`${this.url}/config`));
  }

  updateConfig(changes: ChannelConfigChanges): Observable<ChannelConfig> {
    return this.data(this.http.patch<{ data: ChannelConfig }>(`${this.url}/config`, changes));
  }

  templates(): Observable<ChannelTemplate[]> {
    return this.data(this.http.get<{ data: ChannelTemplate[] }>(`${this.url}/templates`));
  }

  syncTemplates(): Observable<ChannelTemplate[]> {
    return this.data(this.http.post<{ data: ChannelTemplate[] }>(`${this.url}/templates/sync`, {}));
  }

  submitTemplates(): Observable<ChannelTemplate[]> {
    return this.data(this.http.post<{ data: ChannelTemplate[] }>(`${this.url}/templates/submit`, {}));
  }

  stores(page: number, limit: number, search: string): Observable<ChannelStorePage> {
    return this.http
      .get<{ data: ChannelStore[]; meta?: { total?: number } }>(`${this.url}/stores`, {
        params: { page, limit, ...(search ? { search } : {}) },
      })
      .pipe(map(({ data, meta }) => ({ stores: data, total: meta?.total ?? data.length })));
  }

  updateStore(store_id: number, change: { blocked?: boolean; monthly_limit?: number | null }): Observable<unknown> {
    return this.http.patch(`${this.url}/stores/${store_id}`, change);
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
