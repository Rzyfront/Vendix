import {
  kitchenPaperItems,
  loadKitchenPaper,
  loadKitchenPaperView,
  pendingPaperOf,
  placeHybridPaper,
} from './kitchen-paper.util';
import { correctPaperLineInTx } from './kitchen-auto-fire.util';

/**
 * QUI-1507 — Como dueño de un restaurante con comandas impresas, quiero que el
 * papel liste también las gaseosas que elegí, para entregarlas con el pedido.
 */
describe('comanda física con lo que no se prepara (QUI-1507)', () => {
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id, product_id: id * 10, product_variant_id: null, quantity: 2, notes: null,
    cancelled_at: null, delivered_at: null, inventory_consumed_at_fire: false,
    fulfillment_destination: null, skip_kds: false, kitchen_ticket_items: [],
    products: { id: id * 10, name: `Producto ${id}`, product_type: 'physical', paper_delivery: true, kds_id: null },
    ...over,
  });
  const product = (over: Record<string, unknown>) => ({
    products: { id: 1, name: 'X', product_type: 'physical', paper_delivery: true, kds_id: null, ...over },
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
        settings: { restaurant: { kitchen_mode: 'physical', paper_delivery_mode: 'selected', ...o.restaurant } },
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
    ['«No»', { paper_delivery_mode: 'off' }],
    ['sin el ajuste guardado', { paper_delivery_mode: undefined }],
    ['cocina virtual', { kitchen_mode: 'virtual' }],
    ['híbrida que solo eligió el KDS', { kitchen_mode: 'hybrid', kds_delivery_mode: 'all', paper_delivery_mode: 'off' }],
  ])('%s: ni siquiera lee la orden', async (_l, restaurant) => {
    const db = client({ restaurant, lines: [line(1)] });
    expect(await loadKitchenPaper(db, 1, 7)).toBeNull();
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.order_items.findMany).not.toHaveBeenCalled();
  });

  it('«Solo los que yo elija»: la gaseosa elegida sí, el agua sin elegir no', async () => {
    expect(await pending({ lines: [line(1), line(2, product({ paper_delivery: null }))] })).toEqual([[1, 2]]);
  });

  it('«Todos»: van los físicos salvo el marcado «No»; servicios, reservas y platos nunca', async () => {
    const lines = [
      line(1, product({ paper_delivery: null })),
      line(2, product({ paper_delivery: false })),
      line(3, product({ product_type: 'service' })),
      line(4, product({ product_type: 'prepared' })),
      line(5, { notes: '[BOOKING:{"date":"2026-12-29"}]' }),
      line(6, { cancelled_at: new Date() }),
    ];
    expect(await pending({ restaurant: { paper_delivery_mode: 'all' }, lines })).toEqual([[1, 2]]);
  });

  it('lo que ya salió no se repite; si suben la cantidad, sale solo la diferencia', async () => {
    expect(await pending({ lines: [line(1), line(2)], events: [sent(90, 1, 2)] })).toEqual([[2, 2]]);
    expect(await pending({ lines: [line(1, { quantity: 5 })], events: [sent(90, 1, 2)] })).toEqual([[1, 3]]);
  });

  it('cancelar una parte y volver a pedirla vuelve a salir', async () => {
    const cancel = { event_type: 'item_cancelled', order_item_id: 1, payload: { quantity_after: 1 } };
    expect(await pending({ lines: [line(1)], events: [sent(90, 1, 2), cancel] })).toEqual([[1, 1]]);
  });

  it('bajar la cantidad en «Modificar productos» y volver a subirla vuelve a salir', async () => {
    const lowered = { event_type: 'item_updated', order_item_id: 1, payload: { quantity: 1 } };
    const raised = { event_type: 'item_updated', order_item_id: 1, payload: { quantity: 3 } };
    const lines = [line(1, { quantity: 3 })];
    expect(await pending({ lines, events: [sent(90, 1, 3), lowered] })).toEqual([[1, 2]]);
    expect(await pending({ lines, events: [sent(90, 1, 3), lowered, sent(91, 1, 2), raised] })).toEqual([]);
  });

  describe('corregir lo que ya salió en papel', () => {
    const correct = async (events: unknown[], quantity: number, keep: number, tasks: unknown[] = []) => {
      const rows = tasks as { kitchen_ticket_id: number }[];
      const tx = {
        kitchen_print_tasks: {
          findMany: jest.fn().mockResolvedValue(rows),
          findFirst: jest.fn(async ({ where }: any) =>
            rows.find((row) => row.kitchen_ticket_id === where.kitchen_ticket_id) ?? null),
          createMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const paper = await loadKitchenPaper(client({ lines: [line(1, { quantity })], events }), 1, 7);
      const result = await correctPaperLineInTx(tx as any, {
        store_id: 1, order_id: 7, paper, order_item_id: 1, keep,
      });
      return { result, queued: tx.kitchen_print_tasks.createMany.mock.calls.map(([a]) => a.data[0].document_id) };
    };
    const task = (kitchen_ticket_id: number, status: string) => ({
      kitchen_ticket_id, status, error_code: null, claim_id: null,
    });

    it('la imprimió una pantalla: de 3 a 1 devuelve la corrección para esa pantalla', async () => {
      expect(await correct([sent(90, 1, 3)], 3, 1)).toEqual({
        result: { document_id: '90:correction:-1:2:3', central: false }, queued: [],
      });
    });

    it('la imprimió el servidor: la corrección queda en su cola', async () => {
      expect(await correct([sent(90, 1, 3)], 3, 1, [task(90, 'printed')])).toEqual({
        result: { document_id: '90:correction:-1:2:3', central: true }, queued: ['90:correction:-1:2:3'],
      });
    });

    it('lo que sigue en cola saldrá bien: solo se corrige lo que ya está en papel', async () => {
      const events = [sent(90, 1, 3), sent(91, 1, 1)];
      const tasks = [task(90, 'printed'), task(91, 'pending')];
      expect((await correct(events, 4, 3, tasks)).result).toBeNull();
      expect((await correct(events, 4, 1, tasks)).queued).toEqual(['90:correction:-1:2:3']);
    });

    it('bajar, subir y volver a bajar saca otra hoja, no una repetida', async () => {
      const lowered = { event_type: 'item_updated', order_item_id: 1, payload: { quantity: 1 } };
      const events = [sent(90, 1, 3), lowered, sent(91, 1, 2)];
      const tasks = [task(90, 'printed'), task(91, 'printed')];
      expect((await correct(events, 3, 1, tasks)).queued).toEqual(['91:correction:-1:2:3']);
    });

    it('sin haber salido no hay nada que corregir', async () => {
      expect((await correct([], 3, 1)).result).toBeNull();
    });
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

  /**
   * QUI-1518 — Como dueño con pantalla e impresora, quiero elegir por separado
   * qué va al KDS y qué sale en la comanda.
   */
  describe('cocina híbrida (QUI-1518)', () => {
    const hybrid = { kitchen_mode: 'hybrid' };

    it('elige el papel sin mirar la opción del KDS', async () => {
      const lines = [
        line(1, product({ paper_delivery: true, kds_delivery: false })),
        line(2, product({ paper_delivery: false, kds_delivery: true })),
      ];
      expect(await pending({ restaurant: { ...hybrid, kds_delivery_mode: 'off' }, lines })).toEqual([[1, 2]]);
    });

    it('estar «Por entregar» en la pantalla no la quita del papel; un plato sí', async () => {
      const lines = [
        line(1, { kitchen_ticket_items: [{ id: 1, is_delivery_only: true }] }),
        line(2, { kitchen_ticket_items: [{ id: 2, is_delivery_only: false }] }),
      ];
      expect(await pending({ restaurant: hybrid, lines })).toEqual([[1, 2]]);
    });

    it('sale en la comanda de su estación; si esa no imprime, en otra; si ninguna, aparte', async () => {
      const load = (screen_only_kds_ids: number[]) =>
        loadKitchenPaper(
          client({
            restaurant: { ...hybrid, hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids } },
            lines: [line(1, product({ kds_id: 2 })), line(2)],
          }),
          1,
          7,
        );
      const tickets = [{ id: 90, kds_id: 1 }, { id: 91, kds_id: 2 }];
      const place = async (screenOnly: number[]) => {
        const paper = (await load(screenOnly))!;
        return placeHybridPaper(paper, pendingPaperOf(paper), tickets, 1)?.map((r) => [r.order_item_id, r.ticket_id]);
      };
      expect(await place([])).toEqual([[1, 91], [2, 90]]);
      expect(await place([2])).toEqual([[1, 90], [2, 90]]);
      expect(await place([1, 2])).toBeUndefined();
    });

    it('cada bebida se busca en la comanda donde salió', async () => {
      const event = sent(90, 1, 2) as any;
      event.payload.paper_items[0].ticket_id = 91;
      const db = client({ restaurant: hybrid, lines: [line(1)], events: [event] });
      expect(await loadKitchenPaperView(db, 1, 7)).toEqual({
        kitchen_paper_pending_item_ids: [],
        kitchen_paper_ticket_ids: [91],
      });
    });
  });
});
