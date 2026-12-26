import { resolveDispatchPaymentSale } from './dispatch-payment-sale.util';

/**
 * QUI-1376 — el asiento del recaudo reparte la venta que quedó: si volvieron 2
 * de 5 unidades, su base y su impuesto no se reparten en lo cobrado.
 */
describe('resolveDispatchPaymentSale', () => {
  // 5 x 100 + IVA 19 % = 595.
  const order = {
    grand_total: 595,
    subtotal_amount: 500,
    tax_amount: 95,
    discount_amount: 0,
    shipping_cost: 0,
    tip_amount: 0,
    order_items: [
      {
        id: 1,
        quantity: 5,
        total_price: 500,
        discount_amount: null,
        tax_amount_item: 19,
        order_item_taxes: [
          { tax_amount: 95, tax_rate: 0.19, tax_type: 'iva', tax_name: 'IVA' },
        ],
      },
    ],
  };
  const tx = (stops: any[]) =>
    ({
      orders: { findUnique: jest.fn().mockResolvedValue(order) },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_route_stops: { findMany: jest.fn().mockResolvedValue(stops) },
    }) as any;
  const back = (sales_order_item_id: number | null) => ({
    undelivered_amount: 238,
    return_dispatch_note: {
      dispatch_note_items: [{ sales_order_item_id, dispatched_quantity: 2 }],
    },
  });
  const run = (stops: any[], settled: number) =>
    resolveDispatchPaymentSale(tx(stops), { order_id: 9, payment_id: 1, settled });

  it('entrega completa: base 500 e IVA 95', async () => {
    expect(await run([], 595)).toMatchObject({ subtotal_amount: 500, tax_amount: 95 });
  });

  it('volvieron 2 de 5: base 300 e IVA 57', async () => {
    expect(await run([back(1)], 357)).toMatchObject({
      subtotal_amount: 300,
      tax_amount: 57,
    });
  });

  it('si una línea devuelta no se sabe de cuál es, no reparte', async () => {
    expect(await run([back(null)], 357)).toBeNull();
  });
});
