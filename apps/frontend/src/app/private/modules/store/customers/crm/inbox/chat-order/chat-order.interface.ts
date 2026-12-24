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
