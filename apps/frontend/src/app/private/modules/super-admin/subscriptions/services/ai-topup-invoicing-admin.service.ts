import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export type AiTopupVatTreatment = 'excluded' | 'included_19';

/** QUI-1502 — whether Vendix invoices the AI top-ups by itself. */
export interface AiTopupInvoicingSwitch {
  enabled: boolean;
  vat: AiTopupVatTreatment | null;
  /** Vendix's own electronic invoicing is on and in production. */
  live: boolean;
  vat_responsible: boolean;
}

export type AiTopupInvoiceListView = 'undecided' | 'attention' | 'all';

export type AiTopupInvoiceState =
  | 'pending'
  | 'issued'
  | 'attention'
  | 'credit_pending'
  | 'credited'
  | 'credit_attention'
  | 'cancelled'
  | 'skipped';

export interface AiTopupInvoiceRow {
  topup_id: number;
  store_name: string;
  amount: number;
  purchased_at: string | null;
  /** `null`: paid without an invoice and nobody has decided yet. */
  state: AiTopupInvoiceState | null;
  last_error: string | null;
  /** Still without a valid invoice at the DIAN: it only goes on with the switch on. */
  is_new_invoice: boolean;
  invoice_number: string | null;
  credit_note_number: string | null;
}

@Injectable({ providedIn: 'root' })
export class AiTopupInvoicingAdminService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/superadmin/subscriptions/ai-topups`;

  getSwitch(): Observable<AiTopupInvoicingSwitch> {
    return this.http
      .get<{ data: AiTopupInvoicingSwitch }>(`${this.base}/invoicing`)
      .pipe(map((res) => res.data));
  }

  updateSwitch(
    enabled: boolean,
    vat: AiTopupVatTreatment | null,
  ): Observable<AiTopupInvoicingSwitch> {
    return this.http
      .put<{ data: AiTopupInvoicingSwitch }>(`${this.base}/invoicing`, {
        enabled,
        ...(vat ? { vat } : {}),
      })
      .pipe(map((res) => res.data));
  }

  list(
    view: AiTopupInvoiceListView,
    page: number,
    limit: number,
  ): Observable<{ data: AiTopupInvoiceRow[]; meta: { total: number } }> {
    return this.http.get<{ data: AiTopupInvoiceRow[]; meta: { total: number } }>(
      `${this.base}/invoices`,
      { params: { view, page, limit } },
    );
  }

  decide(topupId: number, decision: 'invoice' | 'skip'): Observable<unknown> {
    return this.http.post(`${this.base}/${topupId}/invoice/decision`, { decision });
  }

  retry(topupId: number): Observable<unknown> {
    return this.http.post(`${this.base}/${topupId}/invoice/retry`, {});
  }
}
