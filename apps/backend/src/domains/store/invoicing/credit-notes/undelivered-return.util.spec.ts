import {
  planUndeliveredReturns,
  type PlanInvoice,
  type PlanReturn,
} from './undelivered-return.util';

/**
 * QUI-1383 — como encargado de despacho, quiero que la nota crédito de una
 * entrega parcial traiga justo lo que no se entregó y sí se facturó.
 */
const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T15:00:00Z`);

const line = (id: number, product_id: number, name = `Producto ${product_id}`) => ({
  id,
  product_id,
  product_variant_id: null,
  product_name: name,
});
const billed = (id: number, order_item_id: number | null, product_id: number, available: number) => ({
  id,
  product_id,
  product_variant_id: null,
  description: `Producto ${product_id}`,
  source_order_item_id: order_item_id,
  available,
});
const invoice = (over: Partial<PlanInvoice> = {}): PlanInvoice => ({
  id: 9,
  created_at: at(1),
  items: [billed(71, 11, 3, 5)],
  credits: [],
  ...over,
});
const back = (id: number, quantity: number, over: Partial<PlanReturn> = {}): PlanReturn => ({
  id,
  uncollected: false,
  paid: true,
  settled_at: at(5),
  invoice_id: null,
  items: [
    { sales_order_item_id: 11, product_id: 3, product_variant_id: null, dispatched_quantity: quantity },
  ],
  ...over,
});
const plan = (over: Partial<Parameters<typeof planUndeliveredReturns>[0]> = {}) =>
  planUndeliveredReturns({
    order_lines: [line(11, 3)],
    refunds: [],
    invoices: [invoice()],
    returns: [back(50, 2)],
    ...over,
  });
const refund = (day: number, quantity: number, order_item_id = 11) => ({
  created_at: at(day),
  items: [{ order_item_id, quantity }],
});

describe('planUndeliveredReturns', () => {
  it('5 facturadas y 3 entregadas: descuenta 2', () => {
    expect(plan().get(50)).toEqual({
      invoice_id: 9,
      lines: [{ source_invoice_item_id: 71, quantity: 2 }],
    });
  });

  it('sin factura no propone nada', () => {
    expect(plan({ invoices: [] }).size).toBe(0);
  });

  it('dos devoluciones de la misma factura no pasan de lo facturado', () => {
    const result = plan({ returns: [back(50, 3), back(51, 3, { settled_at: at(6) })] });
    expect(result.get(50)?.lines[0].quantity).toBe(3);
    expect(result.get(51)?.lines[0].quantity).toBe(2);
  });

  it('una nota hecha a mano después de la entrega ya las descontó', () => {
    const credits = [{ id: 20, is_open: false, created_at: at(6), of_refund: false, lines: new Map([[71, 2]]) }];
    expect(plan({ invoices: [invoice({ credits, items: [billed(71, 11, 3, 3)] })] }).get(50)).toEqual({
      invoice_id: 9,
      lines: [],
      is_credited: true,
    });
  });

  it('una nota anterior a la entrega es de otra cosa', () => {
    const credits = [{ id: 20, is_open: false, created_at: at(4), of_refund: false, lines: new Map([[71, 1]]) }];
    const result = plan({ invoices: [invoice({ credits, items: [billed(71, 11, 3, 4)] })] });
    expect(result.get(50)?.lines[0].quantity).toBe(2);
  });

  it('un reembolso con nota cubre primero lo que volvió por la ruta', () => {
    const credits = [{ id: 20, is_open: false, created_at: at(7), of_refund: true, lines: new Map([[71, 1]]) }];
    const result = plan({
      refunds: [refund(7, 1)],
      invoices: [invoice({ credits, items: [billed(71, 11, 3, 4)] })],
    });
    expect(result.get(50)?.lines[0].quantity).toBe(1);
  });

  it('QUI-1376: la nota de un reembolso de lo que tenía el cliente no es de la ruta', () => {
    const lines = new Map([[71, 1]]);
    const kept = new Map([[11, 1]]);
    const credits = [{ id: 20, is_open: false, created_at: at(7), of_refund: true, lines, kept }];
    const result = plan({ invoices: [invoice({ credits, items: [billed(71, 11, 3, 4)] })] });
    expect(result.get(50)?.lines[0]?.quantity).toBe(2);
  });

  it('un reembolso sin nota no quita lo que falta corregir en la factura', () => {
    expect(plan({ refunds: [refund(7, 2)] }).get(50)?.lines[0].quantity).toBe(2);
  });

  it('la factura hecha después del reembolso ya salió sin esas unidades', () => {
    expect(
      plan({ refunds: [refund(6, 2)], invoices: [invoice({ created_at: at(7), items: [billed(71, 11, 3, 3)] })] })
        .size,
    ).toBe(0);
  });

  it('cobrada solo lo entregado: la factura posterior ya salió sin ellas; la anterior no', () => {
    const returns = [back(50, 2, { uncollected: true, paid: false })];
    expect(plan({ returns, invoices: [invoice({ created_at: at(6) })] }).size).toBe(0);
    expect(plan({ returns }).get(50)?.lines[0].quantity).toBe(2);
  });

  it('cobrada solo lo entregado: la nota de un reembolso es de ellas solo si estaban pagadas', () => {
    const credits = [{ id: 20, is_open: false, created_at: at(7), of_refund: true, lines: new Map([[71, 2]]) }];
    const invoices = [invoice({ credits, items: [billed(71, 11, 3, 3)] })];
    const quantity = (paid: boolean) =>
      plan({ invoices, returns: [back(50, 2, { uncollected: true, paid })] }).get(50)?.lines[0]
        ?.quantity;
    expect(quantity(true)).toBeUndefined();
    expect(quantity(false)).toBe(2);
  });

  it('factura vieja sin vínculo a la línea: une por producto', () => {
    const result = plan({ invoices: [invoice({ items: [billed(71, null, 3, 5)] })] });
    expect(result.get(50)?.lines).toEqual([{ source_invoice_item_id: 71, quantity: 2 }]);
  });

  it('el mismo producto en dos líneas descuenta la línea que volvió', () => {
    const result = plan({
      order_lines: [line(10, 3), line(11, 3)],
      invoices: [invoice({ items: [billed(70, null, 3, 5), billed(71, null, 3, 5)] })],
    });
    expect(result.get(50)?.lines).toEqual([{ source_invoice_item_id: 71, quantity: 2 }]);
  });

  it.each([
    ['manual', false],
    ['de un reembolso', true],
  ])('una nota %s en borrador ya lleva esas unidades: no propone otra', (_name, of_refund) => {
    const credits = [
      { id: 20, is_open: true, created_at: at(6), of_refund, lines: new Map([[71, 2]]) },
    ];
    expect(plan({ invoices: [invoice({ credits })] }).get(50)).toEqual({
      invoice_id: 9,
      lines: [],
      open_note_id: 20,
    });
  });

  it('un borrador por una parte deja proponer el resto', () => {
    const credits = [
      { id: 20, is_open: true, created_at: at(6), of_refund: false, lines: new Map([[71, 1]]) },
    ];
    expect(plan({ invoices: [invoice({ credits })] }).get(50)).toEqual({
      invoice_id: 9,
      lines: [{ source_invoice_item_id: 71, quantity: 1 }],
    });
  });

  it('un borrador no cubre dos devoluciones a la vez', () => {
    const credits = [
      { id: 20, is_open: true, created_at: at(7), of_refund: false, lines: new Map([[71, 2]]) },
    ];
    const result = plan({
      invoices: [invoice({ credits })],
      returns: [back(50, 2), back(51, 1, { settled_at: at(6) })],
    });
    expect(result.get(50)?.open_note_id).toBe(20);
    expect(result.get(51)?.lines[0].quantity).toBe(1);
  });

  it('volvió la unidad regalada: no propone acreditar la cobrada', () => {
    const order_lines = [
      { ...line(10, 3), total_price: 500 },
      { ...line(11, 3), total_price: 0 },
    ];
    const invoices = [invoice({ items: [billed(70, null, 3, 5)] })];
    expect(plan({ order_lines, invoices }).size).toBe(0);
    const returned = (sales_order_item_id: number | null) => [
      back(50, 1, {
        items: [
          { sales_order_item_id, product_id: 3, product_variant_id: null, dispatched_quantity: 1 },
        ],
      }),
    ];
    // La cobrada sí; una vieja que no dice cuál de las dos volvió, no.
    expect(plan({ order_lines, invoices, returns: returned(10) }).get(50)?.lines).toEqual([
      { source_invoice_item_id: 70, quantity: 1 },
    ]);
    expect(plan({ order_lines, invoices, returns: returned(null) }).size).toBe(0);
  });

  it('usa la factura propia de la remisión', () => {
    const result = plan({
      invoices: [invoice({ id: 10, items: [billed(81, 11, 3, 5)] }), invoice()],
      returns: [back(50, 2, { invoice_id: 9 })],
    });
    expect(result.get(50)?.invoice_id).toBe(9);
  });

  it('ignora un producto que la factura no cobró', () => {
    expect(plan({ invoices: [invoice({ items: [billed(71, 12, 4, 5)] })] }).size).toBe(0);
  });
});
