/** Origen de una compra. Los separados no crean orden. */
export type LoyaltySourceType = 'order' | 'layaway';

export interface LoyaltySource {
  type: LoyaltySourceType;
  id: number;
}

export interface LoyaltySaleLine {
  quantity: number;
  /** Lo cobrado por la línea: con impuestos y después de descuentos. */
  net_amount: number;
  refunded_quantity: number;
  /** Con impuestos. */
  refunded_amount: number;
  /** Unidades que cubrió un premio de fidelidad. */
  reward_units: number;
  /** Es de los productos o categorías que dan sello. */
  earns: boolean;
}

/** Lo que hay que saber de una venta para decidir sus sellos. */
export interface LoyaltySaleFacts {
  /** Borrador, cancelada o reembolsada. */
  void: boolean;
  /** Saldo por cobrar. Una transferencia «No llegó» cuenta como sin pagar. */
  balance_due: number;
  /** Cuándo quedó pagada del todo. */
  paid_at: Date | null;
  lines: LoyaltySaleLine[];
  /** Parte del total que nadie pagó porque la ruta no la entregó. */
  undelivered_amount: number;
}

export type LoyaltyEarnMode = 'purchase' | 'amount' | 'product';

export interface LoyaltyEarnRules {
  earn_mode: LoyaltyEarnMode;
  min_purchase: number;
  amount_per_stamp: number | null;
  max_stamps_per_sale: number;
  cooldown_minutes: number;
}

/** Por qué una venta no dio sello. Se guarda en `loyalty_evaluations.reason_code`. */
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
