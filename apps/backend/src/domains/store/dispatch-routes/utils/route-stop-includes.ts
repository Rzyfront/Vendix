/**
 * Shared Prisma selects for the per-stop partial-delivery data (QUI-1127).
 *
 * The planilla detail page needs, per stop, the lines of its remisión (to pick
 * what was NOT delivered) and the customer-return note the settle generated.
 * Kept here so `DispatchRoutesService` (GET detail) and `RouteFlowService`
 * (flow endpoints) return the same shape.
 */

/** `dispatch_note.select.dispatch_note_items` of a stop's remisión. */
export const STOP_NOTE_ITEMS_SELECT = {
  orderBy: { id: 'asc' as const },
  select: {
    id: true,
    product_id: true,
    product_variant_id: true,
    location_id: true,
    sales_order_item_id: true,
    ordered_quantity: true,
    dispatched_quantity: true,
    unit_price: true,
    discount_amount: true,
    tax_amount: true,
    total_price: true,
    // `requires_serial_numbers`: which lines must say what units go out.
    product: {
      select: { id: true, name: true, sku: true, requires_serial_numbers: true },
    },
    product_variant: { select: { id: true, name: true, sku: true } },
  },
};

/** `stop.include.return_dispatch_note`: the customer-return remisión. */
export const STOP_RETURN_NOTE_SELECT = {
  select: { id: true, dispatch_number: true, status: true },
};
