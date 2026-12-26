/**
 * Contract of the `dispatch_note.delivered` event (QUI-750).
 *
 * Two code paths emit this SAME event:
 *  - `'dispatch_note_flow'` — `DispatchNoteFlowService.deliver`: the remisión
 *    is delivered on its own (retail / direct delivery, post-sale).
 *  - `'route_settle'` — `RouteFlowService.markDispatchNoteDeliveredInTx`: a
 *    stop of a dispatch route (planilla DSD) is settled as delivered, which
 *    delivers the stop's remisión (emitted post-commit by `settleStop` and the
 *    batch settle).
 *
 * Listeners that must behave the same for both paths (inventory primitive,
 * order-line delivery seal, fulfillment rollup, order reconciler, accounting)
 * ignore `origin`. A listener that must act on only one path reads `origin`
 * instead of guessing where the event came from.
 *
 * Known asymmetry (deliberate, QUI-750): the dispatch ticket auto-print is NOT
 * driven by this event. It runs in the frontend at POS checkout
 * (`print_dispatch_ticket_auto_with_pos`) and in post-sale
 * (`print_dispatch_ticket_auto_on_postventa`) through
 * `shouldAutoPrintDispatchTicket`. Settling a route stop prints nothing, and
 * `print_dispatch_ticket_auto_on_postventa` does NOT apply to it. If a store
 * ever needs a ticket on route settle, add its own setting (e.g.
 * `print_dispatch_ticket_auto_on_route_settle`, default false) instead of
 * reusing the post-sale one: they are different moments.
 */
export type DispatchNoteDeliveredOrigin = 'dispatch_note_flow' | 'route_settle';

export interface DispatchNoteDeliveredEvent {
  dispatch_note_id: number;
  dispatch_number: string;
  store_id: number;
  sales_order_id: number | null;
  order_id: number | null;
  /** Which emitter produced the event. See the file docstring. */
  origin: DispatchNoteDeliveredOrigin;
  /**
   * QUI-1376 — the emitter reconciles the order itself once ALL the remisiones
   * of the batch have taken their stock out (route quick close).
   */
  defer_order_reconcile?: boolean;
  /**
   * QUI-1376 — sent again because the server stopped before finishing: a
   * listener first looks for what it already did.
   */
  replayed?: boolean;
}
