import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import type { FireConfirmPayload, FireItemExclusion, FirePreview } from '../interfaces';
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
  /** QUI-1484 — avisa si las comandas de ESTE envío, que imprime el servidor, ya salieron. */
  followOrder?(orderId: number | null | undefined, ticketIds: number[]): void;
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
    const ticketIds = result.kitchen_ticket_ids ?? [result.kitchen_ticket_id];
    printer.printAfterFire(ticketIds);
    printer.followOrder?.(result.order_id, ticketIds);
  } else {
    toast.warning('No se enviaron platos a cocina (puede que ya estuvieran enviados).');
  }
  if (result?.stock_warnings?.length) {
    toast.warning(formatStockWarningSummary(result.stock_warnings));
  }
}

/**
 * QUI-1344 — envío sin ventana: dice qué platos salieron sin descontar ingredientes y por qué, los dos
 * avisos que `app-kitchen-confirm-modal` muestra por plato. Va después del envío y solo nombra lo enviado.
 */
export function announceRecipeGaps(
  preview: FirePreview | null | undefined,
  result: FireOrderItemsResult | null | undefined,
  toast: Pick<FireResultToast, 'warning'>,
): void {
  if (!result?.kitchen_ticket_id) return;
  const firedIds = result.fired_item_ids;
  const sent = (preview?.items ?? []).filter((it) => !firedIds || firedIds.includes(it.order_item_id));
  const names = (items: typeof sent) => [...new Set(items.map((it) => it.product_name))].join(', ');

  const withoutRecipe = names(sent.filter((it) => !it.has_active_recipe));
  if (withoutRecipe) {
    toast.warning(`Sin receta activa, no se descontaron ingredientes: ${withoutRecipe}.`);
  }
  const emptyRecipe = names(sent.filter((it) => it.has_active_recipe && it.components.length === 0));
  if (emptyRecipe) {
    toast.warning(
      `La receta no arroja ingredientes y no se descontó nada; revisa su rendimiento y su merma: ${emptyRecipe}.`,
    );
  }
}
