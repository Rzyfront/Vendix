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

/** QUI-1378 — how far the product got; `null` = nothing was saved about it. */
export const DELIVERY_STATES = ['not_prepared', 'prepared', 'delivered'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

const DELIVERY_STATE_OF: Record<KitchenStage, DeliveryState> = {
  before_send: 'not_prepared',
  sent: 'prepared',
  ready: 'prepared',
  delivered: 'delivered',
};

export const deliveryStateOf = (stage: KitchenStage | null): DeliveryState | null =>
  stage && DELIVERY_STATE_OF[stage];

export const STAGE_STATE_LABELS: Record<KitchenStage, string> = {
  before_send: 'No se preparó',
  sent: 'Se envió a preparar',
  ready: 'Se preparó',
  delivered: 'Se entregó',
};

/** What a person says was done with a delivered and cancelled product. */
export const EXPLAINED_OUTCOMES = ['returned', 'lost', 'other'] as const;
export type ExplainedOutcome = (typeof EXPLAINED_OUTCOMES)[number];

export const EXPLAINED_OUTCOME_LABELS: Record<ExplainedOutcome, string> = {
  returned: 'Volvió a inventario',
  lost: 'Se dio de baja o se perdió',
  other: 'Otra explicación',
};

export interface ReversalExplanation {
  outcome: ExplainedOutcome;
  note: string | null;
  by: string;
  at: Date;
}

/** Rows a person can leave out of the report. */
export type ReversalTag = 'test' | 'bulk' | 'automatic';

export interface RefundedItem {
  product_id: number | null;
  product_name: string;
  quantity: number;
  amount: number;
  order_item_id: number;
  tax: number;
  stage: KitchenStage | null;
  delivered_at: Date | null;
  station: string | null;
  /** `restock`, `write_off` or `no_return`: what the refund did with stock. */
  inventory_action: string | null;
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
  /** What the customer would have paid (or got back), taxes and returned interest included. */
  amount: number;
  /** Same value before taxes, tip and interest: only for the rate over sales. */
  base: number;
  /** Taxes inside `amount`. */
  tax: number;
  at: Date;
  reason: string | null;
  reason_category: ReversalReasonCategory;
  person: ReversalPerson;
  tags: ReversalTag[];
  stage: KitchenStage | null;
  delivered_at: Date | null;
  delivered_by: string | null;
  food: FoodOutcome | null;
  /** Kitchen or bar station that prepared it. */
  station: string | null;
  /** Delivered and cancelled without a clear reason, and nobody explained it. */
  unexplained: boolean;
  explanation: ReversalExplanation | null;
  /** Recipe / purchase cost; `null` when the sale line has no cost. */
  cost: number | null;
  refund_id: number | null;
  refund_method: string | null;
  /** The methods behind «Medio de pago original», when they are known. */
  refund_paid_by: string[];
  /** Money of the refund given back by methods other than cash. */
  refund_other: number;
  /** Money of the refund given back in cash. */
  refund_cash: number;
  /** Part of that cash without its movement in any cash session. */
  refund_unrecorded: number;
  /** Minutes between collecting the sale and giving the money back. */
  minutes_since_payment: number | null;
  items: RefundedItem[];
}

export interface SalePayment {
  /** `null` = collected in Cartera, without a payment of the sale. */
  id: number | null;
  at: Date | null;
  amount: number;
  method: string | null;
  is_cash: boolean;
  /** Somebody voided the payment then, apart from cancelling its order. */
  voided_at?: Date | null;
}

export interface SaleContext {
  order_id: number;
  order_number: string;
  created_at: Date;
  state: string;
  grand_total: number;
  /** The total before refunds took products or discounts out of it. */
  sold_total: number;
  customer_name: string | null;
  seller: ReversalPerson;
  collector: ReversalPerson | null;
  paid_at: Date | null;
  payment_methods: string[];
  /** Money received for the sale, to know what had really entered. */
  payments: SalePayment[];
  /** What cancelling the sale gave back, each time it was cancelled. */
  given_back: { at: Date; amount: number }[];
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
