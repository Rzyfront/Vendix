import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import type { FireConfirmPayload, FireItemExclusion } from '../interfaces';
import type { FireOrderItemsResult } from '../services/kitchen-tickets.service';

/**
 * QUI-1192 — the «Enviar a cocina» rules shared by every screen that fires an order (table session, station
 * attention): one request shape and one way to announce the result, so a change reaches both.
 */

/** `POST /store/kitchen-fire` body from what `app-kitchen-confirm-modal` confirmed. */
export function buildFireOrderItemsPayload(
  orderId: number,
  orderItemIds: number[],
  confirmed: FireConfirmPayload | FireItemExclusion[] | null | undefined,
) {
  const exclusions = Array.isArray(confirmed) ? confirmed : (confirmed?.exclusions ?? []);
  const itemNotes = Array.isArray(confirmed) ? undefined : confirmed?.item_notes;
  return {
    order_id: orderId,
    order_item_ids: orderItemIds,
    // Only sent when something was excluded: the backend treats its absence as "every component checked".
    ...(exclusions.length > 0 && { exclusions }),
    ...(itemNotes && itemNotes.length > 0 && { item_notes: itemNotes }),
  };
}

export interface FireResultToast {
  success(message: string): void;
  warning(message: string): void;
}

export interface FireResultPrinter {
  printAfterFire(ticketIds: number[]): void;
}

/**
 * Success only when the backend CONFIRMS a ticket (otherwise the call no-oped, e.g. every line already fired);
 * prints the comanda (no-op on a virtual kitchen) and surfaces stock overuse warnings.
 */
export function announceFireResult(
  result: FireOrderItemsResult | null | undefined,
  toast: FireResultToast,
  printer: FireResultPrinter,
): void {
  if (result?.kitchen_ticket_id) {
    toast.success(`Enviado a cocina — ticket #${result.kitchen_ticket_id}`);
    printer.printAfterFire(result.kitchen_ticket_ids ?? [result.kitchen_ticket_id]);
  } else {
    toast.warning('No se enviaron platos a cocina (puede que ya estuvieran enviados).');
  }
  if (result?.stock_warnings?.length) {
    toast.warning(formatStockWarningSummary(result.stock_warnings));
  }
}
