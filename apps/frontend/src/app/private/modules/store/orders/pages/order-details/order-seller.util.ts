import type { Order, Payment, ReceivableCollection } from '../../interfaces/order.interface';

/**
 * QUI-1284 — presentación pura (sin DI) de «Vendedor» y «Cobrado por».
 * «Cobrado por» solo cuenta pagos ya recibidos (con `collector`).
 */

/** Texto de quién recibió un pago; null si el pago aún no se recibió. */
export function paymentCollectorLabel(
  payment: Pick<Payment, 'collector'>,
): string | null {
  const collector = payment.collector;
  if (!collector) return null;
  if (collector.kind === 'online') return 'En línea';
  if (collector.kind === 'unrecorded') return 'Sin registro';
  return collector.name?.trim() || 'Sin registro';
}

/** Quién recibió un abono de Cartera, o que salió del saldo a favor del cliente. */
export function receivableCollectionLabel(abono: ReceivableCollection): string | null {
  return abono.from_customer_credit ? 'Saldo a favor' : paymentCollectorLabel(abono);
}

/** Nombres distintos de quienes recibieron los pagos de la orden. */
export function orderCollectorNames(
  order: Pick<Order, 'payments' | 'receivable_collections'> | null | undefined,
): string[] {
  const names: string[] = [];
  const received = [
    ...(order?.payments ?? []),
    ...(order?.receivable_collections ?? []).filter((abono) => !abono.from_customer_credit),
  ];
  for (const payment of received) {
    const label = paymentCollectorLabel(payment);
    if (label && !names.includes(label)) names.push(label);
  }
  return names;
}

/** El botón «Corregir vendedor»: permiso y función encendidos. */
export function canCorrectOrderSeller(
  hasPermission: boolean,
  sellerCodeEnabled: boolean | null | undefined,
): boolean {
  return hasPermission && sellerCodeEnabled === true;
}
