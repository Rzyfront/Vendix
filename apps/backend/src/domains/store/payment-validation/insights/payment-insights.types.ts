/**
 * QUI-1463 — panel «Plata protegida»: lo confirmado por transferencia y los
 * intentos que se frenaron. Solo lectura.
 */
export const INSIGHTS_PERMISSION = 'store:payments:view';

/** Motivos de un intento frenado, en el orden del panel. */
export const BLOCKED_REASONS = ['already_used', 'no_bank_notice', 'amount_mismatch', 'edit_signals'] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

export const INSIGHT_KINDS = ['confirmed', 'pending', 'blocked'] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];

/** Un pago sin banco conocido o sin persona que lo registró. */
export const NO_BANK = 'none';
export const NO_CASHIER = 0;

export interface AmountCount {
  amount: number;
  count: number;
}

export interface InsightStore {
  id: number;
  name: string;
}

export type ComparedTo = 'previous_day' | 'previous_month' | 'previous_period';

export interface InsightsOverview {
  /** Zona horaria con la que se cortaron los días. */
  timezone: string;
  stores: InsightStore[];
  selected_store_ids: number[];
  confirmed: AmountCount & {
    /** Pagos confirmados que después tuvieron devolución, total o parcial. */
    refunded_count: number;
    /** `null` = el periodo anterior no tuvo pagos confirmados. */
    growth_pct: number | null;
    compared_to: ComparedTo;
  };
  /** Comprobantes frenados: cada uno cuenta una vez aunque tenga varios motivos. */
  blocked: AmountCount;
  /** Desde que se subió el comprobante; `null` = ninguno tenía comprobante. */
  confirm_time: { average_seconds: number | null; count: number };
  /** Lo que hoy espera revisión: igual que «Por validar», sin importar el periodo. */
  pending: AmountCount & { oldest_at: string | null };
  /** Por motivo: un mismo comprobante puede tener más de uno, así que pueden sumar más que `blocked`. */
  reasons: Array<AmountCount & { reason: BlockedReason }>;
  banks: Array<AmountCount & { key: string; name: string }>;
  by_store: Array<{ store_id: number; name: string; confirmed: AmountCount; blocked: AmountCount }>;
  cashiers: Array<{ user_id: number; name: string; confirmed: AmountCount; blocked: AmountCount }>;
  /** Intentos frenados por hora de la tienda (0 a 23); solo las horas con alguno. */
  hours: Array<AmountCount & { hour: number }>;
  recent_blocked: BlockedItem[];
}

/** Una venta relacionada con un pago o con un intento. */
export interface InsightSale {
  ref: string;
  /** «Mesa 4», «Orden 1024» o «Enlace de pago». */
  label: string;
  order_number: string | null;
  amount: number;
  at: string | null;
}

interface ItemBase {
  key: string;
  store_id: number;
  store_name: string;
  at: string;
  amount: number;
  cashier: string | null;
  /** El detalle solo se abre en la tienda en la que se está trabajando. */
  can_open: boolean;
}

export interface PaymentItem extends ItemBase {
  kind: 'confirmed' | 'pending';
  sale: InsightSale;
  customer: string | null;
  bank: string | null;
}

export interface BlockedItem extends ItemBase {
  kind: 'blocked';
  reason: BlockedReason;
  /** Otros motivos por los que se frenó el mismo comprobante. */
  also: BlockedReason[];
  /** Valor que dice el banco, si el intento traía otro. */
  notice_amount: number | null;
  register: string | null;
  online: boolean;
  /** Venta en la que se intentó usar. */
  sale: InsightSale | null;
  /** Venta en la que ese pago ya se había usado. */
  used_in: InsightSale | null;
}

export type InsightItem = PaymentItem | BlockedItem;

/** Fila de `payment_blocked_attempts` que usa el panel. */
export interface BlockedAttemptRow {
  id: number;
  store_id: number;
  reason: BlockedReason;
  channel: string | null;
  amount: number;
  notice_amount: number | null;
  payment_ref: string | null;
  conflicting_payment_ref: string | null;
  check_id: number | null;
  receipt_sha256: string | null;
  /** Quien hizo la venta; sin venta, quien preguntó. `NO_CASHIER` = nadie. */
  cashier_id: number;
  cash_session_id: number | null;
  occurred_at: Date;
}
