import type { ReversalReasonCategory } from '../../utils/reversal-reason.util';

/** Who did it. `unknown` = nothing was saved: it is never guessed. */
export interface ReversalPerson {
  /** `0` = «Sin registro», `-1` = «Automático». */
  id: number;
  name: string;
}

export const UNKNOWN_PERSON: ReversalPerson = { id: 0, name: 'Sin registro' };
export const SYSTEM_PERSON: ReversalPerson = { id: -1, name: 'Automático' };

/** When, in the life of the dish, the cancellation happened. */
export type KitchenStage = 'before_send' | 'sent' | 'ready' | 'delivered';

export const KITCHEN_STAGE_LABELS: Record<KitchenStage, string> = {
  delivered: 'Ya entregado',
  ready: 'Ya estaba listo',
  sent: 'Después de enviar',
  before_send: 'Antes de enviar',
};

export type FoodOutcome = 'lost' | 'returned';

export const FOOD_OUTCOME_LABELS: Record<FoodOutcome, string> = {
  lost: 'Se perdió',
  returned: 'Volvió a inventario',
};

/** Rows a person can leave out of the report. */
export type ReversalTag = 'test' | 'bulk' | 'automatic';

export interface RefundedItem {
  product_id: number | null;
  product_name: string;
  quantity: number;
  amount: number;
}

export interface ReversalRow {
  key: string;
  kind: 'cancellation' | 'refund';
  /** `item` whole line · `units` part of a line · `order` charges of the order · `refund`. */
  scope: 'item' | 'units' | 'order' | 'refund';
  /** The whole sale was cancelled, not just this product. */
  whole_order: boolean;
  order_id: number;
  order_item_id: number | null;
  product_id: number | null;
  product_name: string;
  quantity: number;
  /** What the customer would have paid (or got back), taxes included. */
  amount: number;
  /** Same value before taxes and tip: only for the rate over sales. */
  base: number;
  at: Date;
  reason: string | null;
  reason_category: ReversalReasonCategory;
  person: ReversalPerson;
  tags: ReversalTag[];
  stage: KitchenStage | null;
  delivered_at: Date | null;
  delivered_by: string | null;
  food: FoodOutcome | null;
  /** Recipe / purchase cost; `null` when the sale line has no cost. */
  cost: number | null;
  refund_id: number | null;
  refund_method: string | null;
  /** Minutes between collecting the sale and giving the money back. */
  minutes_since_payment: number | null;
  items: RefundedItem[];
}

export interface SaleContext {
  order_id: number;
  order_number: string;
  created_at: Date;
  state: string;
  grand_total: number;
  customer_name: string | null;
  seller: ReversalPerson;
  collector: ReversalPerson | null;
  paid_at: Date | null;
  payment_methods: string[];
  paid_in_cash: boolean;
  table_name: string | null;
  /** Closings of the cash sessions the sale went through. */
  session_closings: Date[];
}

export interface ReversalGroup {
  key: string;
  label: string;
  count: number;
  amount: number;
}

export type ReviewSignalType =
  | 'delivered_cancelled'
  | 'above_team'
  | 'same_person_near_close'
  | 'repeated_reason'
  | 'meaningless_reason';

export interface ReviewSignal {
  type: ReviewSignalType;
  title: string;
  /** Why it is worth a look, in plain words. */
  explanation: string;
  person: string;
  at: Date;
  amount: number;
  orders: Array<{ order_id: number; order_number: string }>;
}
