import { computeOrderUnpaidBalance } from '../../invoicing/invoice-flow/invoice-flow.service';
import { keepUnrefundedOrderUnits } from '../../invoicing/utils/order-kept-lines.util';
import {
  assertDraftLinesStillSold,
  assertRefundBilledInInvoice,
} from '../../invoicing/utils/order-refunded-lines.util';
import {
  loadRouteReturnedUnits,
  undeliveredValue,
  unitsBackByRoute,
  withoutReplaced,
} from './route-returned-units.util';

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
    const returned = (restocked: number, discarded: number) => [
      { settled_at: new Date('2026-12-20T10:00:00Z'), restocked, discarded },
    ];
    const paid = { paid: returned(2, 0), unpaid: none };
    const before = (quantity: number, day = 21) =>
      quantity > 0
        ? [{ quantity, created_at: new Date(`2026-12-${day}T10:00:00Z`) }]
        : [];

    it.each([
      ['las 2 que volvieron', 0, 2, 2],
      ['3: las 2 que volvieron y 1 del cliente', 0, 3, 2],
      ['1 más, ya reembolsadas las 2', 2, 1, 0],
    ])('reembolsar %s', (_name, refunded, quantity, restocked) => {
      expect(
        unitsBackByRoute(paid, { sold: 5, before: before(refunded), quantity }),
      ).toMatchObject({
        restocked,
        discarded: 0,
      });
    });

    it('lo nunca cobrado queda al final: antes van las que tiene el cliente', () => {
      const unpaid = { paid: [], unpaid: { restocked: 2, discarded: 0 } };
      expect(unitsBackByRoute(unpaid, { sold: 5, before: [], quantity: 3 })).toMatchObject(none);
      expect(unitsBackByRoute(unpaid, { sold: 5, before: [], quantity: 5 }).restocked).toBe(2);
    });

    it.each([
      // Volvieron 2 y el cliente tiene 3.
      ['1: pudo ser de cualquiera', 0, 1, { min: 0, max: 1 }],
      ['4: al menos 1 volvió con la ruta', 0, 4, { min: 1, max: 2 }],
      ['las 5: no hay nada que preguntar', 0, 5, { min: 2, max: 2 }],
      ['1 cuando ya se reembolsaron las 2 de la ruta', 2, 1, { min: 0, max: 0 }],
    ])('pregunta solo si hace falta: reembolsar %s', (_name, refunded, quantity, range) => {
      expect(
        unitsBackByRoute(paid, { sold: 5, before: before(refunded), quantity }),
      ).toMatchObject(range);
    });

    it('si era de las que tenía el cliente, entra a bodega', () => {
      const args = { sold: 5, before: [], quantity: 1 };
      expect(unitsBackByRoute(paid, { ...args, asked: 0 })).toMatchObject(none);
      expect(unitsBackByRoute(paid, { ...args, asked: 1 }).restocked).toBe(1);
    });

    it('un reembolso anterior a la ruta no gasta las que volvieron con ella', () => {
      const args = { sold: 10, quantity: 2 };
      expect(unitsBackByRoute(paid, { ...args, before: before(1, 19) }).restocked).toBe(2);
      expect(unitsBackByRoute(paid, { ...args, before: before(1, 21) }).restocked).toBe(1);
    });

    it('lo desechado en la ruta tampoco entra a bodega', () => {
      const discarded = { paid: returned(0, 2), unpaid: none };
      expect(unitsBackByRoute(discarded, { sold: 5, before: [], quantity: 2 })).toMatchObject({
        restocked: 0,
        discarded: 2,
      });
    });
  });

  /**
   * Abono de 500 sobre 595; vuelven 2 (238) y lo entregado vale 357: hay 143
   * por devolver. La tienda reembolsa por unidades.
   */
  describe('el abono supera lo entregado', () => {
    const refundOf = (quantity: number, id = 1, route_returned_quantity?: number) => ({
      quantity,
      route_returned_quantity,
      refund_id: id,
      refund_amount: 119 * quantity,
      tax_amount: 19 * quantity,
      serial_numbers_snapshot: null,
    });
    const advance = (paid: number, refunds: ReturnType<typeof refundOf>[] = []) => {
      const source: any = order('delivered_only');
      source.payments = [{ state: 'succeeded', amount: paid }];
      source.dispatch_notes[0].order = { grand_total: 595, payments: [{ amount: paid }] };
      source.order_items[0].refund_items = refunds;
      return source;
    };
    const clientOf = (source: any) => ({
      order_items: {
        findMany: async () =>
          source.order_items.map((line: any) => ({
            ...line,
            cancelled_at: null,
            orders: { dispatch_notes: source.dispatch_notes },
          })),
      },
    });

    it.each([
      ['sin reembolso', [], [3, 300, 57]],
      ['reembolsada 1 de las 2 que volvieron', [1], [3, 300, 57]],
      ['reembolsadas las 2 que volvieron', [2], [3, 300, 57]],
      ['además vuelve 1 de las entregadas', [2, 1], [2, 200, 38]],
    ])('la factura resta una sola vez: %s', (_name, units, expected) => {
      const refunds = units.map((quantity, i) => refundOf(quantity, i + 1));
      expect(billed(advance(500, refunds))).toEqual(expected);
    });

    it.each([
      ['la factura baja a 2 unidades', [1], [0], [2, 200, 38]],
      ['1 de la ruta y 1 del cliente', [2], [1], [2, 200, 38]],
      ['después, las 2 de la ruta', [1, 2], [0, 2], [2, 200, 38]],
    ])('si devuelve una de las que sí recibió: %s', (_name, units, by_route, expected) => {
      const refunds = units.map((quantity, i) => refundOf(quantity, i + 1, by_route[i]));
      expect(billed(advance(500, refunds))).toEqual(expected);
    });

    it('sin excedente, reembolsar una entregada sí la saca de la factura', () => {
      expect(billed(advance(357, [refundOf(1)]))).toEqual([2, 200, 38]);
    });

    /** Vuelven 2 (238) sin cobrar; se le devuelven 119 al cliente sin producto. */
    it.each([
      // Descuento: la venta vale 476 y lo entregado 238. Quedan 238 pagados: no sobra nada.
      ['descuento, sin excedente', 'discount', 476, 357, [2, 200, 38]],
      // Debiendo: la venta sigue en 595. Quedan 357 pagados: no sobra nada.
      ['lo sigue debiendo, sin excedente', 'owed', 595, 476, [2, 200, 38]],
      // Pagó todo: aun con el descuento sobran 238 de lo que volvió.
      ['descuento, con excedente', 'discount', 476, 595, [3, 300, 57]],
      // Sin elección sigue como antes: 476 recibidos dejan 119 de sobra.
      ['sin elección', null, 595, 476, [3, 300, 57]],
    ])('QUI-1397: dinero devuelto sin producto, %s', (_name, order_effect, total, paid, expected) => {
      const source = advance(paid as number, [refundOf(1)]);
      Object.assign(source.dispatch_notes[0].order, {
        grand_total: total,
        refunds: [{ amount: 119, order_effect, refund_items: [] }],
      });
      expect(billed(source)).toEqual(expected);
    });

    it('la factura no lista los seriales que volvieron, aunque se reembolsen', () => {
      const source = advance(500, [refundOf(2)]);
      source.order_items[0].serial_numbers_snapshot = 'A, B, C, D, E';
      source.dispatch_notes[0].dispatch_route_stops[0].return_dispatch_note.dispatch_note_items[0].lot_serial =
        'B, D';
      const [line] = keepUnrefundedOrderUnits(source).order_items as any[];
      expect(line.serial_numbers_snapshot).toBe('A, C, E');
    });

    it('el borrador por lo entregado se puede emitir después del reembolso', async () => {
      const draft = {
        id: 3,
        order_id: 5,
        invoice_items: [{ product_id: 7, product_variant_id: null, quantity: 3 }],
      };
      await expect(
        assertDraftLinesStillSold(clientOf(advance(500, [refundOf(2)])), draft),
      ).resolves.toBeUndefined();
    });

    describe('nota crédito de un reembolso posterior a la factura', () => {
      const check = (source: any, billed_units: number, refund_id: number) =>
        assertRefundBilledInInvoice(
          clientOf(source),
          {
            id: 3,
            order_id: 5,
            created_at: new Date('2026-12-24T10:00:00Z'),
            invoice_items: [{ product_id: 7, product_variant_id: null, quantity: billed_units }],
          },
          {
            id: refund_id,
            created_at: new Date('2026-12-24T11:00:00Z'),
            refund_items: [{ order_item_id: 1 }],
          },
        );
      const rejected = { errorCode: 'INVOICING_CREDIT_NOTE_001' };

      it('lo que volvió con la ruta no se facturó: no lleva nota', async () => {
        await expect(check(advance(500, [refundOf(2)]), 3, 1)).rejects.toMatchObject(rejected);
      });
      it('una de las entregadas sí la lleva', async () => {
        const source = advance(500, [refundOf(2, 1), refundOf(1, 2)]);
        await expect(check(source, 3, 2)).resolves.toBeUndefined();
      });
      it('si el cliente devuelve una de las que recibió, también', async () => {
        await expect(
          check(advance(500, [refundOf(1, 1, 0)]), 3, 1),
        ).resolves.toBeUndefined();
      });
      it('mezcladas en un reembolso: no acredita las que no se facturaron', async () => {
        await expect(check(advance(500, [refundOf(3)]), 3, 1)).rejects.toMatchObject(rejected);
      });
      it('si la factura salió antes de la ruta por las 5, sí la lleva', async () => {
        await expect(check(advance(500, [refundOf(2)]), 5, 1)).resolves.toBeUndefined();
      });
      it('sin excedente no cambia nada', async () => {
        await expect(check(advance(357, [refundOf(1)]), 3, 1)).resolves.toBeUndefined();
      });
    });

    const loaded = async (source: any) =>
      (
        await loadRouteReturnedUnits(
          {
            orders: {
              findFirst: async () => source,
              findMany: async () => [],
            },
            dispatch_notes: { findMany: async () => [] },
          } as any,
          { order_id: 5, store_id: 1, lines: source.order_items },
        )
      ).get(1);

    it.each([
      ['con excedente, las 2 reembolsadas ya están en bodega', 500, 2],
      ['sin excedente, las que tiene el cliente sí entran', 357, 0],
    ])('%s', async (_name, paid, restocked) => {
      expect(
        unitsBackByRoute(await loaded(advance(paid)), { sold: 5, before: [], quantity: 2 }),
      ).toMatchObject({ restocked, discarded: 0 });
    });

    it('lo que ya volvió por una decisión obliga a que el resto sea de la ruta (QUI-1402)', () => {
      const back = {
        paid: [{ settled_at: null, restocked: 2, discarded: 0 }],
        unpaid: { restocked: 0, discarded: 0 },
      };
      const ask = { sold: 5, before: [], quantity: 2, asked: 0 };
      expect(unitsBackByRoute(back, ask)).toMatchObject({ min: 0, paid: 0 });
      expect(unitsBackByRoute(back, { ...ask, decided_back: 3 })).toMatchObject({
        min: 2, max: 2, paid: 2, restocked: 2,
      });
    });

    it('con dos entregas parciales, el excedente es de la última', async () => {
      // Quedan 2 entregadas (238). Pagó 300: sobran 62, de la segunda parada.
      const source = advance(300);
      const stop = (day: number, id: number, quantity: number) => ({
        ...source.dispatch_notes[0].dispatch_route_stops[0],
        settled_at: new Date(`2026-12-${day}T10:00:00Z`),
        undelivered_amount: 119 * quantity,
        return_dispatch_note: {
          id,
          status: 'received',
          dispatch_note_items: [
            { sales_order_item_id: 1, product_id: 7, dispatched_quantity: quantity },
          ],
        },
      });
      source.dispatch_notes[0].dispatch_route_stops = [stop(24, 10, 1), stop(23, 9, 2)];
      expect(await loaded(source)).toEqual({
        paid: [
          { settled_at: new Date('2026-12-24T10:00:00Z'), restocked: 1, discarded: 0 },
        ],
        unpaid: { restocked: 2, discarded: 0 },
      });
    });
  });

  describe('repuesta solo una parte', () => {
    const item = (over: Record<string, unknown> = {}) => ({
      sales_order_item_id: 1,
      product_id: 7,
      product_variant_id: null,
      dispatched_quantity: 2,
      ...over,
    });
    const sent = (quantity: number, over: Record<string, unknown> = {}) => ({
      product_id: 7,
      product_variant_id: null,
      quantity,
      ...over,
    });
    const left = (...args: Parameters<typeof withoutReplaced>) =>
      withoutReplaced(...args).map((row) => row.dispatched_quantity);

    it('descuenta solo las unidades repuestas del mismo producto y variante', () => {
      expect(left([item()], undefined)).toEqual([2]);
      expect(left([item()], [])).toEqual([2]);
      expect(left([item()], [sent(1)])).toEqual([1]);
      expect(left([item()], [sent(5)])).toEqual([0]);
      expect(left([item()], [sent(1, { product_id: 8 })])).toEqual([2]);
      expect(left([item({ product_variant_id: 4 })], [sent(1)])).toEqual([2]);
      expect(left([item(), item({ product_id: 8 })], [sent(2)])).toEqual([0, 2]);
    });

    it('en varias líneas quita desde la última y no cambia lo recibido', () => {
      const items = [item({ dispatched_quantity: 1 }), item()];
      const units = [sent(1), sent(1)];
      expect(left(items, units)).toEqual([1, 0]);
      expect(left(items, [sent(3)])).toEqual([0, 0]);
      expect(items.map((row) => row.dispatched_quantity)).toEqual([1, 2]);
      expect(units.map((row) => row.quantity)).toEqual([1, 1]);
    });

    it.each([
      ['en una remisión', 'note', 1],
      ['en una orden nueva', 'order', 1],
      ['completa', 'note', 2],
    ] as const)('%s: la otra sigue siendo de la ruta', async (_name, by, quantity) => {
      const line = { product_id: 7, product_variant_id: null };
      const units = await loadRouteReturnedUnits(
        {
          orders: {
            findFirst: async () => ({
              dispatch_notes: [
                {
                  dispatch_route_stops: [
                    {
                      partial_collection_mode: 'full',
                      settled_at: null,
                      return_dispatch_note: { id: 9, status: 'received', dispatch_note_items: [item()] },
                    },
                  ],
                },
              ],
            }),
            findMany: async () =>
              by === 'order'
                ? [
                    {
                      internal_notes: '[reposicion-devolucion:9] Reposición',
                      order_items: [{ ...line, quantity }],
                    },
                  ]
                : [],
          },
          dispatch_notes: {
            findMany: async () =>
              by === 'note'
                ? [
                    {
                      related_dispatch_id: 9,
                      dispatch_note_items: [{ ...line, dispatched_quantity: quantity }],
                    },
                  ]
                : [],
          },
        } as never,
        { order_id: 5, store_id: 1, lines: [{ id: 1, ...line }] },
      );
      expect(units.get(1)?.paid).toEqual(
        quantity === 2 ? undefined : [{ settled_at: null, restocked: 1, discarded: 0 }],
      );
    });
  });
});
