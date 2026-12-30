/** Shapes of `…/conversations/:id/order-draft` and `…/:id/orders` (QUI-1312). */

/** `unavailable`: the reading failed; `no_balance`: the store has no AI left. */
export type ChatOrderAiStatus = 'ok' | 'no_text' | 'no_balance' | 'unavailable';

export type ChatOrderMatchStatus = 'sure' | 'doubtful' | 'not_found';

export interface ChatOrderRef {
  order_id: number;
  order_number: string;
}

/** A product of the store that looks like what the customer wrote. */
export interface ChatOrderCandidate {
  product_id: number;
  name: string;
  /** 0-100, measured by the server against the catalog (never by the AI). */
  score: number;
  variant_id: number | null;
  option_ids: number[];
  /** What the customer wrote for each of `option_ids`. */
  matched_additions: Array<{ option_id: number; text: string }>;
  /** Add-ons the customer asked for that go to the note. */
  unmatched_additions: string[];
  /** The ones of `unmatched_additions` the product may have: the person decides. */
  review_additions: string[];
}

export interface ChatOrderDraftLine {
  key: string;
  phrase: string;
  message_id: number | null;
  /** QUI-1529 · Internal note that explained the product; it is not saved in the order. */
  internal_note?: string | null;
  product_text: string;
  variant_text: string | null;
  quantity: number;
  note: string | null;
  status: ChatOrderMatchStatus;
  additions: string[];
  candidates: ChatOrderCandidate[];
}

export interface ChatOrderDraftCustomer {
  name: string | null;
  document: string | null;
  phone: string | null;
  email: string | null;
  phrase: string | null;
  /** What was written around the phone (QUI-1516). */
  phone_phrase?: string | null;
}

export interface ChatOrderDraftDelivery {
  type: 'delivery' | 'pickup' | null;
  address: string | null;
  city: string | null;
  phrase: string | null;
  /** Municipality of the store, when the customer did not name another one. */
  area?: { city: string; state_province: string | null; country_code: string } | null;
}

export interface ChatOrderDraftPayment {
  method: string;
  amount: number | null;
  phrase: string;
  store_payment_method_id: number | null;
}

/** QUI-1516 · A service of the store that is booked, as the shared calendar needs it. */
export interface ChatBookingService {
  id: number;
  name: string;
  product_type?: string | null;
  requires_booking?: boolean | null;
  requires_station?: boolean | null;
  booking_mode?: string | null;
  /** It has professionals: it is only booked at an hour one of them is free. */
  needs_provider?: boolean;
  service_duration_minutes?: number | null;
  service_duration_unit?: string | null;
  service_pricing_type?: string | null;
  service_arrival_time?: string | null;
  rental_pricing_mode?: string | null;
  is_eligible_for_home_service?: boolean | null;
  plan_duration_days?: number | null;
  plan_departure_mode?: string | null;
  plan_min_pax?: number | null;
  plan_max_pax?: number | null;
  product_variants: Array<{
    id: number;
    name: string;
    service_pricing_type?: string | null;
    service_duration_minutes?: number | null;
  }>;
}

export interface ChatBookingTable {
  id: number;
  name: string;
  zone: string | null;
  capacity: number | null;
}

export interface ChatBookingOptions {
  services: ChatBookingService[];
  tables: ChatBookingTable[];
}

/** Reservation the messages ask for; null in whatever nobody wrote. */
export interface ChatOrderDraftReservation {
  service: string | null;
  product_id: number | null;
  /** `YYYY-MM-DD` */
  date: string | null;
  /** `HH:mm` */
  time: string | null;
  people: number | null;
  place: string | null;
  table_id: number | null;
  note: string | null;
  phrase: string;
  /** What was written where each datum comes from. */
  phrases?: Partial<Record<'service' | 'date' | 'time' | 'people' | 'place' | 'note', string>>;
}

export interface ChatBookingRef {
  booking_id: number;
  booking_number: string;
  date: string;
  start_time: string;
}

export interface ChatOrderDraft {
  conversation_id: number;
  ai_status: ChatOrderAiStatus;
  /** Voice notes, images and files: nobody reads them, the person must know. */
  skipped_messages: Array<{ message_id: number; types: string[] }>;
  existing_orders: ChatOrderRef[];
  lines: ChatOrderDraftLine[];
  /** Phrases of the products that did not fit in one order. */
  omitted_lines: string[];
  /** What the AI understood and is not written that way in the messages. */
  unconfirmed: string[];
  customer: ChatOrderDraftCustomer;
  delivery: ChatOrderDraftDelivery;
  payments: ChatOrderDraftPayment[];
  order_note: string | null;
  order_note_phrase?: string | null;
  /** Today in the store. */
  today?: string;
  reservation?: ChatOrderDraftReservation | null;
  /** Null: this person cannot create reservations. */
  booking_options?: ChatBookingOptions | null;
  /** Live reservations already made from this conversation after these messages. */
  existing_bookings?: ChatBookingRef[];
}

export interface CreateChatOrderRequest {
  message_ids: number[];
  client_request_id: string;
  confirm_duplicate?: boolean;
  agreed_payments: Array<{ store_payment_method_id: number; amount?: number }>;
  /** Same body the POS sends to save an order (`PosPaymentService.buildDraftPayload`). */
  sale: Record<string, unknown>;
}

export interface CreateChatOrderResult extends ChatOrderRef {
  /** The same request had already created it. */
  replayed: boolean;
}

export interface CreateChatBookingRequest {
  message_ids: number[];
  client_request_id: string;
  confirm_duplicate?: boolean;
  customer_id: number;
  product_id: number;
  product_variant_id?: number;
  date: string;
  start_time?: string;
  end_time?: string;
  people?: number;
  table_id?: number;
  provider_id?: number;
  station_id?: number;
  service_location_type?: 'home' | 'shop';
  departure_id?: number;
  pax_adults?: number;
  pax_children?: number;
  notes?: string;
}

export interface CreateChatBookingResult extends ChatBookingRef {
  /** The same request had already created it. */
  replayed: boolean;
}
