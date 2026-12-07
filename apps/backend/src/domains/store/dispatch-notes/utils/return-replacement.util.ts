/**
 * QUI-1127 fase 2 — reuse the customer return of a partial route delivery to
 * ship the undelivered items again WITHOUT charging the customer.
 *
 * Pure rules (no I/O) shared by `ReturnReplacementService.describe` (what the
 * detail screen shows) and `ReturnReplacementService.create` (the guard that
 * runs again inside the transaction), so the button and the API never
 * disagree.
 *
 * Chain: original remisión → customer return (`related_dispatch_id` =
 * original) → replacement remisión (`related_dispatch_id` = return,
 * subtype `customer_delivery`, reason `replacement_shipment`, all prices 0).
 */

export type ReturnReplacementBlockCode =
  | 'not_from_partial_delivery'
  | 'collected_delivered_only'
  | 'return_not_active'
  | 'already_replaced';

export type ReturnReplacementRole = 'original' | 'return' | 'replacement';

export interface ReturnReplacementNoteRef {
  id: number;
  dispatch_number: string;
  status?: string | null;
}

export interface ReturnReplacementView {
  /** Which link of the chain the requested remisión is. */
  role: ReturnReplacementRole;
  original: ReturnReplacementNoteRef | null;
  return_note: ReturnReplacementNoteRef | null;
  replacement: ReturnReplacementNoteRef | null;
  can_create: boolean;
  blocked_reason: ReturnReplacementBlockCode | null;
  /** User-facing explanation when `can_create` is false. */
  message: string | null;
}

export const RETURN_REPLACEMENT_MESSAGES: Record<
  ReturnReplacementBlockCode,
  string
> = {
  not_from_partial_delivery:
    'Solo la devolución de una entrega parcial en ruta se puede reusar para enviar la reposición.',
  collected_delivered_only:
    'El cliente pagó solo lo entregado: esta devolución no se puede reusar para enviar la reposición sin cobrar. Si va a enviar esos productos, cree una venta nueva.',
  return_not_active:
    'La devolución está anulada o en borrador: no se puede reusar para la reposición.',
  already_replaced: 'Esta devolución ya tiene un envío de reposición.',
};

export interface ReturnReplacementRuleInput {
  return_status: string;
  /** Route stop whose partial settle generated the return (null = manual return). */
  origin_stop: {
    status: string;
    partial_collection_mode: string | null;
  } | null;
  /** Non-voided replacement already created from this return. */
  active_replacement: ReturnReplacementNoteRef | null;
}

/**
 * Only a return born from a partial stop collected in FULL (the customer paid
 * everything, prepaid included — phase 1 forces `full` there) can be reused.
 * `delivered_only` means the undelivered items were never paid: shipping them
 * again for free would give them away.
 */
export function evaluateReturnReplacement(
  input: ReturnReplacementRuleInput,
): { can_create: boolean; blocked_reason: ReturnReplacementBlockCode | null } {
  const block = (code: ReturnReplacementBlockCode) => ({
    can_create: false,
    blocked_reason: code,
  });

  if (!input.origin_stop || input.origin_stop.status !== 'partial') {
    return block('not_from_partial_delivery');
  }
  if (input.origin_stop.partial_collection_mode !== 'full') {
    return block('collected_delivered_only');
  }
  if (input.return_status !== 'confirmed' && input.return_status !== 'received') {
    return block('return_not_active');
  }
  if (input.active_replacement) return block('already_replaced');
  return { can_create: true, blocked_reason: null };
}

export interface ReturnLineForReplacement {
  product_id: number;
  product_variant_id: number | null;
  location_id: number | null;
  dispatched_quantity: number;
}

/**
 * Replacement lines: same product, variant and quantity as each return line
 * (restocked AND discarded units — the customer is owed all of them), shipped
 * from the line's own location, at price 0 (no discount, no tax).
 */
export function buildReplacementLines(
  lines: ReadonlyArray<ReturnLineForReplacement>,
  fallback_location_id: number | null,
) {
  return lines
    .filter((l) => l.dispatched_quantity > 0)
    .map((l) => ({
      product_id: l.product_id,
      product_variant_id: l.product_variant_id,
      location_id: l.location_id ?? fallback_location_id,
      ordered_quantity: l.dispatched_quantity,
      dispatched_quantity: l.dispatched_quantity,
      unit_price: 0,
      discount_amount: 0,
      tax_amount: 0,
      total_price: 0,
    }));
}

/** True when a draft line edit would charge money on a replacement remisión. */
export function replacementLinesChargeMoney(
  items: ReadonlyArray<{
    unit_price?: number | string | null;
    discount_amount?: number | string | null;
    tax_amount?: number | string | null;
  }>,
): boolean {
  return items.some(
    (i) =>
      Number(i.unit_price || 0) !== 0 ||
      Number(i.discount_amount || 0) !== 0 ||
      Number(i.tax_amount || 0) !== 0,
  );
}
