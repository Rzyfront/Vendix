import type { PreCuentaDoc } from '../../../../../pos/services/pos-pre-cuenta-print.service';
import type { OrderPaymentPaidLine } from '../../../../../orders/components/order-payment-modal/order-payment-modal.component';
import type { SessionAccountPart, SessionCharge } from '../../service-stations.service';

/** Order fields the pre-bill reads from the session account. */
export interface PreBillOrder {
  grand_total: number | string;
  tax_amount?: number | string | null;
  /** Tip already inside `grand_total` (e.g. from a voided charge). */
  tip_amount?: number | string | null;
  order_items?: {
    product_name: string;
    quantity: number | string;
    total_price: number | string;
    final_unit_price?: number | string | null;
    cancelled_at?: string | null;
  }[];
}

const num = (value: unknown): number => Number(value ?? 0) || 0;
const money = (value: number): number => Math.round(value * 100) / 100;

/**
 * QUI-1169: anticipo and abonos already settled on `orderId`, for the pay modal. With `heldApplied` > 0 (the
 * session account is the one charged) the anticipo still held is listed too, for the part it pays: it is
 * applied to the account when the payment is confirmed, never when the modal opens.
 */
export function sessionPaidLines(
  charge: SessionCharge | null | undefined,
  orderId: number | null | undefined,
  heldApplied = 0,
): OrderPaymentPaidLine[] {
  if (orderId == null) return [];
  const lines = charge?.lines ?? [];
  const settled = lines
    .filter((line) => !line.pending && line.order_id === orderId)
    .map((line) => ({ label: line.label, method: line.method, amount: num(line.amount) }));
  const held = lines.find((line) => line.pending);
  if (held && heldApplied > 0) settled.push({ label: held.label, method: held.method, amount: money(heldApplied) });
  return settled;
}

/** QUI-1169 r1: part of the held anticipo that pays the session account balance (`remaining`). */
export function heldDepositApplicable(charge: SessionCharge | null | undefined, remaining: number): number {
  return money(Math.max(0, Math.min(num(charge?.deposit_held), Math.max(0, remaining))));
}

/**
 * QUI-1169: pre-bill of a station session in the POS/table ticket model: what was consumed
 * (plus the separate rental order), the anticipo with its method, the abonos and the balance.
 * Without the backend charge summary the balance falls back to `fallbackDue`.
 */
export function buildSessionPreBill(input: {
  order: PreBillOrder;
  rental: SessionAccountPart | null | undefined;
  charge: SessionCharge | null | undefined;
  customerName: string | null;
  fallbackDue: number;
}): PreCuentaDoc {
  const { order, rental, charge } = input;
  const lines = (order.order_items ?? [])
    .filter((item) => !item.cancelled_at)
    .map((item) => ({
      qty: num(item.quantity),
      name: item.product_name,
      total: item.final_unit_price != null ? money(num(item.final_unit_price) * num(item.quantity)) : num(item.total_price),
    }));
  if (rental && num(rental.total) > 0) lines.push({ qty: 1, name: 'Alquiler', total: num(rental.total) });
  const fee = num(charge?.reservation_fee);
  if (fee > 0) lines.push({ qty: 1, name: 'Gastos de reserva', total: fee });
  const total = charge ? num(charge.total) : money(num(order.grand_total) + num(rental?.total));
  const taxAmount = num(order.tax_amount);
  const tip = num(order.tip_amount);
  return {
    title: 'PRECUENTA',
    customerName: input.customerName,
    lines,
    subtotal: Math.max(0, money(total - taxAmount - tip)),
    discount: 0,
    taxAmount,
    withholding: 0,
    ...(tip > 0 ? { tip } : {}),
    total,
    payments: (charge?.lines ?? []).map((line) => ({ label: line.label, method: line.method, amount: num(line.amount) })),
    due: charge ? num(charge.due) : input.fallbackDue,
  };
}
