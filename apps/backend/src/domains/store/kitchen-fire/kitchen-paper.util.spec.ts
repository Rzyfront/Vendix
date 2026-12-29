import {
  kitchenPaperItems,
  loadKitchenPaper,
  loadKitchenPaperView,
  pendingPaperOf,
} from './kitchen-paper.util';

/**
 * QUI-1507 — Como dueño de un restaurante con comandas impresas, quiero que el
 * papel liste también las gaseosas que elegí, para entregarlas con el pedido.
 */
describe('comanda física con lo que no se prepara (QUI-1507)', () => {
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id, product_id: id * 10, product_variant_id: null, quantity: 2, notes: null,
    cancelled_at: null, delivered_at: null, inventory_consumed_at_fire: false,
    fulfillment_destination: null, skip_kds: false, kitchen_ticket_items: [],
    products: { id: id * 10, name: `Producto ${id}`, product_type: 'physical', kds_delivery: true, kds_id: null },
    ...over,
  });
  const product = (over: Record<string, unknown>) => ({
    products: { id: 1, name: 'X', product_type: 'physical', kds_delivery: true, kds_id: null, ...over },
  });
  const sent = (ticket: number, id: number, quantity: number, product_id = id * 10) => ({
    event_type: 'kitchen_fired', order_item_id: null,
    payload: {
      ticket_ids: [ticket],
      paper_items: [{ order_item_id: id, product_id, product_variant_id: null, quantity }],
    },
  });

  const client = (o: {
    lines?: unknown[]; events?: unknown[]; restaurant?: Record<string, unknown>;
    order?: Record<string, unknown>; industries?: string[];
  }) => ({
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({
        settings: { restaurant: { kitchen_mode: 'physical', kds_delivery_mode: 'selected', ...o.restaurant } },
      }),
    },
    stores: { findFirst: jest.fn().mockResolvedValue({ industries: o.industries ?? ['restaurant'] }) },
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        state: 'processing', fulfillment_schedule: null, table_sessions: [], ...o.order,
      }),
    },
    order_items: { findMany: jest.fn().mockResolvedValue(o.lines ?? []) },
    order_events: { findMany: jest.fn().mockResolvedValue(o.events ?? []) },
  });
  const pending = async (o: Parameters<typeof client>[0], opts = {}) =>
    pendingPaperOf(await loadKitchenPaper(client(o), 1, 7), opts).map((r) => [r.order_item_id, r.quantity]);

  it.each([
    ['«No»', { kds_delivery_mode: 'off' }],
    ['sin el ajuste guardado', { kds_delivery_mode: undefined }],
    ['cocina virtual', { kitchen_mode: 'virtual' }],
    ['cocina híbrida', { kitchen_mode: 'hybrid' }],
  ])('%s: ni siquiera lee la orden', async (_l, restaurant) => {
    const db = client({ restaurant, lines: [line(1)] });
    expect(await loadKitchenPaper(db, 1, 7)).toBeNull();
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.order_items.findMany).not.toHaveBeenCalled();
  });

  it('«Solo los que yo elija»: la gaseosa elegida sí, el agua sin elegir no', async () => {
    expect(await pending({ lines: [line(1), line(2, product({ kds_delivery: null }))] })).toEqual([[1, 2]]);
  });

  it('«Todos»: van los físicos salvo el marcado «No»; servicios, reservas y platos nunca', async () => {
    const lines = [
      line(1, product({ kds_delivery: null })),
      line(2, product({ kds_delivery: false })),
      line(3, product({ product_type: 'service' })),
      line(4, product({ product_type: 'prepared' })),
      line(5, { notes: '[BOOKING:{"date":"2026-12-29"}]' }),
      line(6, { cancelled_at: new Date() }),
    ];
    expect(await pending({ restaurant: { kds_delivery_mode: 'all' }, lines })).toEqual([[1, 2]]);
  });

  it('lo que ya salió no se repite; si suben la cantidad, sale solo la diferencia', async () => {
    expect(await pending({ lines: [line(1), line(2)], events: [sent(90, 1, 2)] })).toEqual([[2, 2]]);
    expect(await pending({ lines: [line(1, { quantity: 5 })], events: [sent(90, 1, 2)] })).toEqual([[1, 3]]);
  });

  it('cancelar una parte y volver a pedirla vuelve a salir', async () => {
    const cancel = { event_type: 'item_cancelled', order_item_id: 1, payload: { quantity_after: 1 } };
    expect(await pending({ lines: [line(1)], events: [sent(90, 1, 2), cancel] })).toEqual([[1, 1]]);
  });

  it('editar la orden recrea las líneas: el mismo producto no sale otra vez', async () => {
    expect(await pending({ lines: [line(5, { product_id: 10 })], events: [sent(90, 1, 2, 10)] })).toEqual([]);
  });

  it('entregado a mano no se envía; con «Entregas automáticas» sí', async () => {
    const lines = [line(1, { delivered_at: new Date() })];
    expect(await pending({ lines })).toEqual([]);
    expect(await pending({ lines, restaurant: { auto_delivery: true } })).toEqual([[1, 2]]);
  });

  it('un programado espera su envío, aunque ya esté pagado y cerrado', async () => {
    const order = { state: 'finished', fulfillment_schedule: { id: 1 } };
    const lines = [line(1)];
    expect(await pending({ lines, order })).toEqual([]);
    expect(await pending({ lines, order }, { allowScheduled: true })).toEqual([[1, 2]]);
    expect(await pending({ lines, order: { state: 'finished' } }, { allowScheduled: true })).toEqual([]);
  });

  it('cancelar toda la orden cuenta como cancelada la línea que ya salió', async () => {
    const paper = await loadKitchenPaper(
      client({ lines: [line(1)], events: [sent(90, 1, 2)], order: { state: 'cancelled' } }), 1, 7,
    );
    expect(kitchenPaperItems(paper!.sends)).toMatchObject([
      { id: -1, order_item_id: 1, kitchen_ticket_id: 90, status: 'cancelled', quantity: 2 },
    ]);
  });

  it('las pantallas reciben qué falta y qué hojas reimprimir', async () => {
    const db = client({ lines: [line(1), line(2)], events: [sent(90, 1, 2)] });
    expect(await loadKitchenPaperView(db, 1, 7)).toEqual({
      kitchen_paper_pending_item_ids: [2],
      kitchen_paper_ticket_ids: [90],
    });
  });
});
