/** Notas del movimiento de las ventas que sacan inventario sin asiento de costo. */
export const ITEM_DELIVERY_NOTE = 'Entrega de item de orden';
export const DIGITAL_PAYMENT_SALE_NOTE = 'POS Sale (pago digital confirmado)';
export const SPLIT_ACCOUNTS_SALE_NOTE = 'POS Sale (cuentas financieras cobradas)';
export const UNBOOKED_SALE_NOTES: readonly string[] = [
  ITEM_DELIVERY_NOTE,
  DIGITAL_PAYMENT_SALE_NOTE,
  SPLIT_ACCOUNTS_SALE_NOTE,
];

/** Notas de las entregas que asientan lo fabricado con su orden de producción. */
export const PRODUCTION_COST_NOTES: readonly string[] = [
  'Order completed',
  'Order delivered',
  'Producción #',
];

/** Nota de los movimientos con que sale una remisión. */
export const deliveryNoteOf = (dispatch_note_id: number): string =>
  `Despacho remisión #${dispatch_note_id}`;

/** La remisión que nombra esa nota, si es de una. */
export const dispatchOfNote = (notes: string): number | null => {
  const id = /^Despacho remisión #(\d+)/.exec(notes)?.[1];
  return id ? Number(id) : null;
};

/** Nota de los movimientos con que sale una reposición sin cobro (QUI-1402). */
export const replacementNoteOf = (order_number: string): string =>
  `Reposición sin cobro del pedido ${order_number}`;
