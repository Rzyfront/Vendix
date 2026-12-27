import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

/** QUI-1453 · Cuándo vence una compra a cuotas. */
export type PurchaseDueRule = 'next_installment' | 'last_installment' | 'days';

export interface StorePurchaseDueRule {
  readonly rule: PurchaseDueRule;
  readonly days: number;
  /** Compras a cuotas que se deben y siguen la configuración. */
  readonly open_purchases: number;
}

export const DEFAULT_DUE_DAYS = 30;
const MAX_DUE_DAYS = 365;

export const PURCHASE_DUE_OPTIONS: readonly { value: PurchaseDueRule; label: string }[] = [
  { value: 'next_installment', label: 'Próxima cuota' },
  { value: 'last_installment', label: 'Última cuota' },
  { value: 'days', label: 'A los días que yo diga' },
];

/** La regla en una frase; una compra sin regla guardada vence a los 30 días. */
export function purchaseDueRuleLabel(rule?: string | null, days?: number | null): string {
  if (rule === 'next_installment') return 'Con la próxima cuota pendiente';
  if (rule === 'last_installment') return 'Con la última cuota';
  const count = days ?? DEFAULT_DUE_DAYS;
  return count === 1 ? 'Al día siguiente' : `A los ${count} días`;
}

/** Los días escritos, o `null` si no se pueden guardar. */
export function parseDueDays(text: string): number | null {
  const clean = String(text ?? '').trim();
  const days = Number(clean);
  return /^\d+$/.test(clean) && days >= 1 && days <= MAX_DUE_DAYS ? days : null;
}

export const DUE_DAYS_PROBLEM = `Entre 1 y ${MAX_DUE_DAYS} días`;

@Injectable({ providedIn: 'root' })
export class PurchaseDueRuleService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/purchase-due-rule`;

  storeRule(): Observable<StorePurchaseDueRule> {
    return this.http.get<{ data: StorePurchaseDueRule }>(this.url).pipe(map(({ data }) => data));
  }

  saveStoreRule(body: {
    rule: PurchaseDueRule;
    days?: number;
    apply_to_open: boolean;
  }): Observable<{ updated_payables: number }> {
    return this.http
      .put<{ data: { updated_payables: number } }>(this.url, body)
      .pipe(map(({ data }) => data));
  }

  /** La regla de una sola compra; `store` = volver a la de la configuración. */
  setPurchaseRule(
    purchaseOrderId: number,
    body: { rule: PurchaseDueRule | 'store'; days?: number },
  ): Observable<unknown> {
    return this.http.patch(`${this.url}/orders/${purchaseOrderId}`, body);
  }
}
