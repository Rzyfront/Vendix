import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  ORDER_ROUTE_RETURNS,
  mergeReturnedRows,
  undeliveredRows,
  type OrderRouteReturns,
  type UndeliveredRow,
} from '../../dispatch-routes/utils/route-returned-units.util';
import { VOID_REFUND_STATES } from './order-kept-lines.util';

/** Sale documents whose lines mirror an order (same set as `invoice-lock.util`). */
const ORDER_SALE_DOCUMENTS = [
  'sales_invoice',
  'export_invoice',
  'pos_equivalent_document',
];

type OrderLinesReader = {
  order_items: {
    findMany: (args: Prisma.order_itemsFindManyArgs) => Promise<unknown[]>;
  };
};

interface OrderLineRow {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string | null;
  quantity: number;
  total_price: unknown;
  cancelled_at: Date | null;
  refund_items: Array<{
    quantity: number;
    refund_id?: number;
    route_returned_quantity?: number | null;
    created_at?: Date | null;
  }>;
  /** What a route brought back uncharged (QUI-1376); see `readKeptLines`. */
  returned?: UndeliveredRow[];
}

interface InvoiceLine {
  product_id?: number | null;
  product_variant_id?: number | null;
  description?: string | null;
  quantity: unknown;
}

/**
 * QUI-1261 — does this document bill the lines of an order? A split account
 * (`financial_account_id`) bills its own frozen share, not the order lines.
 */
export function billsOrderLines(invoice: {
  order_id?: number | null;
  invoice_type?: string | null;
  financial_account_id?: number | null;
}): boolean {
  return (
    invoice.order_id != null &&
    invoice.financial_account_id == null &&
    ORDER_SALE_DOCUMENTS.includes(String(invoice.invoice_type))
  );
}

/** The lines with what a route brought back uncharged (QUI-1376). */
async function readKeptLines(
  client: OrderLinesReader,
  order_id: number,
): Promise<OrderLineRow[]> {
  const lines = (await readOrderLines(client, order_id, {
    orders: { select: { dispatch_notes: ORDER_ROUTE_RETURNS } },
  })) as Array<OrderLineRow & { orders?: OrderRouteReturns | null }>;
  const undelivered = undeliveredRows(lines[0]?.orders ?? {}, lines);
  return lines.map((line) => ({ ...line, returned: undelivered.get(line.id) }));
}

function readOrderLines(
  client: OrderLinesReader,
  order_id: number,
  extra: Prisma.order_itemsSelect = {},
) {
  return client.order_items.findMany({
    where: { order_id },
    select: {
      id: true,
      product_id: true,
      product_variant_id: true,
      product_name: true,
      quantity: true,
      total_price: true,
      cancelled_at: true,
      refund_items: {
        where: { refunds: { state: { notIn: [...VOID_REFUND_STATES] } } },
        select: {
          quantity: true,
          refund_id: true,
          route_returned_quantity: true,
          created_at: true,
        },
      },
      ...extra,
    },
  }) as Promise<OrderLineRow[]>;
}

/** Units out of the line, counting only the refunds `counts` accepts. */
const refundedUnits = (
  line: OrderLineRow,
  counts: (refund_id: number | undefined) => boolean = () => true,
): number =>
  mergeReturnedRows(
    line.refund_items.filter((row) => counts(row.refund_id)),
    line.returned,
  ).reduce((sum, row) => sum + Number(row.quantity), 0);

// `invoice_items` keeps no link to the order line: product + variant identify
// it, and a line without product goes by the name `createFromOrder` copies.
const lineKey = (
  product_id: number | null | undefined,
  variant_id: number | null | undefined,
  name: string | null | undefined,
): string =>
  product_id != null
    ? `${product_id}:${variant_id ?? ''}`
    : `name:${(name ?? '').trim()}`;

/**
 * Same key for both sides. A hand-edited invoice line may lose its variant:
 * when the order sold variants of that product, the whole product is compared
 * together, or the refunded variant would go unnoticed.
 */
function keyResolver(
  lines: ReadonlyArray<OrderLineRow>,
  invoice_items: ReadonlyArray<InvoiceLine>,
): typeof lineKey {
  const sold_by_variant = new Set(
    lines.filter((l) => l.product_variant_id != null).map((l) => l.product_id),
  );
  const whole_product = new Set(
    invoice_items
      .filter((i) => i.product_id != null && i.product_variant_id == null)
      .map((i) => i.product_id)
      .filter((id) => sold_by_variant.has(id!)),
  );
  return (product_id, variant_id, name) =>
    lineKey(product_id, whole_product.has(product_id) ? null : variant_id, name);
}

/**
 * QUI-1261 — a draft must not be numbered with units the order no longer
 * holds. Only products with a cancelled line or a live refund are judged, so a
 * draft of an order without refunds behaves exactly as before.
 *
 * Read it under the order row lock: otherwise a refund can land in between.
 */
export async function assertDraftLinesStillSold(
  client: OrderLinesReader,
  invoice: {
    id: number;
    order_id: number;
    invoice_items: ReadonlyArray<InvoiceLine>;
  },
): Promise<void> {
  const lines = await readKeptLines(client, invoice.order_id);
  const keyOf = keyResolver(lines, invoice.invoice_items);
  const sold = new Map<string, number>();
  const touched = new Set<string>();
  for (const line of lines) {
    const key = keyOf(line.product_id, line.product_variant_id, line.product_name);
    const refunded = refundedUnits(line);
    if (line.cancelled_at != null || refunded > 0) touched.add(key);
    // A $0 line never reaches the invoice: it must not cover for a paid one.
    if (line.cancelled_at != null || Number(line.total_price) <= 0) continue;
    sold.set(
      key,
      (sold.get(key) ?? 0) + Math.max(0, Number(line.quantity) - refunded),
    );
  }
  if (touched.size === 0) return;

  const drafted = new Map<string, { name: string; quantity: Prisma.Decimal }>();
  for (const item of invoice.invoice_items) {
    const key = keyOf(item.product_id, item.product_variant_id, item.description);
    if (!touched.has(key)) continue;
    const quantity = new Prisma.Decimal(String(item.quantity ?? 0));
    const current = drafted.get(key);
    drafted.set(key, {
      name: current?.name ?? item.description ?? '',
      quantity: current ? current.quantity.plus(quantity) : quantity,
    });
  }

  const stale = [...drafted.entries()]
    .filter(([key, line]) => line.quantity.greaterThan(sold.get(key) ?? 0))
    .map(([key, line]) => ({
      description: line.name,
      draft_quantity: line.quantity.toNumber(),
      order_quantity: sold.get(key) ?? 0,
    }));
  if (stale.length === 0) return;

  throw new VendixHttpException(
    ErrorCodes.INVOICING_ORDER_REFUNDED_LINES_001,
    undefined,
    { invoice_id: invoice.id, order_id: invoice.order_id, items: stale },
  );
}

/**
 * Twin for the reissue to another customer: it copies the full order lines
 * into a new invoice AFTER reversing the accepted one, so a refunded unit must
 * stop it before the credit note goes out.
 */
export async function assertNoRefundedOrderLines(
  client: OrderLinesReader,
  order_id: number,
): Promise<void> {
  const lines = await readOrderLines(client, order_id);
  const items = lines
    .filter((line) => line.cancelled_at == null && Number(line.total_price) > 0)
    .filter((line) => refundedUnits(line) > 0)
    .map((line) => ({
      description: line.product_name ?? '',
      draft_quantity: Number(line.quantity),
      order_quantity: Math.max(0, Number(line.quantity) - refundedUnits(line)),
    }));
  if (items.length === 0) return;
  throw new VendixHttpException(
    ErrorCodes.INVOICING_ORDER_REFUNDED_LINES_001,
    'La orden tiene productos reembolsados: no se puede reemitir completa a otro cliente. No se emitió la nota crédito ni la factura nueva.',
    { order_id, items },
  );
}

/**
 * QUI-1261 — an invoice created after a refund already leaves those units out
 * (`keepUnrefundedOrderUnits`). A credit note for that refund would discount
 * them a second time. An older invoice that did bill them keeps its credit note.
 *
 * QUI-1376 — the same holds for a refund made AFTER the invoice, when it covers
 * units an advance had paid and the route brought back: they were never billed.
 */
export async function assertRefundBilledInInvoice(
  client: OrderLinesReader,
  invoice: {
    id: number;
    order_id: number;
    created_at?: Date | null;
    invoice_items?: ReadonlyArray<InvoiceLine> | null;
  },
  refund: {
    id: number;
    created_at?: Date | null;
    refund_items: ReadonlyArray<{ order_item_id: number }>;
  },
): Promise<void> {
  if (!invoice.created_at || !refund.created_at) return;
  const is_later = refund.created_at >= invoice.created_at;

  const items = invoice.invoice_items ?? [];
  const lines = await readKeptLines(client, invoice.order_id);
  const keyOf = keyResolver(lines, items);
  const keyOfLine = (line: OrderLineRow) =>
    keyOf(line.product_id, line.product_variant_id, line.product_name);
  const line_ids = new Set(refund.refund_items.map((row) => row.order_item_id));
  for (const key of new Set(lines.filter((l) => line_ids.has(l.id)).map(keyOfLine))) {
    const billed = items
      .filter((i) => keyOf(i.product_id, i.product_variant_id, i.description) === key)
      .reduce((sum, i) => sum + Number(i.quantity ?? 0), 0);
    const own = lines.filter(
      (line) => keyOfLine(line) === key && Number(line.total_price) > 0,
    );
    const unitsLeft = (counts: (refund_id: number) => boolean) =>
      own.reduce(
        (sum, line) =>
          sum +
          Math.max(
            0,
            Number(line.quantity) -
              refundedUnits(line, (id) => id == null || counts(id)),
          ),
        0,
      );
    // Units left once this refund and the earlier ones are out.
    const left = unitsLeft((id) => id <= refund.id);
    if (is_later) {
      if (!own.some((line) => line.returned?.some((row) => row.paid))) continue;
      const left_before = unitsLeft((id) => id < refund.id);
      const units = own
        .flatMap((line) => line.refund_items)
        .filter((row) => row.refund_id === refund.id)
        .reduce((sum, row) => sum + Number(row.quantity), 0);
      // Billed before the route, or every refunded unit was billed.
      if (billed > left_before || left_before - left >= units) continue;
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREDIT_NOTE_001,
        left_before === left
          ? 'Este reembolso es de productos que volvieron con la ruta y la factura no los cobró. No necesita nota crédito.'
          : 'Este reembolso incluye productos que volvieron con la ruta y que la factura no cobró. Haz la nota crédito a mano solo por los que sí se facturaron.',
        { refund_id: refund.id, related_invoice_id: invoice.id, reason: 'refund_already_out_of_invoice' },
      );
    }
    if (billed > left) continue;
    throw new VendixHttpException(
      ErrorCodes.INVOICING_CREDIT_NOTE_001,
      'Este reembolso se hizo antes de la factura, que ya salió sin esos productos. No necesita nota crédito.',
      { refund_id: refund.id, related_invoice_id: invoice.id, reason: 'refund_already_out_of_invoice' },
    );
  }
}
