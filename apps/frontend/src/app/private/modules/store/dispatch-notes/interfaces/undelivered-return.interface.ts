import type { ReturnReplacementView } from './dispatch-note.interface';

/** Qué falta con lo que volvió de una entrega parcial ya facturada (QUI-1383). */
export type UndeliveredReturnStatus =
  | 'pending'
  | 'replacement_pending'
  | 'replacement_open'
  | 'note_open'
  | 'refund_due';

export interface UndeliveredReturn {
  id: number;
  dispatch_number: string;
  status: UndeliveredReturnStatus;
  order: { id: number; order_number: string };
  route: { id: number; route_number: string };
  dispatch_note: { id: number; dispatch_number: string };
  invoice: { id: number; invoice_number: string } | null;
  credit_note: { id: number; invoice_number: string; status: string } | null;
  replacement: ReturnReplacementView | null;
  items: { product_name: string; quantity: number }[];
  tax_amount: number | null;
  total_amount: number | null;
  /** Venta a crédito: cuánto baja la deuda con la nota. */
  debt_reduction: number;
  /** Lo que queda por devolverle al cliente. */
  refund_due: number;
  can_credit: boolean;
  credit_blocked_reason: string | null;
  can_replace: boolean;
  /** Lo que se repondría, solo si es menos de lo que volvió. */
  replace_items?: { product_name: string; quantity: number }[] | null;
}

export type UndeliveredReturnChoice = 'credit_note' | 'replacement' | 'later';
