export type LoyaltyReason =
  | 'no_program'
  | 'no_customer'
  | 'no_card'
  | 'program_inactive'
  | 'before_program'
  | 'before_card'
  | 'card_blocked'
  | 'sale_void'
  | 'not_paid'
  | 'zero_sale'
  | 'below_minimum'
  | 'below_amount'
  | 'no_products'
  | 'cooldown'
  | 'card_full';

/** Con qué se explica por qué la venta no suma. */
export interface LoyaltyReasonFacts {
  min_purchase: number;
  amount_per_stamp: number | null;
  last_stamp_at: string | null;
}

export interface LoyaltyPrize {
  reward_type: 'product' | 'percent' | 'fixed' | 'store_credit';
  reward_value: string | number | null;
  max_discount: string | number | null;
  product_name: string | null;
}

export interface LoyaltyReward extends LoyaltyPrize {
  id: number;
  product_id: number | null;
  variant_id: number | null;
  expires_at: string | null;
}

export interface LoyaltyCardProgress {
  id: number;
  stamps_balance: number;
  stamps_required: number;
  next_reward: LoyaltyPrize;
}

export interface LoyaltyPreview {
  stamps: number;
  reason: LoyaltyReason | null;
  reason_facts: LoyaltyReasonFacts | null;
  card: LoyaltyCardProgress | null;
  rewards: LoyaltyReward[];
}

export interface LoyaltySaleResult extends LoyaltyPreview {
  status: 'pending' | 'done';
  has_card: boolean;
}

export interface LoyaltySaleLine {
  product_id?: number;
  variant_id?: number;
  quantity: number;
  /** Con impuestos y antes de los descuentos de la venta. */
  total: number;
}

export interface LoyaltyPreviewRequest {
  customer_id: number;
  items: LoyaltySaleLine[];
  discounts: number;
  coupon_code?: string;
  order_id?: number;
}

export interface LoyaltyCounterStatus {
  open: boolean;
  requires_card: boolean;
  /** `null`: hoy no se dan tarjetas nuevas. */
  offer: { terms_version: string; terms: string[]; program_terms: string | null } | null;
}

export interface LoyaltyCounterCard {
  card_id: string;
  code: string;
  link_status: 'new' | 'unconfirmed' | 'confirmed' | 'revoked';
  customer: { id: number; name: string };
  holder_name: string | null;
  candidates: Array<{ id: number; name: string }>;
}

export interface LoyaltyNewCard extends LoyaltyCounterCard {
  link: { url: string; qr: string } | null;
}

export interface NewLoyaltyCardInput {
  first_name: string;
  last_name?: string;
  phone: string;
  marketing_opt_in: boolean;
  terms_version: string;
  customer_id?: number;
}

export interface PreparedLoyaltyReward {
  coupon_code: string;
  /** El producto que debe ir en la venta; `null` si descuenta un valor. */
  product_id: number | null;
  variant_id: number | null;
}

/** El cliente que ya está en la venta. */
export interface LoyaltySaleCustomer {
  id: number;
  name: string;
  phone?: string | null;
}
