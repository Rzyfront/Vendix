import { COUNTER_SALE_WHERE, isCounterSale, SALE_LANE_SQL, saleLane } from './sale-lane.util';

describe('saleLane (QUI-1533)', () => {
  it.each([
    ['venta de caja', { channel: 'pos', created_by_user_id: 4 }, 'pos'],
    ['venta de caja sin autor', { channel: 'pos', created_by_user_id: null }, 'pos'],
    ['pedido de WhatsApp que registró la tienda', { channel: 'whatsapp', created_by_user_id: 4 }, 'pos'],
    ['pedido que el cliente terminó por WhatsApp', { channel: 'whatsapp', created_by_user_id: null }, 'whatsapp'],
    ['tienda en línea', { channel: 'ecommerce', created_by_user_id: 4 }, 'ecommerce'],
    ['sin canal', { channel: null, created_by_user_id: 4 }, null],
  ])('%s', (_name, order, lane) => {
    expect(saleLane(order)).toBe(lane);
    expect(isCounterSale(order)).toBe(lane === 'pos');
  });

  it('el filtro y el SQL dicen lo mismo', () => {
    expect(COUNTER_SALE_WHERE).toEqual({
      OR: [{ channel: 'pos' }, { channel: 'whatsapp', created_by_user_id: { not: null } }],
    });
    expect(SALE_LANE_SQL.sql.replace(/\s+/g, ' ')).toContain(
      "WHEN o.channel::text = 'whatsapp' AND o.created_by_user_id IS NOT NULL THEN 'pos' ELSE o.channel::text",
    );
  });
});
