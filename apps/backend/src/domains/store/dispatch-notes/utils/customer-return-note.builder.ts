import {
  Prisma,
  dispatch_note_direction_enum,
  dispatch_note_reason_enum,
  dispatch_note_status_enum,
  dispatch_note_subtype_enum,
  return_item_disposition_enum,
} from '@prisma/client';

/** One line of a customer-return dispatch note. */
export interface CustomerReturnLineInput {
  product_id: number;
  product_variant_id?: number | null;
  location_id?: number | null;
  ordered_quantity?: number;
  dispatched_quantity: number;
  unit_price?: number | string | Prisma.Decimal | null;
  discount_amount?: number | string | Prisma.Decimal | null;
  tax_amount?: number | string | Prisma.Decimal | null;
  /**
   * Valor de la línea antes de descuento e impuesto, cuando el precio no es el
   * de la unidad devuelta (peso, volumen, docena). Sin él, precio × cantidad.
   */
  line_base?: number;
  lot_serial?: string | null;
  /** Order line the unit was sold on (package factor, sale value). */
  sales_order_item_id?: number | null;
  // QUI-1127 — why the unit came back and where it goes.
  return_reason?: string | null;
  return_reason_note?: string | null;
  return_disposition?: return_item_disposition_enum | null;
  disposition_reason?: string | null;
}

export interface CustomerReturnNoteInput {
  store_id: number;
  dispatch_number: string;
  status: dispatch_note_status_enum;
  reason: dispatch_note_reason_enum;
  customer_id?: number | null;
  customer_name: string | null;
  customer_tax_id?: string | null;
  related_dispatch_id: number;
  /** Destination / restock location (to_location_id + dispatch_location_id). */
  restock_location_id: number | null;
  emission_date?: Date;
  notes?: string | null;
  internal_notes?: string | null;
  created_by_user_id?: number | null;
  lines: ReadonlyArray<CustomerReturnLineInput>;
}

const lineBase = (item: CustomerReturnLineInput): number =>
  item.line_base ?? Number(item.unit_price || 0) * item.dispatched_quantity;

/**
 * Pure data mapping of a customer-return dispatch note (inbound,
 * subtype customer_return). Shared by `DispatchNotesService.createReturn` and
 * the route partial-delivery settle (QUI-1127) so both build the same header
 * totals and line shape. It performs NO I/O: the caller owns the number
 * generation and the `create` (inside or outside a transaction).
 */
export function buildCustomerReturnNoteData(
  input: CustomerReturnNoteInput,
): Prisma.dispatch_notesUncheckedCreateInput {
  const items = input.lines;
  const subtotal = items.reduce((sum, item) => sum + lineBase(item), 0);
  const total_discount = items.reduce(
    (sum, item) => sum + Number(item.discount_amount || 0),
    0,
  );
  const total_tax = items.reduce(
    (sum, item) => sum + Number(item.tax_amount || 0),
    0,
  );
  const grand_total = subtotal - total_discount + total_tax;

  return {
    store_id: input.store_id,
    dispatch_number: input.dispatch_number,
    status: input.status,
    direction: dispatch_note_direction_enum.inbound,
    subtype: dispatch_note_subtype_enum.customer_return,
    reason: input.reason,
    customer_id: input.customer_id,
    customer_name: input.customer_name,
    customer_tax_id: input.customer_tax_id ?? null,
    related_dispatch_id: input.related_dispatch_id,
    to_location_id: input.restock_location_id,
    dispatch_location_id: input.restock_location_id,
    emission_date: input.emission_date ?? new Date(),
    subtotal_amount: subtotal,
    discount_amount: total_discount,
    tax_amount: total_tax,
    grand_total,
    currency: 'COP',
    notes: input.notes,
    internal_notes: input.internal_notes,
    created_by_user_id: input.created_by_user_id,
    updated_at: new Date(),
    dispatch_note_items: {
      create: items.map((item) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id,
        location_id: item.location_id ?? input.restock_location_id,
        ordered_quantity: item.ordered_quantity,
        dispatched_quantity: item.dispatched_quantity,
        unit_price: item.unit_price ?? 0,
        discount_amount: item.discount_amount || 0,
        tax_amount: item.tax_amount || 0,
        total_price:
          lineBase(item) -
          Number(item.discount_amount || 0) +
          Number(item.tax_amount || 0),
        lot_serial: item.lot_serial,
        ...(item.sales_order_item_id != null
          ? { sales_order_item_id: item.sales_order_item_id }
          : {}),
        return_reason: item.return_reason,
        return_reason_note: item.return_reason_note,
        return_disposition: item.return_disposition,
        disposition_reason: item.disposition_reason,
      })),
    },
  };
}
