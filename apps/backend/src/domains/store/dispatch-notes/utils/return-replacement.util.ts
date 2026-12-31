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
 *
 * Destination (Rafael, 7-dic): the admin picks where the replacement goes.
 *   - `original_order` (default): the $0 remisión is ALSO linked to the
 *     original order (`order_id`) so it shows in that order's detail. Every
 *     order-side effect (reservation, stock commit matcher, order state,
 *     fulfillment, COD collection, void release) treats it as standalone via
 *     `ANNEXED_REPLACEMENT_WHERE` / `isAnnexedReplacementNote`.
 *   - `new_order`: a new sales order of the same customer with the returned
 *     items — $0 lines when the customer already paid them, normal price when
 *     the stop collected only what was delivered.
 *   - `standalone`: the $0 remisión linked only to the return.
 */

import type { Prisma } from '@prisma/client';

export const REPLACEMENT_DESTINATIONS = [
  'original_order',
  'new_order',
  'standalone',
] as const;
export type ReplacementDestination = (typeof REPLACEMENT_DESTINATIONS)[number];

/**
 * A replacement remisión of a customer return: `customer_delivery` with reason
 * `replacement_shipment`, related to a `customer_return`, and none of its lines
 * tied to an order line. When it carries `order_id` (destination
 * `original_order`) it is only ANNEXED for traceability: the order must not
 * react to it. Lines created from an order always carry `sales_order_item_id`,
 * so a regular from-order remisión with that reason keeps its order effects.
 */
export const ANNEXED_REPLACEMENT_WHERE = {
  subtype: 'customer_delivery',
  reason: 'replacement_shipment',
  related_dispatch: { is: { subtype: 'customer_return' } },
  dispatch_note_items: { none: { sales_order_item_id: { not: null } } },
} satisfies Prisma.dispatch_notesWhereInput;

/**
 * Where-fragment that EXCLUDES annexed replacements. `reason: null` is listed
 * on its own because `NOT (reason = …)` is NULL (not true) for null reasons.
 */
export const NOT_ANNEXED_REPLACEMENT_WHERE = {
  OR: [{ reason: null }, { NOT: ANNEXED_REPLACEMENT_WHERE }],
} satisfies Prisma.dispatch_notesWhereInput;

type CountClient = {
  dispatch_notes: {
    count(args: { where: Prisma.dispatch_notesWhereInput }): Promise<number>;
  };
};

/** True when remisión `id` is a replacement annexed to an order for traceability only. */
export async function isAnnexedReplacementNote(
  client: CountClient,
  id: number,
): Promise<boolean> {
  const n = await client.dispatch_notes.count({
    where: { id, order_id: { not: null }, ...ANNEXED_REPLACEMENT_WHERE },
  });
  return n > 0;
}

/**
 * Synchronous twin of `ANNEXED_REPLACEMENT_WHERE` for projections that already
 * hold the row (the related remisión's subtype is not loaded there, so a
 * `replacement_shipment` related to another remisión with no order-line link
 * is enough). Lines are checked only when the caller loaded them.
 */
export function looksLikeAnnexedReplacement(note: {
  subtype?: string | null;
  reason?: string | null;
  related_dispatch_id?: number | null;
  dispatch_note_items?: ReadonlyArray<{ sales_order_item_id?: number | null }> | null;
}): boolean {
  return (
    note.subtype === 'customer_delivery' &&
    note.reason === 'replacement_shipment' &&
    note.related_dispatch_id != null &&
    !(note.dispatch_note_items ?? []).some((i) => i.sales_order_item_id != null)
  );
}

/** Stable marker written in `orders.internal_notes` of a replacement sales order. */
export function replacementOrderMarker(return_id: number): string {
  return `[reposicion-devolucion:${return_id}]`;
}

export type ReturnReplacementBlockCode =
  | 'not_from_partial_delivery'
  | 'collected_delivered_only'
  | 'return_not_active'
  | 'already_replaced'
  | 'credited'
  | 'refunded'
  | 'no_original_order';

export type ReturnReplacementRole = 'original' | 'return' | 'replacement';

export interface ReturnReplacementNoteRef {
  id: number;
  dispatch_number: string;
  status?: string | null;
}

export interface ReturnReplacementOrderRef {
  id: number;
  order_number: string;
  state?: string | null;
}

export interface ReturnReplacementView {
  /** Which link of the chain the requested remisión is. */
  role: ReturnReplacementRole;
  original: ReturnReplacementNoteRef | null;
  return_note: ReturnReplacementNoteRef | null;
  replacement: ReturnReplacementNoteRef | null;
  /** Sales order the active replacement went to (annexed or new). */
  replacement_order: ReturnReplacementOrderRef | null;
  /** Order of the original remisión (destination `original_order`). */
  original_order: ReturnReplacementOrderRef | null;
  /** True when at least one destination is available. */
  can_create: boolean;
  /**
   * Units still owed per return line, in order: without the ones already
   * refunded or credited. Absent = all of them.
   */
  owed_units?: number[];
  destinations: Record<ReplacementDestination, ReplacementDestinationOption>;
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
    'El cliente pagó solo lo entregado: la reposición no se puede enviar sin cobrar. Anéxela a una orden de venta nueva para cobrarla como una venta normal.',
  return_not_active:
    'La devolución está anulada o en borrador: no se puede reusar para la reposición.',
  already_replaced: 'Esta devolución ya tiene un envío de reposición.',
  credited: 'Estos productos ya se descontaron de la factura con una nota crédito.',
  refunded: 'El dinero de estos productos ya se le devolvió al cliente con un reembolso.',
  no_original_order:
    'La remisión original no pertenece a una orden: elija otro destino para la reposición.',
};

export interface ReplacementDestinationOption {
  available: boolean;
  /** Lines at $0 (customer already paid) or at the normal price. */
  free_of_charge: boolean;
  blocked_reason: ReturnReplacementBlockCode | null;
  message: string | null;
}

export interface ReturnReplacementRuleInput {
  return_status: string;
  /** Route stop whose partial settle generated the return (null = manual return). */
  origin_stop: {
    status: string;
    partial_collection_mode: string | null;
  } | null;
  /** Non-voided replacement already created from this return. */
  active_replacement: ReturnReplacementNoteRef | null;
  /** Non-cancelled sales order already created as the replacement. */
  active_replacement_order?: ReturnReplacementOrderRef | null;
  /** QUI-1383: a live credit note already took these units off the invoice. */
  credited?: boolean;
  /** QUI-1383: the customer already got the money of all these units back. */
  refunded?: boolean;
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
  if (input.active_replacement || input.active_replacement_order) {
    return block('already_replaced');
  }
  if (input.credited) return block('credited');
  if (input.refunded) return block('refunded');
  return { can_create: true, blocked_reason: null };
}

/**
 * Availability of each destination. A new sales order is also offered when the
 * stop collected only what was delivered: those lines go at the normal price
 * and are charged as a regular sale.
 */
export function evaluateReplacementDestinations(
  input: ReturnReplacementRuleInput & { has_original_order: boolean },
): Record<ReplacementDestination, ReplacementDestinationOption> {
  const free = evaluateReturnReplacement(input);
  const option = (
    blocked_reason: ReturnReplacementBlockCode | null,
    free_of_charge: boolean,
  ): ReplacementDestinationOption => ({
    available: blocked_reason === null,
    free_of_charge,
    blocked_reason,
    message: blocked_reason ? RETURN_REPLACEMENT_MESSAGES[blocked_reason] : null,
  });

  // A paid new order only needs the same chain checks, not the full collection.
  const paidBlock =
    free.blocked_reason === 'collected_delivered_only'
      ? evaluateReturnReplacement({
          ...input,
          // A new sale is charged and billed on its own: the note is not in the way.
          credited: false,
          origin_stop: input.origin_stop
            ? { ...input.origin_stop, partial_collection_mode: 'full' }
            : null,
        }).blocked_reason
      : free.blocked_reason;

  return {
    original_order: option(
      free.blocked_reason ??
        (input.has_original_order ? null : 'no_original_order'),
      true,
    ),
    new_order: option(paidBlock, free.can_create),
    standalone: option(free.blocked_reason, true),
  };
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

export interface ReplacementRequestUser {
  roles?: string[];
  permissions?: Array<{ name?: string; status?: string }>;
}

/**
 * Destination `new_order` creates a sales order, so it also needs
 * `store:orders:create` (same named-permission rule as `PermissionsGuard`;
 * super admin bypasses it there too).
 */
export function userMayCreateOrders(user: ReplacementRequestUser | undefined): boolean {
  return userHasPermission(user, 'store:orders:create');
}

/** Segundo permiso de una ruta: `@Permissions` con varios acepta cualquiera. */
export function userHasPermission(
  user: ReplacementRequestUser | undefined,
  name: string,
): boolean {
  if (!user) return false;
  if (user.roles?.includes('super_admin')) return true;
  return (user.permissions ?? []).some((p) => p.name === name && p.status === 'active');
}
