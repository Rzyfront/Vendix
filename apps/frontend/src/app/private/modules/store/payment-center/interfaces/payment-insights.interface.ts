/** QUI-1463 · panel «Plata protegida» (`store/payment-center/insights`). */
export type BlockedReason = 'already_used' | 'no_bank_notice' | 'amount_mismatch' | 'edit_signals';
export type InsightKind = 'confirmed' | 'pending' | 'blocked';

export interface AmountCount {
  amount: number;
  count: number;
}

export interface InsightSale {
  ref: string;
  label: string;
  order_number: string | null;
  amount: number;
  at: string | null;
}

export interface InsightItem {
  kind: InsightKind;
  key: string;
  store_id: number;
  store_name: string;
  at: string;
  amount: number;
  cashier: string | null;
  can_open: boolean;
  sale: InsightSale | null;
  /** Solo en confirmados y por revisar. */
  customer?: string | null;
  bank?: string | null;
  /** Solo en frenados. */
  reason?: BlockedReason;
  /** Otros motivos del mismo comprobante. */
  also?: BlockedReason[];
  notice_amount?: number | null;
  register?: string | null;
  online?: boolean;
  used_in?: InsightSale | null;
}

export interface PaymentInsights {
  timezone: string;
  stores: { id: number; name: string }[];
  selected_store_ids: number[];
  confirmed: AmountCount & {
    refunded_count: number;
    growth_pct: number | null;
    compared_to: 'previous_day' | 'previous_month' | 'previous_period';
  };
  blocked: AmountCount;
  confirm_time: { average_seconds: number | null; count: number };
  pending: AmountCount & { oldest_at: string | null };
  reasons: (AmountCount & { reason: BlockedReason })[];
  banks: (AmountCount & { key: string; name: string })[];
  by_store: { store_id: number; name: string; confirmed: AmountCount; blocked: AmountCount }[];
  cashiers: { user_id: number; name: string; confirmed: AmountCount; blocked: AmountCount }[];
  hours: (AmountCount & { hour: number })[];
  recent_blocked: InsightItem[];
}

export interface InsightsFilters {
  date_from: string;
  date_to: string;
  store_ids?: number[];
}

export interface InsightItemsFilters extends InsightsFilters {
  kind: InsightKind;
  reason?: BlockedReason;
  bank?: string;
  cashier_id?: number;
  hour?: number;
  page?: number;
  limit?: number;
}

/** «Frenado» y nunca «fraude»: solo una persona puede decir que lo es. */
export const REASON_LABELS: Record<BlockedReason, string> = {
  already_used: 'Comprobante ya usado',
  no_bank_notice: 'Nunca llegó al banco',
  amount_mismatch: 'Valor distinto',
  edit_signals: 'Señales de edición',
};
