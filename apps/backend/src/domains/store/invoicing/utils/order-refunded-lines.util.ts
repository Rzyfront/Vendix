import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/** Refund states that no longer hold: their units are still sold. */
const VOID_REFUND_STATES = ['failed', 'cancelled'] as const;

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
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string | null;
  quantity: number;
  total_price: unknown;
  cancelled_at: Date | null;
  refund_items: Array<{ quantity: number }>;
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

function readOrderLines(client: OrderLinesReader, order_id: number) {
  return client.order_items.findMany({
    where: { order_id },
    select: {
      product_id: true,
      product_variant_id: true,
      product_name: true,
      quantity: true,
      total_price: true,
      cancelled_at: true,
      refund_items: {
        where: { refunds: { state: { notIn: [...VOID_REFUND_STATES] } } },
        select: { quantity: true },
      },
    },
  }) as Promise<OrderLineRow[]>;
}

const refundedUnits = (line: OrderLineRow): number =>
  line.refund_items.reduce((sum, row) => sum + Number(row.quantity), 0);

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
  const lines = await readOrderLines(client, invoice.order_id);
  const sold = new Map<string, number>();
  const touched = new Set<string>();
  for (const line of lines) {
    const key = lineKey(line.product_id, line.product_variant_id, line.product_name);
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
    const key = lineKey(item.product_id, item.product_variant_id, item.description);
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
