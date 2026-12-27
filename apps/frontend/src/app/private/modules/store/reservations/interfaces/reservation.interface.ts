export interface Booking {
  id: number;
  store_id: number;
  customer_id: number;
  /** null for a station-only booking (QUI-1167): the space is reserved without a service. */
  product_id: number | null;
  product_variant_id?: number | null;
  booking_number: string;
  date: string;
  start_time: string;
  end_time: string;
  /** Day the booking ends when it crosses midnight (S21); null/absent = same day. */
  end_date?: string | null;
  /** Booking without an end (D9). */
  is_open_ended?: boolean;
  /** QUI-1060: plan departure the booking holds seats on, and the group size. */
  departure_id?: number | null;
  pax_adults?: number | null;
  pax_children?: number | null;
  status: BookingStatus;
  channel: string;
  notes?: string;
  internal_notes?: string;
  order_id?: number;
  table_id?: number | null;
  table?: { id: number; name: string; zone?: string | null; status?: string } | null;
  created_by_user_id?: number;
  created_at: string;
  updated_at: string;
  customer?: { id: number; first_name: string; last_name: string; email: string; phone?: string };
  /** Contact typed at a guest booking (no session); shown before the profile's data, never copied onto it. */
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  /** null/absent for a station-only booking (QUI-1167). */
  product?: null | { id: number; name: string; service_duration_minutes?: number; image_url?: string; base_price?: number; is_consultation?: boolean; requires_station?: boolean; booking_mode?: string };
  product_variant?: { id: number; name?: string; sku?: string };
  created_by?: { id: number; first_name: string; last_name: string };
  order?: BookingOrderSummary;
  provider_id?: number;
  station_id?: number;
  /** Open station session (service session) attending this booking; null/absent when there is none (QUI-1190). */
  active_session_id?: number | null;
  provider?: { id: number; display_name?: string; avatar_url?: string; is_active?: boolean; user?: { first_name: string | null; last_name: string | null } | null; employee?: { first_name: string; last_name: string } | null };
  checked_in_at?: string;
  confirmation_requested_at?: string;
  confirmation_deadline?: string;
  data_collection_submissions?: any[];
  metadata_snapshot?: any;
  consultation_notes?: any[];
  /** Recurring series the booking belongs to (S19) and its position (0-based); absent for a single booking. */
  series_id?: number | null;
  series_index?: number | null;
  /** Size of the series, for the "Serie i/n" badge. */
  series?: { id: number; occurrences: number; frequency: 'daily' | 'weekly' | string } | null;
  /** Deposit block of the detail endpoint and of the create answer; null when the booking never had one (S15). */
  deposit?: BookingDeposit | null;
  /** "Cobro para reservar" block of the detail endpoint; null/absent when the booking has no charge. */
  prepay?: BookingPrepay | null;
  /** Path of the payment page (`/pagar/:token`) returned when a `link` deposit was created. */
  payment_path?: string | null;
  /** Absolute payment page on the store's public domain; null when the store has none. */
  payment_url?: string | null;
}

/** `order` block of the booking detail; Decimal fields may arrive as strings. */
export interface BookingOrderSummary {
  id: number;
  order_number: string;
  state?: string;
  grand_total?: number | string;
  total_paid?: number | string;
  remaining_balance?: number | string;
}

/** Body of `POST /store/reservations/:id/charges`. */
export interface AddBookingChargeDto {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
}

/** `deposit` block of a booking (field names mirror `BookingDepositBlock` of the backend). */
export interface BookingDeposit {
  required: number | null;
  received: number;
  balance: number;
  pending_request: {
    payment_request_id: number;
    amount: number;
    status: string;
    expires_at: string | null;
  } | null;
  decision_due_at: string | null;
  /** QUI-1283: station rules that explain the deposit; absent when the station asks none. */
  terms?: {
    policy: 'optional' | 'required';
    leftover_policy: 'refund_or_credit' | 'minimum_spend';
    accumulates_consumption: boolean;
  };
}

/** `prepay` block of the booking detail (mirrors `RentalPrepayService.summary` of the backend). */
export interface BookingPrepay {
  paid_amount: number;
  order_total: number;
  remaining: number;
  /** QUI-1166: least the booking must have paid (the station's deposit or "cobro para reservar"). */
  min_amount?: number;
  /** QUI-1166: most that can be paid now (what the order still owes of the rental); 0 when nothing is payable. */
  payable_max?: number;
  pending_request: {
    payment_request_id: number;
    amount: number;
    status: string;
    expires_at: string | null;
  } | null;
}

/** Body of `POST :id/prepay-payment`: the prepay collected in person. */
export interface RegisterPrepayPaymentInput {
  store_payment_method_id: number;
  bank_account_id?: number;
  amount?: number;
  reference?: string;
  /** One per dialog open: a double submit registers a single payment. */
  request_id?: string;
}

/** Body of `POST :id/deposit-payment` (QUI-1166 «Registrar anticipo»): the consumable deposit received in person. */
export interface RegisterBookingDepositInput {
  amount: number;
  /** Canonical method type of the chosen store payment method (cash, card, bank_transfer...). */
  method?: string;
  store_payment_method_id?: number;
  /** `bank_accounts.id` the customer transferred to (transfer methods only). */
  bank_account_id?: number;
  /** One per dialog open: a double submit registers a single deposit. */
  request_id: string;
}

export type CancelLeftoverAction = 'refund' | 'credit' | 'retain';

/** Deposit taken with an admin booking: `desk` = received now, `link` = payment page + held slot. */
export interface BookingDepositInput {
  amount: number;
  mode: 'desk' | 'link';
  method?: string;
  store_payment_method_id?: number;
  /** `bank_accounts.id` of a transfer received now (`desk` mode). */
  bank_account_id?: number;
  request_id: string;
}

export type DepositRefundMethod = 'cash' | 'bank_transfer' | 'card' | 'wompi';
export type DepositDecisionAction = 'retain' | 'reschedule' | 'refund' | 'credit';

export interface CancelBookingInput {
  leftover_action?: CancelLeftoverAction;
  refund_method?: DepositRefundMethod;
  /** Idempotency key: one per dialog open. */
  request_id?: string;
}

export interface DepositDecisionInput {
  action: DepositDecisionAction;
  /** Idempotency key: one per dialog open. */
  request_id: string;
  refund_method?: DepositRefundMethod;
  store_payment_method_id?: number;
  /** Retain only this part (retain); absent = all. The rest stays as the customer's credit. */
  retain_amount?: number;
  new_date?: string;
  new_start_time?: string;
  new_end_time?: string;
}

export type BookingStatus = 'pending' | 'confirmed' | 'arriving' | 'attending' | 'in_progress' | 'completed' | 'cancelled' | 'no_show';

/**
 * One entry returned by `GET /store/reservations/queue`. Each booking in
 * `arriving` or `attending` status is ranked by ABS(starts_at - arrival_at),
 * with priority + created_at as tiebreakers.
 */
/** Fila del tablero de la pestaña Cola. */
export interface QueueBoardRow {
  booking_id: number;
  booking_number: string;
  customer_name: string;
  /** Partes del nombre: el monitor público usa primer nombre + inicial. */
  customer_first_name: string | null;
  customer_last_name: string | null;
  service_name: string | null;
  provider_name: string | null;
  status: 'confirmed' | 'arriving' | 'attending';
  checked_in: boolean;
  start_time: string;
  end_time: string;
  starts_at: string;
  arrival_at: string | null;
  /** Minutos hasta el inicio; negativo si la hora ya pasó. */
  minutes_to_start: number;
  priority: number;
  /**
   * QUI-1151: la orden de la reserva está cancelada. Se lista tachada con
   * «Orden cancelada» y nunca es la siguiente en atención. Opcional para
   * tolerar un backend anterior.
   */
  order_cancelled?: boolean;
}

/** Tablero del día de la pestaña Cola (solo lectura). */
export interface QueueBoard {
  day: string;
  generated_at: string;
  in_service: QueueBoardRow[];
  waiting: QueueBoardRow[];
  upcoming: QueueBoardRow[];
}

export interface QueueEntry {
  booking_id: number;
  booking_number: string;
  customer_id: number;
  provider_id: number | null;
  starts_at: string;
  target_time: string;
  arrival_at: string;
  score: number;        // milliseconds of (target - arrival). Lower = closer.
  priority: number;     // manual override. 0 = default.
}

/**
 * One day of the store's single schedule (`settings.pos.business_hours`, the
 * same one Settings → Sales edits). The store availability service intersects
 * provider schedules against these windows so a provider can't be booked
 * outside the store's open hours.
 */
export interface BusinessHoursRow {
  day_of_week: number;       // 0 = Sunday, 6 = Saturday
  start_time: string | null; // HH:mm in 24h, null when closed
  end_time: string | null;   // end <= start ends the next day; 00:00-00:00 = 24 h
  is_active: boolean;
  /** Every block of the day (split shift). Sent and returned by the API. */
  blocks?: Array<{ start_time: string; end_time: string }>;
  /** Read-only: the day is the explicit 00:00-00:00 block. */
  is_24h?: boolean;
}

export interface BookingStats {
  today_count: number;
  pending_count: number;
  confirmed_count: number;
  cancellation_rate: number;
  no_show_rate: number;
}

export interface AvailabilitySlot {
  date: string;
  start_time: string;
  end_time: string;
  available_providers: AvailableProvider[];
  total_available: number;
  is_booked?: boolean;
}

export interface ProviderDateInfo {
  date: string;
  day_of_week: number;
  has_schedule: boolean;
  /** QUI-972: free slots for the service on that day (present when product_id is sent). */
  available_slot_count?: number;
  booking_count: number;
  bookings: Array<{
    id: number;
    start_time: string;
    end_time: string;
    status: string;
    customer_name: string;
    service_name: string;
  }>;
}

export interface BookingQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: BookingStatus;
  customer_id?: number;
  product_id?: number;
  channel?: string;
  date_from?: string;
  date_to?: string;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface CreateBookingDto {
  customer_id: number;
  product_id: number;
  product_variant_id?: number;
  date: string;
  /** Last day of a multi-day service (unit `day`); plans compute it server-side. */
  end_date?: string;
  /** Optional for day-long services: the backend derives it (QUI-1090 B6). */
  start_time?: string;
  end_time?: string;
  channel?: string;
  notes?: string;
  provider_id?: number;
  station_id?: number;
  /** QUI-1165: where the service happens, as the POS configurator chose it. */
  service_location_type?: 'home' | 'shop';
  /** QUI-1060 plan booking: chosen departure and group size. */
  departure_id?: number;
  pax_adults?: number;
  pax_children?: number;
  skip_availability_check?: boolean;
  skip_order_creation?: boolean;
  deposit?: BookingDepositInput;
  /**
   * QUI-1158/QUI-1165: authorized edited final price of the booking's order (taxes
   * included). Same rule as the POS line: `allow_pos_price_override` +
   * `store:pos:price_override`; the server checks it again.
   */
  final_unit_price?: number;
  price_override_reason?: string;
}

export interface RescheduleBookingDto {
  date: string;
  start_time: string;
  end_time: string;
  /** QUI-972: move the booking to another professional. */
  provider_id?: number;
}

/**
 * Appointment redesign phase 2 — pending reschedule request when
 * `settings.reservations.allow_direct_reschedule === false`. The admin
 * sees the queue in `RescheduleRequestsPanel` and approves/rejects.
 */
export type RescheduleRequestStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'cancelled';

export interface RescheduleRequestBooking {
  id: number;
  booking_number: string;
  date: string;
  start_time: string;
  end_time: string;
  customer: {
    id: number;
    first_name: string;
    last_name: string;
    email: string | null;
    phone: string | null;
  };
  product: { id: number; name: string } | null;
  provider: { id: number; display_name: string } | null;
}

export interface RescheduleRequest {
  id: number;
  store_id: number;
  booking_id: number;
  requested_date: string;
  requested_start_time: string;
  requested_end_time: string;
  requested_by_user_id: number | null;
  requested_by_customer_id: number | null;
  requested_at: string;
  reason: string | null;
  status: RescheduleRequestStatus;
  decided_by_user_id: number | null;
  decided_at: string | null;
  decision_reason: string | null;
  booking: RescheduleRequestBooking;
  requested_by_user?: { id: number; first_name: string; last_name: string } | null;
  decided_by_user?: { id: number; first_name: string; last_name: string } | null;
}

export interface CreateRescheduleRequestDto {
  date: string;
  start_time: string;
  end_time: string;
  reason?: string;
}

export interface DecideRescheduleRequestDto {
  decision_reason?: string;
}

export type CalendarViewMode = 'month' | 'week' | 'day';

export interface CalendarDateData {
  date: string;
  bookings: Booking[];
  isToday: boolean;
  isCurrentMonth: boolean;
}

// ===== Provider availability overview =====

export interface ProviderAvailabilityDay {
  date: string;
  total_slots: number;
  booked_slots: number;
  free_slots: number;
  occupancy_pct: number;
}

export interface ProviderAvailabilityRow {
  provider_id: number;
  display_name: string;
  avatar_url: string | null;
  total_slots: number;
  booked_slots: number;
  free_slots: number;
  occupancy_pct: number;
  days: ProviderAvailabilityDay[];
}

export interface ProviderAvailabilityTotals {
  total_slots: number;
  booked_slots: number;
  free_slots: number;
  occupancy_pct: number;
  most_loaded_provider_id: number | null;
  most_loaded_provider_name: string | null;
  average_occupancy_pct: number;
}

export interface ProviderAvailabilityOverview {
  date_from: string;
  date_to: string;
  slot_minutes: number;
  providers: ProviderAvailabilityRow[];
  totals: ProviderAvailabilityTotals;
}

export interface AvailabilityOverviewQuery {
  date_from: string;
  date_to: string;
  provider_id?: number;
  product_id?: number;
  slot_minutes?: number;
}

export type AvailableProviderUser = ProviderUser;

export interface ProviderUser {
  id: number;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  avatar_url: string | null;
}

export interface ServiceProvider {
  id: number;
  store_id: number;
  employee_id: number | null;
  user_id: number | null;
  is_active: boolean;
  display_name?: string;
  avatar_url?: string;
  bio?: string;
  sort_order: number;
  /** Preferred station (S10): booking with this provider tries it first. */
  default_station_id?: number | null;
  /**
   * true = works the store hours (read live from the store settings);
   * false = own weekly schedule. Absent (older API) reads as true.
   */
  uses_store_hours?: boolean;
  /**
   * QUI-1168: true = can be booked at the same time in several services
   * (no overlap limit). Absent (older API) reads as false.
   */
  allows_concurrent_services?: boolean;
  /** Detail only: the provider has active own schedule rows saved. */
  has_own_schedule?: boolean;
  employee?: { id: number; first_name: string; last_name: string; position?: string } | null;
  user?: ProviderUser | null;
  services?: ProviderServiceAssignment[];
  schedules?: ProviderSchedule[];
  exceptions?: ProviderException[];
}

export interface ProviderServiceAssignment {
  id: number;
  provider_id: number;
  product_id: number;
  product?: { id: number; name: string; base_price?: number; service_duration_minutes?: number };
}

/** QUI-1425: result of assigning/removing several services of a provider at once. */
export interface BulkProviderServicesResult {
  total: number;
  successful: number;
  failed: number;
  results: { product_id: number; status: 'ok' | 'error'; code?: string; message?: string }[];
  /** Assignments of the provider after the change. */
  services: ProviderServiceAssignment[];
}

export interface ProviderSchedule {
  id: number;
  provider_id: number;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_active: boolean;
  /** The block comes from the store hours (read-only here, edited in the store hours). */
  inherited?: boolean;
}

export interface ProviderException {
  id: number;
  provider_id: number;
  date: string;
  is_unavailable: boolean;
  custom_start_time?: string;
  custom_end_time?: string;
  reason?: string;
}

export interface AvailableProvider {
  id: number;
  display_name: string;
  avatar_url?: string;
}

/**
 * QUI-1157 — professionals free at the exact time of a booking about to be made
 * (`GET availability/:productId/free-providers`). `checked: false` = saving does
 * not check the agenda for this service (free booking, group package, no active
 * professional): any professional of the service can be chosen.
 */
export interface FreeProvidersAtTime {
  checked: boolean;
  providers: AvailableProvider[];
}

/**
 * QUI-1123 pulido — appointments of the chosen professional that a booking saved
 * without checking the agenda overlaps (`GET availability/:productId/provider-conflicts`).
 */
export interface ProviderConflictsAtTime {
  provider_name: string | null;
  conflicts: Array<{
    id: number;
    booking_number: string;
    date: string;
    end_date: string | null;
    start_time: string;
    end_time: string;
    customer_name: string;
    service_name: string;
  }>;
}
