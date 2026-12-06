import { DispatchNote } from '../interfaces/dispatch-note.interface';

/**
 * «Cobrar y cerrar» (POST /dispatch-notes/:id/invoice): it does NOT issue an
 * electronic invoice. It collects the pending contra entrega balance of an
 * off-route remisión into the user's cash drawer and closes the remisión.
 * The backend projects that balance as `pending_collection_amount` (> 0 only
 * when the remisión is delivered and something is left to collect).
 */
export function pendingCollectionAmount(dn: DispatchNote | null | undefined): number {
  const amount = Number(dn?.pending_collection_amount ?? 0);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

/** The action is only offered for a delivered remisión with a balance to collect. */
export function canCollectAndClose(dn: DispatchNote | null | undefined): boolean {
  return dn?.status === 'delivered' && pendingCollectionAmount(dn) > 0;
}

export const COLLECT_AND_CLOSE_LABEL = 'Cobrar y cerrar';
export const COLLECT_AND_CLOSE_SUCCESS = 'Saldo cobrado y remisión cerrada';
export const COLLECT_AND_CLOSE_ERROR = 'No se pudo cobrar y cerrar la remisión';

/**
 * Explanation shown before confirming, with the amount already formatted.
 * `orderRef` (number of the order) is appended when there is no link to it.
 */
export function collectAndCloseMessage(
  formattedAmount: string,
  orderRef?: string | number | null,
): string {
  const order = orderRef ? `la orden #${orderRef}` : 'la orden';
  return (
    `Se cobrará el saldo pendiente de ${formattedAmount} en tu caja y la remisión quedará cerrada. ` +
    `La factura electrónica se emite desde ${order}.`
  );
}

/**
 * Legacy sales-order remisiones (`sales_order_id`) never carry a contra entrega
 * balance: closing them collects nothing and only moves the sales order to
 * `invoiced` once all its remisiones are closed. They keep a plain «Cerrar
 * remisión» action so they are not stuck in «Entregada».
 */
export function canCloseWithoutCollection(dn: DispatchNote | null | undefined): boolean {
  return dn?.status === 'delivered' && dn.sales_order_id != null;
}

export const CLOSE_LABEL = 'Cerrar remisión';
export const CLOSE_SUCCESS = 'Remisión cerrada';
export const CLOSE_ERROR = 'No se pudo cerrar la remisión';
export const CLOSE_MESSAGE =
  'La remisión quedará cerrada. No se registra ningún cobro en tu caja.';
