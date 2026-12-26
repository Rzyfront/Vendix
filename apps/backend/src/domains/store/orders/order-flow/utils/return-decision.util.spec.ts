import { decidedNotRefunded, returnLimits, returnVersion } from './return-decision.util';

const line = { id: 1, quantity: 5 };
const decided = (extra: object) => ({
  order_item_id: 1, decision: 'replace', quantity: 1, inventory_action: 'write_off',
  replacement_status: 'delivered', ...extra,
});

describe('returnLimits (QUI-1402)', () => {
  it('sin nada decidido todo queda disponible', () => {
    expect(returnLimits(line, [], [])).toEqual({ available: 5, returnable: 5, decidable: 5, held: 5, pending_replacement: 0 });
  });

  it('lo repuesto y entregado deja al cliente con las mismas unidades', () => {
    expect(returnLimits(line, [], [decided({ quantity: 2 })])).toMatchObject({ available: 5, returnable: 5 });
  });

  it('lo pendiente por reponer no se puede decidir otra vez', () => {
    expect(returnLimits(line, [], [decided({ quantity: 2, replacement_status: 'pending' })])).toMatchObject({
      available: 3, returnable: 3, pending_replacement: 2,
    });
  });

  it('lo que asumió el cliente y ya volvió no entra dos veces al inventario, pero su dinero sigue disponible', () => {
    const rows = [decided({ decision: 'customer_assumes', quantity: 4, replacement_status: null, inventory_action: 'restock' })];
    expect(returnLimits(line, [], rows)).toMatchObject({ available: 5, returnable: 1 });
  });

  it('lo reembolsado descuenta una sola vez aunque también tenga su decisión', () => {
    expect(
      returnLimits(line, [{ order_item_id: 1, quantity: 2, inventory_action: 'restock' }], [
        decided({ decision: 'refund', quantity: 2, replacement_status: null }),
      ]),
    ).toMatchObject({ available: 3, returnable: 3 });
  });

  it('lo que volvió con la ruta solo se decide desde la remisión', () => {
    expect(returnLimits(line, [], [], 2)).toMatchObject({ available: 5, decidable: 3, held: 3 });
    expect(
      returnLimits(line, [{ order_item_id: 1, quantity: 2, inventory_action: 'restock', route_returned_quantity: 2 }], [], 2),
    ).toMatchObject({ available: 3, decidable: 3 });
  });

  it('lo que volvió con una remisión y lo que volvió por una decisión no entran dos veces', () => {
    const rows = [decided({ decision: 'customer_assumes', quantity: 3, replacement_status: null, inventory_action: 'restock' })];
    // Volvieron 2 con la remisión y 3 por la decisión: el cliente ya no tiene ninguna.
    expect(returnLimits(line, [], rows, 2)).toMatchObject({ decidable: 3, held: 0, returnable: 2 });
  });

  it('lo que volvió con una remisión hecha a mano tampoco entra al devolver su dinero', () => {
    expect(returnLimits(line, [], [], 2, 2)).toMatchObject({ available: 5, returnable: 3, held: 3 });
    const refund = (quantity: number, inventory_action: string) =>
      [{ order_item_id: 1, quantity, inventory_action }];
    // Se devolvió el dinero de esas 2: las otras 3 siguen con el cliente.
    expect(returnLimits(line, refund(2, 'no_return'), [], 2, 2)).toMatchObject({ available: 3, returnable: 3, held: 3 });
    // Volvieron las otras 3: solo quedan las 2 que ya están en la tienda.
    expect(returnLimits(line, refund(3, 'restock'), [], 2, 2)).toMatchObject({ available: 2, returnable: 0, held: 0 });
  });

  it('un reembolso sin producto es primero de lo que ya estaba en la tienda', () => {
    expect(decidedNotRefunded(3, [])).toBe(3);
    expect(decidedNotRefunded(3, [
      { quantity: 2, inventory_action: 'no_return' }, { quantity: 1, inventory_action: 'restock' },
    ])).toBe(1);
  });

  it('la versión cambia con cada decisión o reembolso', () => {
    expect(returnVersion([], [])).toBe('0:0');
    expect(returnVersion([{ id: 3 }, { id: 9 }], [{ id: 4 }])).toBe('9:4');
  });
});
