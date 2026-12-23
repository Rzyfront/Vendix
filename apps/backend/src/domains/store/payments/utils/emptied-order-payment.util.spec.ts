import { Prisma } from '@prisma/client';
import { bookEmptiedOrderPayment } from './emptied-order-payment.util';
import { readRecognizedSale, unbookedPaymentAmount } from './payment-sale-share.util';

/**
 * QUI-1311 — como dueño, quiero que un cobro pendiente que se paga cuando la
 * orden ya no tiene productos entre a los libros solo por lo que la orden debe,
 * para que al cancelarla la entrada y la salida cuadren.
 */
const D = (n: number) => new Prisma.Decimal(n);
const CANCELLED = { cancelled_at: new Date(), quantity: 1, refunded_qty: null };
const ACTIVE = { cancelled_at: null, quantity: 1, refunded_qty: null };

function build(order: Record<string, unknown> = {}, others: any[] = [], invoice: any = null) {
  const shipping = Number(order.shipping_cost ?? 0);
  const row = {
    state: 'pending_payment', payment_form: '1', grand_total: D(shipping), subtotal_amount: D(0),
    discount_amount: D(0), tax_amount: D(0), shipping_cost: D(0), shipping_tax_amount: D(0),
    tip_amount: D(0), stores: { organization_id: 1 }, order_items: [CANCELLED], ...order,
  };
  const tx: any = {
    orders: {
      // El reparto de la venta solo lee las líneas vigentes.
      findUnique: jest.fn(async (args: any) =>
        args.select.order_items.where
          ? { ...row, order_items: row.order_items.filter((line: any) => line.cancelled_at == null) }
          : row),
    },
    payments: { findMany: jest.fn().mockResolvedValue(others), update: jest.fn().mockResolvedValue({}) },
  };
  const db: any = {
    invoices: {
      findFirst: jest.fn(async ({ where }: any) =>
        invoice && !where.status.notIn.includes(invoice.status) ? invoice : null),
    },
    withoutScope: () => ({ accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) } }),
  };
  const book = (amount: number) =>
    bookEmptiedOrderPayment(tx, db, {
      id: 10, order_id: 1, amount, gateway_response: { transaction: { id: 'w1' } },
    });
  const saved = () => tx.payments.update.mock.calls[0][0].data.gateway_response;
  return { book, saved, tx };
}

describe('bookEmptiedOrderPayment', () => {
  it('sin envío: no asienta nada y deja todo por conciliar', async () => {
    const { book, saved } = build();
    expect(await book(8000)).toMatchObject({ booked: 0 });
    expect(saved()).toMatchObject({
      transaction: { id: 'w1' }, reconciliation_required: true, reconciliation_reason: 'order_emptied',
    });
    expect(unbookedPaymentAmount({ amount: 8000, gateway_response: saved() })).toBe(8000);
    // El asiento de entrada lee esta porción: debe quedar en cero, no caer a los totales.
    expect(readRecognizedSale(saved(), 8000)).toMatchObject({ subtotal_amount: 0, shipping_amount: 0 });
  });

  it('con envío: asienta solo el envío y deja el resto por conciliar', async () => {
    const { book, saved } = build({ shipping_cost: D(500) });
    const result = await book(8500);
    expect(result).toMatchObject({ booked: 500, sale: { subtotal_amount: 0, shipping_amount: 500 } });
    expect(unbookedPaymentAmount({ amount: 8500, gateway_response: saved() })).toBe(8000);
  });

  it('el envío ya cobrado por otro pago no se asienta dos veces', async () => {
    const paid = { state: 'succeeded', amount: D(500), withheld_amount: D(0), gateway_response: null };
    const { book, saved } = build({ shipping_cost: D(500) }, [paid]);
    expect(await book(8500)).toMatchObject({ booked: 0 });
    expect(unbookedPaymentAmount({ amount: 8500, gateway_response: saved() })).toBe(8500);
  });

  it('un pago que cabe en lo que debe se asienta completo, sin marca por conciliar', async () => {
    const { book, saved } = build({ shipping_cost: D(500) });
    expect(await book(300)).toMatchObject({ booked: 300, sale: { shipping_amount: 300 } });
    expect(saved().reconciliation_required).toBeUndefined();
    expect(unbookedPaymentAmount({ amount: 300, gateway_response: saved() })).toBe(0);
  });

  // El borrador ya no se puede emitir: no hay factura que vaya a registrar la venta.
  it.each(['draft', 'cancelled', 'voided'])('factura %s: igual que sin factura', async (status) => {
    const alone = build({}, [], { id: 7, status });
    expect(await alone.book(8000)).toMatchObject({ booked: 0 });
    expect(unbookedPaymentAmount({ amount: 8000, gateway_response: alone.saved() })).toBe(8000);

    const shipped = build(
      { shipping_cost: D(1190), shipping_tax_amount: D(190), tip_amount: D(300), grand_total: D(1490) },
      [], { id: 7, status },
    );
    expect(await shipped.book(9490)).toMatchObject({
      booked: 1490, sale: { subtotal_amount: 0, shipping_amount: 1000, tax_amount: 190, tip_amount: 300 },
    });
    expect(unbookedPaymentAmount({ amount: 9490, gateway_response: shipped.saved() })).toBe(8000);
  });

  it.each([
    ['con un ítem vigente', { order_items: [CANCELLED, ACTIVE] }, null],
    ['venta a crédito', { payment_form: '2' }, null],
    ...['validated', 'sent', 'rejected', 'accepted'].map(
      (status) => [`factura ${status}: su recaudo va contra cartera`, {}, { id: 7, status }] as const,
    ),
  ])('no cambia nada: %s', async (_name, order, invoice) => {
    const { book, tx } = build(order as any, [], invoice);
    expect(await book(8000)).toBeNull();
    expect(tx.payments.update).not.toHaveBeenCalled();
  });
});
