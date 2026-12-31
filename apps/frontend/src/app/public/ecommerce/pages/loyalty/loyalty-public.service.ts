import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { catchError, map, Observable, of } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import { parseApiError } from '../../../../core/utils/parse-api-error';

export interface LoyaltyReward {
  type: 'product' | 'percent' | 'fixed' | 'store_credit';
  name: string | null;
  value: number | null;
  max_discount: number | null;
}

export interface LoyaltyProgramView {
  store_name: string;
  title: string;
  logo_url: string | null;
  colors: { background: string | null; text: string | null; accent: string | null };
  stamps_required: number;
  welcome_stamps: number;
  earn: {
    mode: 'purchase' | 'amount' | 'product';
    min_purchase: number;
    amount_per_stamp: number | null;
    max_stamps_per_sale: number;
    cooldown_minutes: number;
  };
  reward: LoyaltyReward & { claim_days: number };
  inactivity_months: number | null;
  program_terms: string | null;
  many_stores: boolean;
  /** `YYYY-MM-DD`, en la hora de la tienda dueña. */
  starts_on: string | null;
  /** Último día para sumar sellos. */
  ends_on: string | null;
  ended: boolean;
}

export interface LoyaltyOffer extends LoyaltyProgramView {
  terms: { version: string; text: string[] };
  /** La franja al abrir la tienda o la mesa. */
  on_store_qr: boolean;
}

/** La oferta junto a un pedido. `has_card`: el teléfono ya guarda una tarjeta de esta promoción. */
export interface LoyaltyOrderOffer extends LoyaltyProgramView {
  has_card: boolean;
}

export type LoyaltyOnlineReward = LoyaltyReward & { id: string; expires_at: string | null; reserved: boolean };

/** Los premios al pagar. `can_use: false`: falta confirmar la tarjeta. */
export interface LoyaltyOnlineRewards {
  can_use: boolean;
  rewards: LoyaltyOnlineReward[];
}

/** El código de un premio y el producto que debe ir en el pedido (`null`: descuenta un valor). */
export interface PreparedLoyaltyReward {
  coupon_code: string;
  product_id: number | null;
  variant_id: number | null;
}

/** Un pedido: por su enlace, o por su número si es de la cuenta. */
export interface LoyaltyOrderRef {
  order_token?: string;
  order_id?: number;
}

/** Lo que una campaña dejó en la tarjeta y sigue vigente. */
export interface LoyaltyCardBenefit {
  kind: 'double_stamp' | 'coupon';
  message: string | null;
  ends_at: string | null;
  coupon_code: string | null;
  store_name: string;
  timezone: string | null;
}

export interface LoyaltyCardView extends LoyaltyProgramView {
  /** Solo si el enlace cambió por uno propio del dueño: el que se abrió ya no sirve. */
  card_token?: string;
  /** La sede donde se activó: de ella es el permiso de promociones. */
  signup_store_name: string;
  holder_name: string | null;
  scan_code: string;
  verified: boolean;
  paused: boolean;
  stamps: number;
  can_redeem: boolean;
  rewards: LoyaltyOnlineReward[];
  benefits: LoyaltyCardBenefit[];
  movements: Array<{ kind: string; stamps: number; at: string; store_name: string; timezone: string | null }>;
  /** Dónde se puede guardar hoy, además del enlace. */
  wallets: { google: boolean };
  preferences: { promotions: boolean; notices: boolean };
  terms: { version: string | null; text: string[]; accepted_at: string | null };
}

export interface LoyaltyEnrollment extends LoyaltyOrderRef {
  first_name: string;
  phone: string;
  marketing_opt_in: boolean;
  terms_version: string;
  source: 'store_qr' | 'table_qr' | 'own_qr' | 'checkout';
  table_token?: string;
}

const DEVICE_KEY = 'vendix_loyalty_device';

/** Un número al azar por teléfono: el límite de intentos no castiga a quien comparte el wifi. */
function deviceId(): string | null {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

/**
 * Si el teléfono debe seguir recordando esa tarjeta: abre y la promoción sigue, o le queda
 * un premio. Si no se pudo saber, sí.
 */
export function worthKeeping(api: Pick<LoyaltyPublicService, 'card'>, token: string): Observable<boolean> {
  return api.card(token).pipe(
    map(({ ended, rewards }) => !ended || rewards.length > 0),
    catchError((error: unknown) => {
      const { errorCode } = parseApiError(error);
      return of(errorCode !== 'LOYALTY_CARD_NOT_FOUND' && errorCode !== 'LOYALTY_CARD_STORE_LEFT');
    }),
  );
}

/** QUI-1492 · Tarjeta del cliente. El enlace viaja en un encabezado, nunca en la dirección de la API. */
@Injectable({ providedIn: 'root' })
export class LoyaltyPublicService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/ecommerce/loyalty`;

  offer(): Observable<LoyaltyOffer | null> {
    return this.data(this.http.get<{ data: LoyaltyOffer | null }>(`${this.url}/offer`));
  }

  /**
   * La oferta junto a un pedido, o `null` si esa compra no se puede juntar. `token`: la
   * tarjeta que recuerda el teléfono.
   */
  orderOffer(order: LoyaltyOrderRef, token: string | null): Observable<LoyaltyOrderOffer | null> {
    return this.data(
      this.http.get<{ data: LoyaltyOrderOffer | null }>(`${this.url}/order-offer`, {
        params: { ...order },
        ...(token && this.with(token)),
      }),
    );
  }

  /** Junta el pedido a la tarjeta que ya tiene. */
  joinOrder(order: LoyaltyOrderRef, token: string): Observable<{ received: true }> {
    return this.data(
      this.http.post<{ data: { received: true } }>(`${this.url}/card/order`, order, this.with(token)),
    );
  }

  /** Los premios para pagar. Sin enlace: los de quien entró con su cuenta. */
  rewards(token: string | null): Observable<LoyaltyOnlineRewards | null> {
    return this.data(
      this.http.get<{ data: LoyaltyOnlineRewards | null }>(`${this.url}/rewards`, token ? this.with(token) : {}),
    );
  }

  prepareReward(id: string, token: string | null): Observable<PreparedLoyaltyReward> {
    return this.data(
      this.http.post<{ data: PreparedLoyaltyReward }>(
        `${this.url}/card/reward/${id}/prepare`, {}, token ? this.with(token) : {},
      ),
    );
  }

  enroll(body: LoyaltyEnrollment): Observable<{ card_token: string }> {
    const device = deviceId();
    const headers = new HttpHeaders(device ? { 'X-Loyalty-Device': device } : {});
    return this.data(this.http.post<{ data: { card_token: string } }>(`${this.url}/enroll`, body, { headers }));
  }

  card(token: string): Observable<LoyaltyCardView> {
    return this.data(this.http.get<{ data: LoyaltyCardView }>(`${this.url}/card`, this.with(token)));
  }

  updatePreferences(
    token: string,
    change: Partial<LoyaltyCardView['preferences']>,
  ): Observable<LoyaltyCardView> {
    return this.data(
      this.http.patch<{ data: LoyaltyCardView }>(`${this.url}/card/preferences`, change, this.with(token)),
    );
  }

  /** Enlace oficial de Google para guardarla. */
  saveToGoogle(token: string): Observable<{ url: string }> {
    return this.data(this.http.post<{ data: { url: string } }>(`${this.url}/card/google`, {}, this.with(token)));
  }

  close(token: string): Observable<{ closed: true }> {
    return this.data(this.http.post<{ data: { closed: true } }>(`${this.url}/card/close`, {}, this.with(token)));
  }

  private with(token: string) {
    return { headers: new HttpHeaders({ 'X-Loyalty-Card': token }) };
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map(({ data }) => data));
  }
}
