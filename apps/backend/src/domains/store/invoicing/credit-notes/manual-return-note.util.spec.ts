import { planManualNote } from './manual-return-note.util';
import type { UndeliveredReturn } from './undelivered-return.util';

/** Entrega parcial con `quantity` unidades por descontar de la línea 71 de la factura 9. */
const open = (id: number, quantity: number, over: Partial<UndeliveredReturn> = {}) =>
  ({
    id,
    replaced: false,
    noted_lines: [],
    proposal: {
      invoice: { id: 9 },
      items: [{ source_invoice_item_id: 71, quantity, unit_price: 100 }],
      order_items: { 71: 11 },
    },
    ...over,
  }) as unknown as UndeliveredReturn;
const line = (quantity: number, total_amount: number, source_invoice_item_id = 71) => ({
  source_invoice_item_id,
  quantity,
  total_amount,
});
const plan = (over: Partial<Parameters<typeof planManualNote>[0]>) =>
  planManualNote({ invoice_id: 9, returns: [open(50, 2)], lines: [line(3, 357)], refunded: [], ...over });
const note = { id: 5, invoice_number: 'NC-5', status: 'draft' } as never;
const noted = (id: number, status = 'draft') =>
  open(id, 0, {
    proposal: null,
    noted_lines: [
      {
        order_item_id: 11,
        source_invoice_item_id: 71,
        quantity: 2,
        note: { ...(note as object), status } as never,
      },
    ],
  });

describe('planManualNote: qué lleva una nota hecha a mano de cada entrega parcial', () => {
  it('cuenta solo lo que volvió, con su parte del valor', () => {
    expect(plan({}).links).toEqual([
      {
        return_id: 50,
        amount: 238,
        items: [{ order_item_id: 11, source_invoice_item_id: 71, quantity: 2 }],
      },
    ]);
  });

  it('reparte entre varias entregas y los centavos suman justo la línea', () => {
    const { links } = plan({ returns: [open(50, 1), open(51, 1), open(52, 1)], lines: [line(3, 100)] });
    expect(links.map((link) => link.amount)).toEqual([33.33, 33.34, 33.33]);
  });

  it('otro producto, otra factura o una entrega ya repuesta no cuentan', () => {
    expect(plan({ lines: [line(3, 357, 72)] }).links).toEqual([]);
    expect(plan({ invoice_id: 8 }).links).toEqual([]);
    expect(plan({ returns: [open(50, 2, { replaced: true })] }).links).toEqual([]);
  });

  it('lo que incluye de un reembolso no baja la deuda otra vez', () => {
    const { links } = plan({ lines: [line(2, 238)], refunded: [{ order_item_id: 11, quantity: 1 }] });
    expect(links).toMatchObject([{ amount: 119, items: [{ quantity: 1 }] }]);
  });

  it('avisa si repite unidades de una nota de entrega sin aceptar', () => {
    expect(plan({ returns: [noted(50)], lines: [line(2, 238)] }).repeated).toMatchObject({ id: 5 });
    expect(plan({ returns: [noted(50), open(51, 2)] }).repeated).toMatchObject({ id: 5 });
  });

  it('no avisa si caben en otra entrega sin nota, es otro producto o la otra ya se aceptó', () => {
    expect(plan({ returns: [noted(50), open(51, 3)] }).repeated).toBeNull();
    expect(plan({ returns: [noted(50)], lines: [line(2, 238, 72)] }).repeated).toBeNull();
    expect(plan({ returns: [noted(50, 'accepted')], lines: [line(2, 238)] }).repeated).toBeNull();
  });
});
