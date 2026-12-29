import {
  CustomerOrderProgressFacts,
  customerOrderProgress,
} from './customer-order-progress.util';

const dish = (...rows: { status: string; is_delivery_only?: boolean }[]) => ({
  products: { product_type: 'prepared' },
  kitchen_ticket_items: rows,
});
const good = { products: { product_type: 'physical' }, kitchen_ticket_items: [] };

const progress = (
  facts: Partial<CustomerOrderProgressFacts>,
  industries = ['restaurant'],
) =>
  customerOrderProgress(
    {
      state: 'pending_payment',
      delivery_type: 'home_delivery',
      order_items: [dish()],
      ...facts,
    },
    industries,
  );

describe('customerOrderProgress (QUI-1486)', () => {
  it('restaurante: avanza con la cocina aunque el pago siga pendiente', () => {
    expect(progress({})).toEqual({
      kitchen: true,
      fulfillment: 'delivery',
      stage: 'confirmed',
    });
    const at = (...statuses: string[]) =>
      progress({ order_items: statuses.map((status) => dish({ status })) }).stage;
    expect(at('pending')).toBe('preparing');
    expect(at('in_preparation')).toBe('preparing');
    expect(at('ready', 'in_preparation')).toBe('preparing');
    expect(at('ready', 'ready')).toBe('ready');
    // Entregado en cocina = salió de cocina, no que llegó al cliente.
    expect(at('delivered', 'ready')).toBe('ready');
  });

  it('un plato que aún no entra a cocina impide decir «Listo»', () => {
    expect(progress({ order_items: [dish({ status: 'ready' }), dish()] }).stage).toBe('preparing');
    // Comanda cancelada: ese plato vuelve a estar pendiente de cocina.
    expect(progress({ order_items: [dish({ status: 'cancelled' })] }).stage).toBe('confirmed');
    // La fila viva manda sobre un reenvío ya cerrado.
    expect(
      progress({ order_items: [dish({ status: 'delivered' }, { status: 'pending' })] }).stage,
    ).toBe('preparing');
  });

  it('las líneas canceladas no cuentan', () => {
    const cancelled = { ...dish(), cancelled_at: new Date() };
    expect(progress({ order_items: [cancelled, dish({ status: 'ready' })] }).stage).toBe('ready');
    expect(progress({ order_items: [cancelled, good] }).kitchen).toBe(false);
  });

  it('nunca habla de cocina si no es restaurante o no hay nada que cocinar', () => {
    expect(progress({ order_items: [dish({ status: 'ready' })] }, ['retail'])).toEqual({
      kitchen: false,
      fulfillment: 'delivery',
      stage: 'confirmed',
    });
    expect(progress({ order_items: [good] }).kitchen).toBe(false);
    // Solo pasa por el tablero para entregarse: nace en «ready», no se cocina.
    expect(
      progress({
        order_items: [{ ...good, kitchen_ticket_items: [{ status: 'ready', is_delivery_only: true }] }],
      }),
    ).toMatchObject({ kitchen: false, stage: 'confirmed' });
    expect(progress({ order_items: [{ ...dish(), skip_kds: true }] }).kitchen).toBe(false);
    expect(progress({ order_items: [{ ...dish(), fulfillment_destination: 'stock' }] }).kitchen).toBe(false);
  });

  it('la orden en preparación mueve el paso aunque la cocina no registre nada', () => {
    expect(progress({ state: 'processing' }).stage).toBe('preparing');
    expect(progress({ state: 'pending_delivery' }).stage).toBe('preparing');
    expect(progress({ state: 'processing', order_items: [good] }, ['retail']).stage).toBe('preparing');
  });

  it('en camino: despachada, con remisión confirmada o tomada por un domiciliario', () => {
    expect(progress({ state: 'shipped' }).stage).toBe('on_the_way');
    expect(progress({ dispatch_notes: [{ status: 'confirmed' }] }).stage).toBe('on_the_way');
    expect(progress({ claimed_by_carrier_user_id: 4 }).stage).toBe('on_the_way');
    // Una remisión en borrador no es una salida.
    expect(progress({ dispatch_notes: [{ status: 'draft' }] }).stage).toBe('confirmed');
    // Para recoger no existe «En camino».
    expect(progress({ state: 'shipped', delivery_type: 'pickup' })).toMatchObject({
      fulfillment: 'pickup',
      stage: 'ready',
    });
  });

  it('ofrecida a los domiciliarios no va en camino hasta que uno la toma', () => {
    const offered = { dispatch_pool_at: new Date(), dispatch_notes: [{ status: 'confirmed' }] };
    expect(progress(offered).stage).toBe('preparing');
    expect(progress({ ...offered, order_items: [dish({ status: 'ready' })] }).stage).toBe('ready');
    expect(progress({ ...offered, claimed_by_carrier_user_id: 4 }).stage).toBe('on_the_way');
  });

  it('entregado: la orden se entrega o finaliza, o llegó toda la mercancía', () => {
    expect(progress({ state: 'delivered' }).stage).toBe('completed');
    expect(progress({ state: 'finished' }).stage).toBe('completed');
    const notes = [{ status: 'delivered' }, { status: 'invoiced' }];
    expect(progress({ state: 'shipped', dispatch_notes: notes, dispatch_fulfillment: 'full' }).stage).toBe('completed');
    expect(progress({ state: 'shipped', dispatch_notes: notes, dispatch_fulfillment: 'partial' }).stage).toBe('on_the_way');
  });

  describe('«Entregado» en cocina no es la entrega al cliente', () => {
    const bridge = { event_type: 'state_changed', from_state: 'processing', actor_source: 'listener' };
    const byHand = (order_item_id: number, payload: unknown = null) => ({
      event_type: 'item_delivered',
      order_item_id,
      payload,
    });
    const line = (id: number) => ({ ...dish({ status: 'delivered' }), id });
    const delivered = (facts: Partial<CustomerOrderProgressFacts>) =>
      progress({
        state: 'delivered',
        delivery_type: 'pickup',
        order_items: [line(1), line(2)],
        order_events: [bridge],
        ...facts,
      }).stage;

    it('para recoger o por acordar sigue en «Listo» hasta la entrega real o el cierre', () => {
      expect(delivered({})).toBe('ready');
      expect(delivered({ delivery_type: 'other', shipping_address_id: 3 })).toBe('ready');
      expect(delivered({ state: 'finished' })).toBe('completed');
    });

    it('«Entregas automáticas» tampoco cuenta como entrega al cliente', () => {
      const order_events = [bridge, byHand(2, { automatic: true }), byHand(1, { automatic: true })];
      expect(delivered({ order_events })).toBe('ready');
      const goods = { order_events: [bridge, byHand(1, { automatic: true })], order_items: [{ ...good, id: 1 }] };
      expect(delivered(goods)).toBe('ready');
      // A domicilio y sin cocina no hay paso «Listo».
      expect(delivered({ ...goods, delivery_type: 'other', shipping_address_id: 3 })).toBe('preparing');
    });

    it('una persona o el despacho sí la entregan', () => {
      expect(delivered({ order_events: [{ ...bridge, actor_source: 'http' }] })).toBe('completed');
      expect(delivered({ order_events: [{ ...bridge, from_state: 'shipped' }] })).toBe('completed');
      expect(delivered({ order_events: [bridge, byHand(2), byHand(1)] })).toBe('completed');
      // Falta una línea por entregar a mano, o esa entrega se deshizo.
      expect(delivered({ order_events: [bridge, byHand(1)] })).toBe('ready');
      const undone = { event_type: 'item_delivery_reverted', order_item_id: 2 };
      expect(delivered({ order_events: [bridge, undone, byHand(2), byHand(1)] })).toBe('ready');
    });

    it('en mesa, salir de cocina es llegar al cliente', () => {
      expect(delivered({ delivery_type: 'dine_in' })).toBe('completed');
    });
  });

  it('una comanda terminada que vence al cierre del día sigue en «Listo»', () => {
    const expired = (ready_at: Date | null) =>
      progress({
        state: 'processing',
        order_items: [{ ...dish(), kitchen_ticket_items: [{ status: 'expired', kitchen_ticket: { ready_at } }] }],
      }).stage;
    expect(expired(new Date())).toBe('ready');
    expect(expired(null)).toBe('preparing');
  });

  it('cancelada o reembolsada manda sobre todo lo demás', () => {
    for (const state of ['cancelled', 'refunded']) {
      expect(progress({ state, order_items: [dish({ status: 'ready' })] }).stage).toBe('cancelled');
    }
  });

  it('un envío coordinado es domicilio solo si tiene dirección', () => {
    expect(progress({ delivery_type: 'other' }).fulfillment).toBe('pickup');
    expect(progress({ delivery_type: 'other', shipping_address_snapshot: { city: 'X' } }).fulfillment).toBe('delivery');
    expect(progress({ delivery_type: 'pickup', shipping_address_id: 3 }).fulfillment).toBe('pickup');
  });
});
