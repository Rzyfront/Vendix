import {
  LINE_CHARGED_TEXT,
  LINE_FIRED_OR_DELIVERED_TEXT,
  tableLineRemoveBlock,
} from './table-line-remove-block.util';

describe('tableLineRemoveBlock (QUI-1210 + QUI-1278)', () => {
  it('una línea sin enviar se puede quitar', () => {
    expect(tableLineRemoveBlock({ kitchen_ticket_items: [] }, false)).toBeNull();
  });

  it('una cuenta cobrada no deja quitar nada', () => {
    expect(tableLineRemoveBlock({ kitchen_ticket_items: [] }, true)).toBe(LINE_CHARGED_TEXT);
  });

  it('un plato enviado a cocina no se quita desde la mesa', () => {
    expect(tableLineRemoveBlock({ kitchen_ticket_items: [{ status: 'pending' }] }, false)).toBe(
      LINE_FIRED_OR_DELIVERED_TEXT,
    );
    expect(
      tableLineRemoveBlock({ kitchen_ticket_items: [{ status: 'ready', is_delivery_only: false }] }, false),
    ).toBe(LINE_FIRED_OR_DELIVERED_TEXT);
  });

  it('QUI-1278: un producto «Por entregar» aún sin entregar sí se quita desde la mesa', () => {
    expect(
      tableLineRemoveBlock(
        {
          delivered_at: null,
          inventory_consumed_at_fire: false,
          kitchen_ticket_items: [{ status: 'ready', is_delivery_only: true }, { status: 'cancelled' }],
        },
        false,
      ),
    ).toBeNull();
  });

  it('QUI-1366: también mientras su estación no lo ha marcado listo', () => {
    expect(
      tableLineRemoveBlock({ kitchen_ticket_items: [{ status: 'pending', is_delivery_only: true }] }, false),
    ).toBeNull();
  });

  it('QUI-1278: ya entregado o consumido al fire sigue bloqueado', () => {
    expect(
      tableLineRemoveBlock(
        { delivered_at: new Date(), kitchen_ticket_items: [{ status: 'delivered', is_delivery_only: true }] },
        false,
      ),
    ).toBe(LINE_FIRED_OR_DELIVERED_TEXT);
    expect(
      tableLineRemoveBlock(
        { inventory_consumed_at_fire: true, kitchen_ticket_items: [{ status: 'ready', is_delivery_only: true }] },
        false,
      ),
    ).toBe(LINE_FIRED_OR_DELIVERED_TEXT);
  });
});
