import { computeOrderUnpaidBalance } from '../../invoicing/invoice-flow/invoice-flow.service';
import { keepUnrefundedOrderUnits } from '../../invoicing/utils/order-kept-lines.util';
import { assertDraftLinesStillSold } from '../../invoicing/utils/order-refunded-lines.util';
import { undeliveredValue, unitsBackByRoute } from './route-returned-units.util';

/**
 * QUI-1376 — como dueño de la tienda, quiero que una entrega parcial se facture
 * y se reembolse por lo que de verdad pasó, para no inventar deuda ni bodega.
 */
describe('Unidades que volvieron por la ruta', () => {
  /** 5 × 100 + IVA 19 %; vuelven 2 (238) y se cobran 357. */
  const order = (mode: 'delivered_only' | 'full', line_id: number | null = 1) => ({
    grand_total: 595,
    discount_amount: 0,
    shipping_cost: 0,
    payments: [{ state: 'succeeded', amount: mode === 'full' ? 595 : 357 }],
    dispatch_notes: [
      {
        dispatch_route_stops: [
          {
            partial_collection_mode: mode,
            undelivered_amount: 238,
            return_dispatch_note: {
              id: 9,
              status: 'received',
              dispatch_note_items: [
                {
                  sales_order_item_id: line_id,
                  product_id: 7,
                  product_variant_id: null,
                  dispatched_quantity: 2,
                  total_price: 238,
                  tax_amount: 38,
                },
              ],
            },
          },
        ],
      },
    ],
    order_items: [
      {
        id: 1,
        product_id: 7,
        product_variant_id: null,
        quantity: 5,
        unit_price: 100,
        total_price: 500,
        tax_amount_item: 19,
        order_item_taxes: [
          { tax_rate: 0.19, tax_amount: 95, tax_type: 'iva', is_inclusive: false },
        ],
      },
    ],
  });
  const billed = (source: ReturnType<typeof order>) => {
    const [line] = keepUnrefundedOrderUnits(source as any).order_items as any[];
    return [
      line.quantity,
      Number(line.total_price) - Number(line.discount_amount ?? 0),
      Number(line.order_item_taxes[0].tax_amount),
    ];
  };

  it('«solo lo entregado» factura 3 unidades por 357 y no deja saldo', () => {
    const partial = order('delivered_only');
    expect(undeliveredValue(partial)).toBe(238);
    expect(billed(partial)).toEqual([3, 300, 57]);
    expect(computeOrderUnpaidBalance(partial).remaining.toNumber()).toBe(0);
  });

  it('una devolución vieja, sin la línea de la orden, se reconoce por el producto', () => {
    expect(billed(order('delivered_only', null))).toEqual([3, 300, 57]);
  });

  it('cobrada completa se factura completa', () => {
    const full = order('full');
    expect(undeliveredValue(full)).toBe(0);
    expect(billed(full)).toEqual([5, 500, 95]);
  });

  it('un borrador anterior a la entrega parcial no se emite por el total', async () => {
    const { dispatch_notes, order_items } = order('delivered_only');
    const client = {
      order_items: {
        findMany: async () =>
          order_items.map((line) => ({
            ...line,
            cancelled_at: null,
            refund_items: [],
            orders: { dispatch_notes },
          })),
      },
    };
    const draft = (quantity: number) => ({
      id: 3,
      order_id: 5,
      invoice_items: [{ product_id: 7, product_variant_id: null, quantity }],
    });
    await expect(assertDraftLinesStillSold(client, draft(5))).rejects.toMatchObject({
      errorCode: 'INVOICING_ORDER_REFUNDED_LINES_001',
    });
    await expect(assertDraftLinesStillSold(client, draft(3))).resolves.toBeUndefined();
  });

  describe('un reembolso no repone lo que ya repuso la ruta', () => {
    const none = { restocked: 0, discarded: 0 };
    const paid = { paid: { restocked: 2, discarded: 0 }, unpaid: none };

    it.each([
      ['las 2 que volvieron', 0, 2, 2],
      ['3: las 2 que volvieron y 1 del cliente', 0, 3, 2],
      ['1 más, ya reembolsadas las 2', 2, 1, 0],
    ])('reembolsar %s', (_name, before, quantity, restocked) => {
      expect(unitsBackByRoute(paid, { sold: 5, before, quantity })).toEqual({
        restocked,
        discarded: 0,
      });
    });

    it('lo nunca cobrado queda al final: antes van las que tiene el cliente', () => {
      const unpaid = { paid: none, unpaid: { restocked: 2, discarded: 0 } };
      expect(unitsBackByRoute(unpaid, { sold: 5, before: 0, quantity: 3 })).toEqual(none);
      expect(unitsBackByRoute(unpaid, { sold: 5, before: 0, quantity: 5 }).restocked).toBe(2);
    });

    it('lo desechado en la ruta tampoco entra a bodega', () => {
      const discarded = { paid: { restocked: 0, discarded: 2 }, unpaid: none };
      expect(unitsBackByRoute(discarded, { sold: 5, before: 0, quantity: 2 })).toEqual({
        restocked: 0,
        discarded: 2,
      });
    });
  });
});
