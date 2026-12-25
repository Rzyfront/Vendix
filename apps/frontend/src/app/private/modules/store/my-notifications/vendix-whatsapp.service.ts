import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../environments/environment';

export interface MyWhatsappNotice {
  key: string;
  label: string;
  description: string;
  enabled: boolean;
  /** Also during the hours without messages. */
  always: boolean;
  /** The store turns it on, not the person (cash close). */
  chosen_by_store: boolean;
}

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

export interface MyWhatsappView {
  /** `chat`: this person can talk to Vex about this store by WhatsApp. */
  store: { available: boolean; enabled: boolean; chat: boolean };
  link: { phone_ending: string; connected_at: string; opted_out: boolean; quiet_hours: QuietHours } | null;
  /** Phone that sent the code and waits for «Sí, es mío». */
  pending: { id: number; phone_ending: string; expires_at: string } | null;
  /** A code was generated and no phone has sent it yet; `expires_in` in seconds. */
  waiting: { expires_in: number } | null;
  consent: { version: string; text: string };
  notices: MyWhatsappNotice[];
}

export interface WhatsappLinkCode {
  code: string;
  expires_at: string;
  whatsapp_number: string | null;
  whatsapp_url: string;
}

export interface StoreWhatsappView {
  /** Vendix offers the channel to this store. */
  available: boolean;
  /** «Avisos por WhatsApp». Each switch goes on its own. */
  enabled: boolean;
  blocked: boolean;
  /** «Vex por WhatsApp»: owners and administrators ask about the store in the chat. */
  assistant_available: boolean;
  assistant_enabled: boolean;
  /** They can also approve changes in the chat. */
  approvals_available: boolean;
  approvals_enabled: boolean;
  usage: { period_start: string; messages: number; monthly_limit: number; limit_reached: boolean };
}

export interface ConnectedPerson {
  user_id: number;
  name: string;
  phone_ending: string;
  connected_at: string;
  opted_out: boolean;
}

/** QUI-1380 · WhatsApp of Vendix for the staff: my phone, and the switch of the store. */
@Injectable({ providedIn: 'root' })
export class VendixWhatsappService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/vendix-whatsapp`;

  mine(): Observable<MyWhatsappView> {
    return this.data(this.http.get<{ data: MyWhatsappView }>(this.url));
  }

  start(password: string, consent_version: string): Observable<WhatsappLinkCode> {
    return this.data(
      this.http.post<{ data: WhatsappLinkCode }>(`${this.url}/link`, { password, consent: true, consent_version }),
    );
  }

  confirm(id: number): Observable<MyWhatsappView> {
    return this.data(this.http.post<{ data: MyWhatsappView }>(`${this.url}/link/${id}/confirm`, {}));
  }

  cancel(): Observable<MyWhatsappView> {
    return this.data(this.http.delete<{ data: MyWhatsappView }>(`${this.url}/link/pending`));
  }

  unlink(): Observable<MyWhatsappView> {
    return this.data(this.http.delete<{ data: MyWhatsappView }>(`${this.url}/link`));
  }

  setReceiving(enabled: boolean): Observable<MyWhatsappView> {
    return this.data(this.http.patch<{ data: MyWhatsappView }>(`${this.url}/receiving`, { enabled }));
  }

  setQuietHours(quiet: QuietHours): Observable<MyWhatsappView> {
    return this.data(this.http.patch<{ data: MyWhatsappView }>(`${this.url}/quiet-hours`, quiet));
  }

  setNotice(key: string, change: { enabled?: boolean; always?: boolean }): Observable<MyWhatsappNotice[]> {
    return this.data(this.http.patch<{ data: MyWhatsappNotice[] }>(`${this.url}/notices/${key}`, change));
  }

  store(): Observable<StoreWhatsappView> {
    return this.data(this.http.get<{ data: StoreWhatsappView }>(`${this.url}/store`));
  }

  setStore(enabled: boolean): Observable<StoreWhatsappView> {
    return this.data(this.http.patch<{ data: StoreWhatsappView }>(`${this.url}/store`, { enabled }));
  }

  /** What the store allows in the chat: asking, and approving changes. */
  setChat(option: 'assistant' | 'approvals', enabled: boolean): Observable<StoreWhatsappView> {
    return this.data(this.http.patch<{ data: StoreWhatsappView }>(`${this.url}/store/${option}`, { enabled }));
  }

  people(): Observable<ConnectedPerson[]> {
    return this.data(this.http.get<{ data: ConnectedPerson[] }>(`${this.url}/people`));
  }

  unlinkPerson(user_id: number): Observable<ConnectedPerson[]> {
    return this.data(this.http.delete<{ data: ConnectedPerson[] }>(`${this.url}/people/${user_id}`));
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
