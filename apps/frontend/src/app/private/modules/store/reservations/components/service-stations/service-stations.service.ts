import { Injectable, Injector, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { defer, map, type MonoTypeOperatorFunction, Observable, tap } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { environment } from '../../../../../../../environments/environment';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';

export interface PaginatedApiResponse<T> {
  success: boolean;
  message: string;
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number; hasNextPage: boolean; hasPreviousPage: boolean };
}

export type StationType = 'carro' | 'moto' | 'peluqueria' | 'barberia' | 'salon_belleza' | 'general' | 'celular' | 'cava' | 'cancha' | 'sala' | 'finca';

export interface ProviderAvailability {
  provider_id: number;
  display_name: string;
  status: 'available' | 'no_schedule' | 'off_schedule' | 'busy' | 'inactive';
  detail: string | null;
}

/** Booking that starts on a station after its current session (backend: next_reservation). */
export interface StationNextReservation {
  start_at: string;
  booking_id?: number | null;
  customer_name?: string | null;
}

/** Live session summary the stations list attaches to an occupied station. */
export interface StationActiveSession {
  id: number;
  opened_at: string;
  planned_end_at: string | null;
  status: string;
}

/** Station rules for the consumable deposit (field names mirror the backend schema). */
export type StationDepositPolicy = 'none' | 'optional' | 'required';
export type StationDepositExhaustedPolicy = 'recharge' | 'overflow';
export type StationLeftoverPolicy = 'refund_or_credit' | 'minimum_spend';
export type StationBookingDurationMode = 'fixed' | 'free';
export type StationDepositAmountMode = 'fixed' | 'percent';
export type StationCancelRetentionMode = 'all' | 'percent' | 'amount';

export interface StationRules {
  deposit_policy: StationDepositPolicy;
  deposit_amount: number | null;
  /** 'fixed' = the amount is the minimum; 'percent' = max(amount, percent of the base). */
  deposit_amount_mode: StationDepositAmountMode;
  deposit_percent: number | null;
  /** false = the session does not take consumptions (they are sold apart). */
  accumulates_consumption: boolean;
  /** true = the station is not opened as walk-in, only through a reservation. */
  booking_only: boolean;
  deposit_exhausted_policy: StationDepositExhaustedPolicy;
  leftover_policy: StationLeftoverPolicy;
  booking_duration_mode: StationBookingDurationMode;
  hold_minutes: number;
  open_end_block_minutes: number;
  /** Empty = no refund: past the deadline is always. */
  cancel_refund_hours: number | null;
  /** Past the deadline: what is retained (cap: what was paid); the rest stays as credit. */
  cancel_retention_mode: StationCancelRetentionMode;
  cancel_retention_value: number | null;
  /** true = the rules covered by the station-type template follow the template. */
  inherits_type_rules: boolean;
  reservation_fee_tax_category_id: number | null;
}

/** Keys of the station-type template (S2); every one is optional. */
export type StationTypeRulesBody = Partial<Omit<StationRules, 'open_end_block_minutes' | 'reservation_fee_tax_category_id' | 'inherits_type_rules'>> &
  Partial<Pick<StationRentalRules, 'pricing_mode' | 'rental_billing_mode' | 'rental_charge_timing' | 'rental_at_start_same_account' | 'booking_prepay_mode' | 'booking_prepay_percent' | 'booking_prepay_amount'>>;

export interface StationTypeRules {
  station_type: string;
  rules: StationTypeRulesBody;
  updated_at: string | null;
  inheriting_count: number;
}

export interface StationTypeRulesSaved {
  station_type: string;
  rules: StationTypeRulesBody;
  updated_at: string | null;
  applied_to: number;
  /** Stations whose booking service could not be updated with the new rules. */
  not_refreshed?: string[];
}

/** GET /store/service-sessions/deposit-quote. */
export interface DepositQuote {
  policy: StationDepositPolicy;
  minimum_amount: number;
  /** QUI-1283 (display): expected account of the opening and the part of it the deposit pays. */
  total_amount?: number;
  covered_amount?: number;
}

/** POST /store/service-sessions/:id/prepare-charge. */
export interface PrepareChargeResult {
  order_id: number;
  deposit_covers_all?: boolean;
}

export type CancelDepositAction = 'refund' | 'credit' | 'retain';

/** POST /store/service-sessions/:id/cancel. */
export interface CancelSessionInput {
  request_id: string;
  deposit_action?: CancelDepositAction;
  refund_method?: string;
  store_payment_method_id?: number;
  retain_amount?: number;
  public_text?: string;
}

/** Rental rate and "cobro para reservar" rules of a station (S1, phase 3). */
export type RentalBlockUnit = 'minute' | 'hour' | 'day';
export type RentalBillingMode = 'elapsed' | 'planned';
export type RentalChargeTiming = 'at_start' | 'at_end';
export type BookingPrepayMode = 'none' | 'full' | 'partial';

export type StationPricingMode = 'time' | 'fixed';

export interface StationRentalRules {
  /** 'fixed' = the rental is charged once (one block) whatever the time. */
  pricing_mode: StationPricingMode;
  /** Stored measure of the block, always in minutes (1-1440); null with a null price = no rental rate. */
  rental_block_minutes: number | null;
  rental_block_price: number | null;
  /** Display unit only: minutes stay the stored value, day = 1440. */
  rental_block_unit: RentalBlockUnit;
  rental_billing_mode: RentalBillingMode;
  rental_charge_timing: RentalChargeTiming;
  /** «Al abrir»: true = the rental goes on the same account; false = its own rental order (stations created before). */
  rental_at_start_same_account: boolean;
  booking_prepay_mode: BookingPrepayMode;
  /** Partial mode takes exactly one of percent or amount; none/full send both null. */
  booking_prepay_percent: number | null;
  booking_prepay_amount: number | null;
}

/** One rate window of a station (GET/PUT store/service-stations/:id/rate-windows). */
export interface StationRateWindow {
  /** 0 = domingo ... 6 = sábado. */
  weekday: number;
  start_time: string;
  end_time: string;
  block_price: number;
}

/**
 * QUI-1166: what reserving a station asks. `rental` = the deposit is the minimum payment of the rental
 * (pay from `min_amount` up to `max_amount`); `consumable` = $0 rental, the deposit is credit for what is consumed.
 */
export interface StationBookingCharge {
  mode: 'none' | 'rental' | 'consumable';
  min_amount: number;
  max_amount: number | null;
  /** QUI-1283: only with `consumable`, to explain the deposit. */
  leftover_policy?: StationLeftoverPolicy;
  accumulates_consumption?: boolean;
}

/** `GET store/service-stations/:id/rental-quote`: the rental of a start and what reserving it asks. */
export interface StationRentalQuote {
  amount: number;
  charge: StationBookingCharge;
  /** QUI-1283 (display): least amount of an optional deposit for this quote; null when the deposit is not optional. */
  optional_deposit_minimum?: number | null;
}

/** Method + payment method row used by every deposit request (open, recharge, refund). */
export interface DepositPaymentInput {
  amount: number;
  /** Canonical method type of the chosen store payment method (cash, card, bank_transfer...). */
  method: string;
  store_payment_method_id?: number;
  /** `bank_accounts.id` the customer transferred to (transfer methods only). */
  bank_account_id?: number;
  request_id: string;
}

export type SessionDepositInput = DepositPaymentInput;

/** `deposit` block of GET /store/service-sessions/:id; null when the session has no deposit. */
export interface SessionDeposit {
  required: number | string;
  received: number | string;
  applied: number | string;
  balance: number | string;
  remaining_for_consumption: number | string;
  policy: StationDepositPolicy;
  exhausted_policy: StationDepositExhaustedPolicy;
  leftover_policy: StationLeftoverPolicy;
  settled_at: string | null;
}

export type LeftoverAction = 'refund' | 'credit';

/** GET /store/service-sessions/:id/settlement while the session is not settled yet. */
export interface SessionSettlementOpen {
  already_settled: false;
  session_id: number;
  order_id: number;
  settled_at: null;
  currency: string;
  leftover_policy: StationLeftoverPolicy;
  consumption: number | string;
  deposit_received: number | string;
  deposit_balance: number | string;
  /** "Gastos de reserva" charged to complete the minimum spend. */
  fee: number | string;
  invoice_total: number | string;
  paid: number | string;
  /** Deposit applied to the account. */
  apply: number | string;
  to_collect: number | string;
  leftover: number | string;
  /** What the cashier may do with the leftover; empty when it is not refundable. */
  leftover_actions: LeftoverAction[];
}

/** Same endpoint once the session was settled (read-only snapshot). */
export interface SessionSettlementDone {
  already_settled: true;
  session_id: number;
  order_id: number;
  settled_at: string;
  invoice_total: number | string;
  paid: number | string;
  remaining_to_collect: number | string;
  deposit: SessionDeposit | null;
}

export type SessionSettlementPreview = SessionSettlementOpen | SessionSettlementDone;

/** POST /store/service-sessions/:id/settle (the settled snapshot on a replay). */
export type SettleSessionResult =
  | {
      order_id?: number;
      settled_at: string;
      invoice_total: number | string;
      fee: number | string;
      applied: number | string;
      leftover: { amount: number | string; action: LeftoverAction | null };
      remaining_to_collect: number | string;
    }
  | SessionSettlementDone;

/** POST /store/service-sessions/:id/settle. */
export interface SettleSessionInput {
  leftover_action?: LeftoverAction;
  refund_method?: string;
  store_payment_method_id?: number;
  request_id: string;
}

/** Rental or consumption order of a session, as returned by GET /store/service-sessions/:id (S11). */
export interface SessionAccountPart {
  order_id: number;
  total: number;
  paid: number;
  remaining: number;
}

/** QUI-1169: one line of what the customer already paid (or holds as consumable deposit). */
export interface SessionChargeLine {
  payment_id: number | null;
  order_id: number | null;
  kind: 'deposit' | 'payment';
  /** "Anticipo" or "Abono". */
  label: string;
  method: string | null;
  amount: number;
  paid_at: string | null;
  /** Consumable deposit still held: it is applied to the account when it is charged. */
  pending: boolean;
}

/** QUI-1169: consumption + rental − deposit − payments, as `GET /service-sessions/:id` returns it. */
export interface SessionCharge {
  total: number;
  paid: number;
  deposit_held: number;
  due: number;
  deposit_leftover: number;
  /** "Gastos de reserva" of the minimum-spend policy, already paid by the anticipo (QUI-1169 r1). */
  reservation_fee?: number;
  lines: SessionChargeLine[];
}

/** QUI-1413: the service a bookable station keeps up to date by itself. */
export interface StationBookingService {
  /** false = hidden: the station is not offered for booking now. */
  enabled: boolean;
  product_id: number;
  slug: string;
  name: string;
  description: string | null;
  image_url: string | null;
  base_price: number | string;
  duration_minutes: number | null;
  online: boolean;
  state: string;
  /** Other stations that sell this same service. */
  group_stations: Array<{ id: number; name: string; status: string }>;
}

/** `booking_offer` of the station create/update. */
export interface StationBookingOfferInput {
  enabled: boolean;
  name?: string | null;
  description?: string | null;
  image_url?: string | null;
  duration_minutes?: number;
  online?: boolean;
  join_station_id?: number | null;
}

export interface ServiceStation {
  id: number;
  name: string;
  station_type?: StationType;
  capacity: number;
  /** Si es false la estación no lleva cronómetro ni pide tiempo estimado al ingresar. */
  track_time?: boolean;
  /** Minutos objetivo por atención cuando track_time está activo; null usa la duración del servicio. */
  target_minutes?: number | null;
  /** Formulario de Recolección de datos de la estación; null = se usa el del servicio. */
  intake_template_id?: number | null;
  /** Impuesto del alquiler (categoría IVA/INC, igual que la tarifa de envío); null = sin impuesto. */
  rental_tax_category_id?: number | null;
  /** true = incluido en el precio del bloque; false = se suma al cobrar. */
  rental_tax_is_inclusive?: boolean;
  deposit_policy?: StationDepositPolicy;
  deposit_amount?: number | string | null;
  deposit_amount_mode?: StationDepositAmountMode;
  deposit_percent?: number | string | null;
  accumulates_consumption?: boolean;
  booking_only?: boolean;
  pricing_mode?: StationPricingMode;
  cancel_retention_mode?: StationCancelRetentionMode;
  cancel_retention_value?: number | string | null;
  inherits_type_rules?: boolean;
  deposit_exhausted_policy?: StationDepositExhaustedPolicy;
  leftover_policy?: StationLeftoverPolicy;
  booking_duration_mode?: StationBookingDurationMode;
  hold_minutes?: number;
  open_end_block_minutes?: number;
  cancel_refund_hours?: number | null;
  reservation_fee_tax_category_id?: number | null;
  rental_block_minutes?: number | null;
  rental_block_price?: number | string | null;
  rental_block_unit?: RentalBlockUnit;
  rental_billing_mode?: RentalBillingMode;
  rental_charge_timing?: RentalChargeTiming;
  rental_at_start_same_account?: boolean;
  booking_prepay_mode?: BookingPrepayMode;
  booking_prepay_percent?: number | string | null;
  booking_prepay_amount?: number | string | null;
  /** QUI-1167: true = se usa sin servicio (solo el espacio y sus consumos). */
  service_optional?: boolean;
  /** QUI-1167: true = se usa sin proveedor aunque tenga personal (salvo que el servicio elegido lo exija). */
  provider_optional?: boolean;
  /** QUI-1167: regla única de uso calculada por el backend. */
  usage_rules?: { service_required: boolean; provider_required: boolean; has_active_providers: boolean };
  status: 'active' | 'inactive';
  /** Present when the station is occupied; the page falls back to the sessions list when absent. */
  active_session?: StationActiveSession | null;
  next_reservation?: StationNextReservation | null;
  is_bookable?: boolean;
  booking_product_id?: number | null;
  /** QUI-1413: null while the station never had its own service. */
  booking_service?: StationBookingService | null;
  /** Some hours are charged at another price. */
  has_rate_windows?: boolean;
  public_id: string | null;
  qr_status: 'ready' | 'unavailable';
  services: Array<{ product_id: number; product: { id: number; name: string; base_price?: number | string; service_duration_minutes: number | null; booking_mode?: 'provider_required' | 'free_booking' | null; requires_booking?: boolean } | null }>;
  providers: Array<{ provider_id: number; provider: { id: number; display_name: string; is_active: boolean } | null }>;
}

export interface StationSchedule {
  block_order?: number;
  weekday: number;
  start_time: string;
  end_time: string;
  is_active: boolean;
}

export interface StationException {
  id: number;
  start_at: string;
  end_at: string;
  reason: string | null;
}

export interface StationServiceOption {
  id: number;
  name: string;
  base_price?: number | string | null;
  service_duration_minutes?: number | null;
  is_recurring?: boolean;
  state?: string;
}

/** Campo de Recolección de datos tal como viene en un item de plantilla. */
export interface IntakeMetadataField {
  id: number;
  field_key: string;
  field_type: string;
  label: string;
  entity_type: string;
  description?: string | null;
  options?: unknown;
  is_required?: boolean;
}

export interface IntakeTemplateItem {
  id: number;
  sort_order?: number;
  is_required?: boolean;
  placeholder?: string | null;
  help_text?: string | null;
  icon?: string | null;
  width?: string;
  metadata_field: IntakeMetadataField;
}

export interface IntakeTemplateSection {
  id: number;
  title: string;
  description?: string | null;
  sort_order?: number;
  items?: IntakeTemplateItem[];
  child_sections?: IntakeTemplateSection[];
}

/** Plantilla de recepción (misma forma que GET /store/data-collection/templates/:id). */
export interface IntakeTemplate {
  id: number;
  name: string;
  description?: string | null;
  /** Bloques fijos de la recepción que la plantilla muestra (ausente = visibles). */
  checkin_show_budget?: boolean | null;
  checkin_show_products?: boolean | null;
  checkin_show_notes?: boolean | null;
  tabs?: Array<{ id: number; title: string; sort_order?: number; sections?: IntakeTemplateSection[] }>;
  sections?: IntakeTemplateSection[];
}

export type IntakeValue = string | number | boolean | null;

export interface SessionIntakeAnswer {
  field_id: number;
  label: string;
  field_type: string;
  entity_type: string;
  value: unknown;
}

export interface SessionIntake {
  template_id: number;
  template_name: string;
  answers: SessionIntakeAnswer[];
}

export interface StationProviderOption {
  id: number;
  display_name: string;
  is_active: boolean;
}

@Injectable({ providedIn: 'root' })
export class ServiceStationsService {
  private readonly http = inject(HttpClient);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly injector = inject(Injector);
  private readonly base = `${environment.apiUrl}/store/service-stations`;

  private unwrap<T>(response: { data?: T } | T): T {
    return (response && typeof response === 'object' && 'data' in response
      ? response.data
      : response) as T;
  }

  list(page: number, limit: number): Observable<PaginatedApiResponse<ServiceStation>> {
    const params = new HttpParams().set('page', String(page)).set('limit', String(limit));
    return this.http.get<PaginatedApiResponse<ServiceStation>>(this.base, { params });
  }

  getPublicUrl(id: number): Observable<string> {
    return this.http.get<{ data?: { public_url: string } }>(`${this.base}/${id}/public-url`).pipe(
      map((response) => this.unwrap(response).public_url),
    );
  }

  getAvailability(
    serviceId: number,
    dateFrom: string,
    dateTo: string,
    providerId?: number,
    productVariantId?: number,
    stationId?: number,
  ): Observable<any[]> {
    let params = new HttpParams()
      .set('service_id', String(serviceId))
      .set('date_from', dateFrom)
      .set('date_to', dateTo);
    if (providerId) params = params.set('provider_id', String(providerId));
    if (productVariantId) params = params.set('product_variant_id', String(productVariantId));
    if (stationId) params = params.set('station_id', String(stationId));
    return this.http.get<{ data?: any[] } | any[]>(`${environment.apiUrl}/store/service-stations/availability`, { params })
      .pipe(map((response) => this.unwrap(response)));
  }

  create(body: { booking_offer?: StationBookingOfferInput; name: string; capacity: number; station_type?: StationType; track_time?: boolean; service_optional?: boolean; provider_optional?: boolean; target_minutes?: number | null; intake_template_id?: number | null; rental_tax_category_id?: number | null; rental_tax_is_inclusive?: boolean } & Partial<StationRules> & Partial<StationRentalRules>): Observable<ServiceStation> {
    return this.http.post<{ data?: ServiceStation } | ServiceStation>(this.base, body).pipe(map((r) => this.unwrap(r)));
  }

  update(id: number, body: { booking_offer?: StationBookingOfferInput } & Partial<Pick<ServiceStation, 'name' | 'capacity' | 'status' | 'station_type' | 'track_time' | 'service_optional' | 'provider_optional' | 'target_minutes' | 'intake_template_id' | 'rental_tax_category_id' | 'rental_tax_is_inclusive'>> & Partial<StationRules> & Partial<StationRentalRules>): Observable<ServiceStation> {
    return this.http.patch<{ data?: ServiceStation } | ServiceStation>(`${this.base}/${id}`, body).pipe(map((r) => this.unwrap(r)));
  }

  deactivate(id: number): Observable<ServiceStation> {
    return this.http.delete<{ data?: ServiceStation } | ServiceStation>(`${this.base}/${id}`).pipe(map((r) => this.unwrap(r)));
  }

  deleteStation(id: number): Observable<void> {
    return this.http.delete<void>(`${this.base}/${id}?hard=true`);
  }

  setServices(id: number, product_ids: number[]): Observable<ServiceStation> {
    return this.http.put<{ data?: ServiceStation } | ServiceStation>(`${this.base}/${id}/services`, { product_ids }).pipe(map((r) => this.unwrap(r)));
  }

  setProviders(id: number, provider_ids: number[]): Observable<ServiceStation> {
    return this.http.put<{ data?: ServiceStation } | ServiceStation>(`${this.base}/${id}/providers`, { provider_ids }).pipe(map((r) => this.unwrap(r)));
  }

  getSchedules(id: number): Observable<StationSchedule[]> {
    return this.http.get<{ data?: StationSchedule[] } | StationSchedule[]>(`${this.base}/${id}/schedules`).pipe(map((r) => this.unwrap(r)));
  }

  setSchedules(id: number, schedules: StationSchedule[]): Observable<StationSchedule[]> {
    return this.http.put<{ data?: StationSchedule[] } | StationSchedule[]>(`${this.base}/${id}/schedules`, { schedules }).pipe(map((r) => this.unwrap(r)));
  }

  getRateWindows(id: number): Observable<StationRateWindow[]> {
    return this.http
      .get<{ data?: StationRateWindow[] } | StationRateWindow[]>(`${this.base}/${id}/rate-windows`)
      .pipe(map((r) => this.unwrap(r).map((w) => ({ ...w, block_price: Number(w.block_price) }))));
  }

  /** QUI-1166: rental of a booking starting at `date` + `start_time` (store wall clock) and its charge to reserve. */
  getRentalQuote(
    id: number,
    query: {
      product_id: number;
      variant_id?: number | null;
      date: string;
      start_time: string;
      /** Gross of the sale line (final unit price x quantity): the deposit rule is computed on it. */
      line_amount?: number | null;
    },
  ): Observable<StationRentalQuote> {
    let params = new HttpParams()
      .set('product_id', String(query.product_id))
      .set('date', query.date)
      .set('start_time', query.start_time.slice(0, 5));
    if (query.variant_id) params = params.set('variant_id', String(query.variant_id));
    if (query.line_amount != null && Number.isFinite(query.line_amount) && query.line_amount >= 0) {
      params = params.set('line_amount', String(Math.round(query.line_amount * 100) / 100));
    }
    return this.http
      .get<{ data?: StationRentalQuote } | StationRentalQuote>(`${this.base}/${id}/rental-quote`, { params })
      .pipe(
        map((r) => {
          const quote = this.unwrap(r) as StationRentalQuote;
          const charge = quote.charge ?? { mode: 'none', min_amount: 0, max_amount: null };
          return {
            amount: Number(quote.amount ?? 0),
            charge: {
              mode: charge.mode,
              min_amount: Number(charge.min_amount ?? 0),
              max_amount: charge.max_amount != null ? Number(charge.max_amount) : null,
            },
          };
        }),
      );
  }

  /** Replaces every window of the station. */
  setRateWindows(id: number, windows: StationRateWindow[]): Observable<StationRateWindow[]> {
    return this.http
      .put<{ data?: StationRateWindow[] } | StationRateWindow[]>(`${this.base}/${id}/rate-windows`, { windows })
      .pipe(map((r) => this.unwrap(r)));
  }

  getExceptions(id: number): Observable<StationException[]> {
    return this.http.get<{ data?: StationException[] } | StationException[]>(`${this.base}/${id}/exceptions`).pipe(map((r) => this.unwrap(r)));
  }

  createException(id: number, body: { start_at: string; end_at: string; reason?: string }): Observable<StationException> {
    return this.http.post<{ data?: StationException } | StationException>(`${this.base}/${id}/exceptions`, body).pipe(map((r) => this.unwrap(r)));
  }

  deleteException(id: number, exceptionId: number): Observable<unknown> {
    return this.http.delete(`${this.base}/${id}/exceptions/${exceptionId}`);
  }

  getServiceOptions(): Observable<StationServiceOption[]> {
    return this.http.get<{ data?: unknown } | unknown>(`${environment.apiUrl}/store/products?product_type=service&is_lodging=false&limit=100`).pipe(
      map((r) => {
        const unwrapped = this.unwrap<unknown>(r);
        if (Array.isArray(unwrapped)) return unwrapped as StationServiceOption[];
        if (unwrapped && typeof unwrapped === 'object' && 'data' in unwrapped && Array.isArray((unwrapped as { data: unknown }).data)) {
          return (unwrapped as { data: StationServiceOption[] }).data;
        }
        return [];
      }),
    );
  }

  getAllProducts(): Observable<any[]> {
    return this.http.get<{ data?: unknown } | unknown>(`${environment.apiUrl}/store/products?limit=150`).pipe(
      map((r) => {
        const unwrapped = this.unwrap<unknown>(r);
        if (Array.isArray(unwrapped)) return unwrapped;
        if (unwrapped && typeof unwrapped === 'object' && 'data' in unwrapped && Array.isArray((unwrapped as { data: unknown }).data)) {
          return (unwrapped as { data: any[] }).data;
        }
        return [];
      }),
    );
  }

  /**
   * QUI-1030: búsqueda en servidor del catálogo vendible (nombre o SKU) para
   * los selectores de "Agregar producto". Sin término trae solo los primeros.
   */
  searchSellableProducts(search: string, limit: number): Observable<any[]> {
    let params = new HttpParams()
      .set('limit', String(limit))
      .set('is_sellable', 'true')
      .set('is_ingredient', 'false')
      .set('include_variants', 'true');
    const term = (search ?? '').trim();
    if (term) params = params.set('search', term);
    return this.http
      .get<{ data?: unknown } | unknown>(`${environment.apiUrl}/store/products`, { params })
      .pipe(
        map((r) => {
          const unwrapped = this.unwrap<unknown>(r);
          if (Array.isArray(unwrapped)) return unwrapped;
          if (unwrapped && typeof unwrapped === 'object' && 'data' in unwrapped && Array.isArray((unwrapped as { data: unknown }).data)) {
            return (unwrapped as { data: any[] }).data;
          }
          return [];
        }),
      );
  }

  /** Asegura el presupuesto base para cobrar; falla si un tope del cliente no cubre el total. */
  prepareCharge(sessionId: number): Observable<PrepareChargeResult> {
    return this.http
      .post<{ data?: PrepareChargeResult } | PrepareChargeResult>(`${environment.apiUrl}/store/service-sessions/${sessionId}/prepare-charge`, {})
      .pipe(map((r) => this.unwrap(r)));
  }

  /** S11: opens (or finds) the rental order of an `at_start` session so it can be collected. */
  prepareRentalCharge(sessionId: number): Observable<{ order_id: number }> {
    return this.http
      .post<{ data?: { order_id: number } } | { order_id: number }>(`${environment.apiUrl}/store/service-sessions/${sessionId}/rental/prepare-charge`, {})
      .pipe(map((r) => this.unwrap(r)));
  }

  /** Personal asignado a la estación con su disponibilidad para atender ahora. */
  getProviderAvailability(stationId: number, plannedEndAt: string): Observable<ProviderAvailability[]> {
    const params = new HttpParams().set('station_id', String(stationId)).set('planned_end_at', plannedEndAt);
    return this.http
      .get<{ data?: ProviderAvailability[] } | ProviderAvailability[]>(`${environment.apiUrl}/store/service-sessions/provider-availability`, { params })
      .pipe(map((r) => this.unwrap(r) ?? []));
  }

  reissueAccessLink(
    sessionId: number,
    body: { identity_verified: true; verification_method: 'in_person' | 'phone_callback' | 'known_customer'; verification_note: string; idempotency_key: string },
  ): Observable<{ access_url?: string | null; email_delivery_status?: string }> {
    return this.http
      .post<{ data?: { access_url?: string | null; email_delivery_status?: string } } | { access_url?: string | null; email_delivery_status?: string }>(
        `${environment.apiUrl}/store/service-sessions/${sessionId}/access-link/reissue`,
        body,
      )
      .pipe(map((r) => this.unwrap(r)));
  }

  getIntakeTemplate(productId: number | null, stationId?: number | null): Observable<IntakeTemplate | null> {
    let params = new HttpParams();
    if (productId) params = params.set('product_id', String(productId));
    if (stationId) params = params.set('station_id', String(stationId));
    return this.http
      .get<{ data?: { template: IntakeTemplate | null } } | { template: IntakeTemplate | null }>(
        `${environment.apiUrl}/store/service-sessions/intake-template`,
        { params },
      )
      .pipe(map((r) => this.unwrap<{ template: IntakeTemplate | null }>(r)?.template ?? null));
  }

  getIntakePrefill(productId: number | null, customerId: number, stationId?: number | null): Observable<Array<{ field_id: number; value: unknown }>> {
    let params = new HttpParams().set('customer_id', String(customerId));
    if (productId) params = params.set('product_id', String(productId));
    if (stationId) params = params.set('station_id', String(stationId));
    return this.http
      .get<{ data?: { values: Array<{ field_id: number; value: unknown }> } } | { values: Array<{ field_id: number; value: unknown }> }>(
        `${environment.apiUrl}/store/service-sessions/intake-prefill`,
        { params },
      )
      .pipe(map((r) => this.unwrap<{ values: Array<{ field_id: number; value: unknown }> }>(r)?.values ?? []));
  }

  getSession(id: number): Observable<any> {
    return this.http.get<{ data?: any } | any>(`${environment.apiUrl}/store/service-sessions/${id}`).pipe(
      map((r) => this.unwrap(r)),
    );
  }

  addItem(sessionId: number, body: { product_id: number; product_variant_id?: number; quantity?: number; unit_price?: number; description?: string; notes?: string }): Observable<any> {
    return this.http.post<{ data?: any } | any>(`${environment.apiUrl}/store/service-sessions/${sessionId}/items`, body).pipe(
      map((r) => this.unwrap(r)),
    );
  }

  /** Varias líneas en una sola transacción (todo o nada). */
  addItemsBulk(
    sessionId: number,
    items: Array<{ product_id: number; product_variant_id?: number; quantity?: number; unit_price?: number; description?: string; notes?: string }>,
  ): Observable<any> {
    return this.http
      .post<{ data?: any } | any>(`${environment.apiUrl}/store/service-sessions/${sessionId}/items/bulk`, { items })
      .pipe(map((r) => this.unwrap(r)));
  }

  /** QUI-1458: «Deshacer» what was just added, with «Entregas automáticas». */
  undoAddedItems(orderId: number, orderItemIds: number[]): Observable<unknown> {
    return this.http.post(`${environment.apiUrl}/store/orders/${orderId}/flow/items/undo-added`, {
      order_item_ids: orderItemIds,
    });
  }

  /** QUI-1192: «Entregar» a line of the attention; returns the full session, as `GET /service-sessions/:id`. */
  deliverItem(sessionId: number, itemId: number): Observable<any> {
    return this.http
      .patch<{ data?: any } | any>(`${environment.apiUrl}/store/service-sessions/${sessionId}/items/${itemId}/deliver`, {})
      .pipe(map((r) => this.unwrap(r)));
  }

  removeItem(sessionId: number, itemId: number): Observable<any> {
    return this.http.delete<{ data?: any } | any>(`${environment.apiUrl}/store/service-sessions/${sessionId}/items/${itemId}`).pipe(
      map((r) => this.unwrap(r)),
    );
  }

  setBudget(sessionId: number, amount: number, currency?: string, expectedVersion: number = 0): Observable<any> {
    // Moneda de la tienda; 'COP' solo como último recurso si aún no cargó.
    currency = currency || this.currencyService.currencyCode() || 'COP';
    return this.http.put<{ data?: any } | any>(
      `${environment.apiUrl}/store/service-sessions/${sessionId}/budget`,
      { amount, currency, expectedVersion },
    ).pipe(
      map((r) => this.unwrap(r)),
    );
  }

  /** Moves the planned end of an active session. The backend rejects conflicts with a readable message. */
  extendSession(sessionId: number, plannedEndAt: string): Observable<{ id: number; planned_end_at: string }> {
    return this.http
      .patch<{ data?: { id: number; planned_end_at: string } } | { id: number; planned_end_at: string }>(
        `${environment.apiUrl}/store/service-sessions/${sessionId}/extend`,
        { planned_end_at: plannedEndAt },
      )
      .pipe(map((r) => this.unwrap(r)));
  }

  /** Normal close (409 when a balance is pending). */
  closeSession(sessionId: number): Observable<unknown> {
    return this.http
      .patch<unknown>(`${environment.apiUrl}/store/service-sessions/${sessionId}`, { action: 'close' })
      .pipe(
        map((r) => this.unwrap(r)),
        this.depositTicket(sessionId),
        finishInBackground(),
      );
  }

  /** Admin close that leaves the balance receivable; returns the pending balance. */
  closeSessionPending(sessionId: number): Observable<{ balance_pending?: number | string }> {
    return this.http
      .post<{ data?: { balance_pending?: number | string } } | { balance_pending?: number | string }>(
        `${environment.apiUrl}/store/service-sessions/${sessionId}/close-pending`,
        {},
      )
      .pipe(
        map((r) => this.unwrap(r)),
        this.depositTicket(sessionId),
        finishInBackground(),
      );
  }

  /**
   * Al cerrar o liquidar sale el ticket de la cuenta que pagó el anticipo. Si se pierde
   * la respuesta, se relee la atención: si se liquidó antes de este intento (o el reloj del
   * equipo está corrido), se ofrece reimprimir en vez de repetirlo.
   */
  private depositTicket<T>(sessionId: number): MonoTypeOperatorFunction<T> {
    return (request$) =>
      defer(() => {
        const since = Date.now();
        return request$.pipe(
          tap({
            next: (result) => this.printDepositTicket(result),
            error: (error: unknown) =>
              void this.injector.get(SaleTicketAutoPrintService).recoverCharge(
                error,
                () =>
                  this.getSession(sessionId).pipe(
                    map((session) =>
                      session?.deposit?.settled_at
                        ? { orderIds: [session.order_id], doneAt: session.deposit.settled_at }
                        : null,
                    ),
                  ),
                { deskDeposit: true, since },
              ),
          }),
        );
      });
  }

  /** Solo si aplicó un anticipo; `no_ticket`: se pagó en línea o su ticket ya salió al cobrar. */
  private printDepositTicket(result: unknown): void {
    const { order_id, applied, no_ticket } = (result ?? {}) as {
      order_id?: number;
      applied?: number | string;
      no_ticket?: boolean;
    };
    if (Number(applied) > 0 && !no_ticket) void this.injector.get(SaleTicketAutoPrintService).afterCharge(order_id);
  }

  pauseResumeSession(sessionId: number, action: 'pause' | 'resume'): Observable<unknown> {
    return this.http.patch<unknown>(`${environment.apiUrl}/store/service-sessions/${sessionId}`, { action });
  }

  getSessionBudget(sessionId: number): Observable<{ amount: number | string; currency?: string; version?: number; is_system?: boolean } | null> {
    return this.http
      .get<{ data?: { amount: number | string; currency?: string; version?: number; is_system?: boolean } | null }>(
        `${environment.apiUrl}/store/service-sessions/${sessionId}/budget`,
      )
      .pipe(map((r) => r?.data ?? null));
  }

  /** Recharge: more deposit money received during an open session. */
  rechargeDeposit(sessionId: number, body: DepositPaymentInput): Observable<unknown> {
    return this.http
      .post<{ data?: unknown } | unknown>(`${environment.apiUrl}/store/service-sessions/${sessionId}/deposits`, body)
      .pipe(map((r) => this.unwrap(r)));
  }

  getSettlement(sessionId: number): Observable<SessionSettlementPreview> {
    return this.http
      .get<{ data?: SessionSettlementPreview } | SessionSettlementPreview>(`${environment.apiUrl}/store/service-sessions/${sessionId}/settlement`)
      .pipe(map((r) => this.unwrap(r)));
  }

  settleDeposit(sessionId: number, body: SettleSessionInput): Observable<SettleSessionResult> {
    return this.http
      .post<{ data?: SettleSessionResult } | SettleSessionResult>(`${environment.apiUrl}/store/service-sessions/${sessionId}/settle`, body)
      .pipe(
        map((r) => this.unwrap(r)),
        this.depositTicket(sessionId),
        finishInBackground(),
      );
  }

  /** S5: cancels an open session; the deposit decision is required when a balance is held. */
  cancelSession(sessionId: number, body: CancelSessionInput): Observable<unknown> {
    return this.http
      .post<{ data?: unknown } | unknown>(`${environment.apiUrl}/store/service-sessions/${sessionId}/cancel`, body)
      .pipe(map((r) => this.unwrap(r)));
  }

  /** Minimum deposit to open a session on the station (0 when it does not apply). */
  getDepositQuote(stationId: number, productId?: number | null, productVariantId?: number | null): Observable<DepositQuote> {
    let params = new HttpParams().set('station_id', String(stationId));
    if (productId) params = params.set('product_id', String(productId));
    if (productVariantId) params = params.set('product_variant_id', String(productVariantId));
    return this.http
      .get<{ data?: DepositQuote } | DepositQuote>(`${environment.apiUrl}/store/service-sessions/deposit-quote`, { params })
      .pipe(map((r) => this.unwrap(r)));
  }

  /** S2: station-type rule templates. */
  getTypeRules(): Observable<StationTypeRules[]> {
    return this.http
      .get<{ data?: StationTypeRules[] } | StationTypeRules[]>(`${this.base}/type-rules`)
      .pipe(map((r) => this.unwrap<StationTypeRules[]>(r) ?? []));
  }

  saveTypeRules(stationType: string, rules: StationTypeRulesBody): Observable<StationTypeRulesSaved> {
    return this.http
      .put<{ data?: StationTypeRulesSaved } | StationTypeRulesSaved>(`${this.base}/type-rules/${encodeURIComponent(stationType)}`, { rules })
      .pipe(map((r) => this.unwrap(r)));
  }
}
