import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable } from 'rxjs';
import { TenantConfig } from '../../../../core/models/tenant-config.interface';
import { TenantFacade } from '../../../../core/store';
import { environment } from '../../../../../environments/environment';
import { OrderProgress } from '../../../../shared/utils/order-progress.util';
import { ImageSizes } from '../../../../shared/utils/image-sizes.util';

export interface UserProfile {
  id: number;
  username: string | null;
  email: string;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  document_type: string | null;
  document_number: string | null;
  avatar_url: string | null;
  created_at: string;
  addresses: Address[];
  /** QUI-1217: permisos guardados en esta tienda (ausentes sin vínculo). */
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
}

export interface Address {
  id: number;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state_province: string | null;
  country_code: string;
  postal_code: string | null;
  phone_number: string | null;
  is_primary: boolean;
  type: string;
  /** Exact GPS coordinates captured via the map picker (opt-in). */
  latitude?: number | null;
  longitude?: number | null;
}

export interface Order {
  id: number;
  order_number: string;
  state: string;
  grand_total: number;
  currency: string;
  created_at: string;
  placed_at: string | null;
  completed_at: string | null;
  item_count: number;
  /**
   * Product / service name of the first item in the order, surfaced
   * by the backend's `getOrders` so the "Mis Pedidos" list can show
   * a useful label ("1 producto(s): Zapatillas") instead of just a count.
   */
  first_item_name: string | null;
  total_paid?: number | string | null;
  /** Orden de estación de servicio (SVC-*): qué se atendió, dónde y en qué va. */
  service_session?: ServiceSessionSummary | null;
}

export interface ServiceSessionSummary {
  status: string;
  opened_at: string;
  closed_at: string | null;
  station_name: string | null;
  service_name: string | null;
  subject_label: string | null;
  /** Especialista que atiende (nombre visible). */
  provider_name?: string | null;
  /** Respuestas de la plantilla de la estación (solo en el detalle). */
  intake?: Array<{ label: string; value: string }>;
}

export interface OrderAppliedPromotion {
  id: number;
  promotion_id: number;
  name: string | null;
  code: string | null;
  type: string | null;
  scope: string | null;
  value: number | string | null;
  discount_amount: number | string;
  created_at: string | null;
}

export interface OrderAppliedCoupon {
  id: number;
  coupon_id: number;
  code: string | null;
  name: string | null;
  discount_type: string | null;
  discount_value: number | string | null;
  discount_applied: number | string;
  used_at: string | null;
}

export interface OrderDetailStore {
  id: number;
  name: string;
  logo_url: string | null;
}

export interface OrderDetail extends Order {
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  shipping_cost: number;
  shipping_address: any;
  invoice_url: string | null;
  /** QUI-1486: avance calculado por el servidor (igual que el invitado). */
  progress?: OrderProgress | null;
  /** Canal de la orden (`ecommerce`/`whatsapp`/…); el mapper lo normaliza. */
  channel?: string | null;
  /** ETA persistido + MAX agregado + gate fiscal + tienda (paridad guest). */
  estimated_ready_at?: string | null;
  estimated_delivered_at?: string | null;
  prep_minutes_max?: number | null;
  prints_vat_breakdown?: boolean;
  store?: OrderDetailStore | null;
  /**
   * How the order reaches the customer. `pickup` means the customer comes to
   * the store — the order-detail page reads it to decide whether a service was
   * booked "en el local" or "a domicilio".
   */
  delivery_type?: string;
  items: {
    id: number;
    /** Nullable: `order_items.product_id` is optional on deleted products. */
    product_id: number | null;
    product_name: string;
    variant_sku: string | null;
    variant_attributes: any;
    /** Adiciones elegidas, ya listas para mostrar. */
    addons?: string[];
    quantity: number;
    unit_price: number;
    total_price: number;
    /**
     * Precio final con impuesto por línea (contrato feat/global-final-prices).
     * Opcional hasta que el backend lo publique; la vista usa `??` fallback.
     */
    final_unit_price?: number | null;
    final_total_price?: number | null;
    /** Actual additive gross aliases emitted by the account backend. */
    unit_price_gross?: number | null;
    line_total_gross?: number | null;
    image_url: string | null;
    image_url_sizes?: ImageSizes | null;
    variant_image_url?: string | null;
    variant_image_url_sizes?: ImageSizes | null;
    thumbnail_url?: string | null;
    /** Mirrors `product_type_enum`; null when the product row was removed. */
    product_type?: 'physical' | 'service' | 'prepared' | null;
    /** QUI-1162: the service asks for a booking («Requiere reserva previa»). */
    requires_booking?: boolean;
    /**
     * Estado in-flight de cocina resuelto por el backend (`kitchenStatusFor`);
     * null = la línea nunca se disparó. Paridad guest order-summary.
     */
    kitchen_status?: string | null;
    /** Prep variante ?? producto (null si ninguno); el default solo va al MAX. */
    preparation_time_minutes?: number | null;
    /**
     * E2 (Carril B) — fecha de cancelación de la línea (soft cancel via D2).
     * Si llega no-null, el frontend pinta la línea tachada con distintivo
     * 'Cancelado' y oculta precio/impuestos. Nullable porque el grueso de
     * las líneas no están canceladas.
     */
    cancelled_at?: string | null;
    /** Motivo que dejó el operador o el sistema al cancelar. Vacío/null = no mostrar al cliente. */
    cancellation_reason?: string | null;
  }[];
  payments: {
    id: number;
    amount: number;
    state: string;
    method: string | null;
    method_type?: string | null;
    paid_at: string | null;
    reference: string | null;
    /** Presencia de comprobante (visor) + content-type del HEAD. */
    has_receipt?: boolean;
    receipt_content_type?: string | null;
  }[];
  bookings: {
    id: number;
    booking_number: string;
    date: string;
    start_time: string;
    end_time: string;
    status: string;
    product_id: number;
    product_name: string;
    /** Paid after the slot was released and taken: the store contacts the customer. */
    awaiting_store_contact?: boolean;
  }[];
  // Persisted discount snapshots — read-only, never recalculated client-side.
  applied_promotions?: OrderAppliedPromotion[];
  applied_coupons?: OrderAppliedCoupon[];
}

/** Espejo de cuenta de `GuestPaymentReceiptUrl` (mismo contrato). */
export interface AccountPaymentReceiptUrl {
  url: string;
  expires_at: string;
  content_type: string | null;
}

/** Espejo de cuenta de `GuestReceiptUploadResult` (mismo contrato). */
export interface AccountReceiptUploadResult {
  payment_id: number;
  has_receipt: boolean;
  receipt_content_type: string | null;
  receipt_uploaded_at: string;
}

@Injectable({
  providedIn: 'root',
})
export class AccountService {
  private api_url = `${environment.apiUrl}/ecommerce/account`;

  constructor(
    private http: HttpClient,
    private domain_service: TenantFacade,
  ) {}

  private getHeaders(): HttpHeaders {
    const domainConfig = this.domain_service.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;
    return new HttpHeaders({
      'x-store-id': storeId?.toString() || '',
    });
  }

  getProfile(): Observable<{ success: boolean; data: UserProfile }> {
    return this.http.get<{ success: boolean; data: UserProfile }>(
      this.api_url,
      {
        headers: this.getHeaders(),
      },
    );
  }

  updateProfile(
    data: Partial<UserProfile>,
  ): Observable<{ success: boolean; data: UserProfile }> {
    return this.http.put<{ success: boolean; data: UserProfile }>(
      this.api_url,
      data,
      {
        headers: this.getHeaders(),
      },
    );
  }

  changePassword(
    current_password: string,
    new_password: string,
  ): Observable<{ success: boolean; message: string }> {
    return this.http.post<{ success: boolean; message: string }>(
      `${this.api_url}/change-password`,
      { current_password, new_password },
      { headers: this.getHeaders() },
    );
  }

  getOrders(
    page = 1,
    limit = 10,
  ): Observable<{ success: boolean; data: Order[]; meta: any }> {
    return this.http.get<{ success: boolean; data: Order[]; meta: any }>(
      `${this.api_url}/orders?page=${page}&limit=${limit}`,
      { headers: this.getHeaders() },
    );
  }

  getOrderDetail(
    order_id: number,
  ): Observable<{ success: boolean; data: OrderDetail }> {
    return this.http.get<{ success: boolean; data: OrderDetail }>(
      `${this.api_url}/orders/${order_id}`,
      { headers: this.getHeaders() },
    );
  }

  getPaymentReceiptUrl(
    paymentId: number,
  ): Observable<{ success: boolean; data: AccountPaymentReceiptUrl }> {
    return this.http.get<{
      success: boolean;
      data: AccountPaymentReceiptUrl;
    }>(`${this.api_url}/payments/${paymentId}/receipt-url`, {
      headers: this.getHeaders(),
    });
  }

  uploadPaymentReceipt(
    paymentId: number,
    file: File,
  ): Observable<{
    success: boolean;
    data: AccountReceiptUploadResult;
    message?: string;
  }> {
    const form = new FormData();
    form.append('file', file, file.name);
    return this.http.post<{
      success: boolean;
      data: AccountReceiptUploadResult;
      message?: string;
    }>(`${this.api_url}/payments/${paymentId}/receipt`, form, {
      headers: this.getHeaders(),
    });
  }

  getAddresses(): Observable<{ success: boolean; data: Address[] }> {
    return this.http.get<{ success: boolean; data: Address[] }>(
      `${this.api_url}/addresses`,
      { headers: this.getHeaders() },
    );
  }

  createAddress(
    address: Omit<Address, 'id'>,
  ): Observable<{ success: boolean; data: Address }> {
    return this.http.post<{ success: boolean; data: Address }>(
      `${this.api_url}/addresses`,
      address,
      { headers: this.getHeaders() },
    );
  }

  deleteAddress(
    address_id: number,
  ): Observable<{ success: boolean; message: string }> {
    return this.http.delete<{ success: boolean; message: string }>(
      `${this.api_url}/addresses/${address_id}`,
      { headers: this.getHeaders() },
    );
  }

  updateAddress(
    address_id: number,
    address: Partial<Address>,
  ): Observable<{ success: boolean; data: Address }> {
    return this.http.put<{ success: boolean; data: Address }>(
      `${this.api_url}/addresses/${address_id}`,
      address,
      { headers: this.getHeaders() },
    );
  }

  setAddressPrimary(
    address_id: number,
  ): Observable<{ success: boolean; data: Address }> {
    return this.http.patch<{ success: boolean; data: Address }>(
      `${this.api_url}/addresses/${address_id}/set-primary`,
      {},
      { headers: this.getHeaders() },
    );
  }
}
