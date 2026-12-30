import { KitchenFireService } from './kitchen-fire.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1278 — productos que no se preparan (agua, gaseosa, cerveza) llegan al
 * KDS de su estación como «Por entregar» y se entregan con un toque.
 */
describe('KitchenFireService — entrega por KDS (QUI-1278)', () => {
  const restaurantSettings = (mode: string) => ({
    restaurant: { kds_delivery_mode: mode, kitchen_mode: 'virtual' },
  });

  function buildTx(opts: {
    mode?: string;
    lines?: unknown[];
    joinable?: Array<{ id: number; kds_id: number }>;
  }) {
    let nextTicketId = 500;
    return {
      $executeRaw: jest.fn().mockResolvedValue(1),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: opts.mode ? restaurantSettings(opts.mode) : {},
        }),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          state: 'processing',
          fulfillment_schedule: null,
          table_sessions: [{ table_id: 4 }],
        }),
      },
      order_items: { findMany: jest.fn().mockResolvedValue(opts.lines ?? []) },
      kds: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      kitchen_tickets: {
        findMany: jest.fn().mockResolvedValue(opts.joinable ?? []),
        count: jest.fn().mockResolvedValue(2),
        create: jest.fn().mockImplementation(() => Promise.resolve({ id: nextTicketId++ })),
      },
      kitchen_ticket_items: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
  }

  const line = (id: number, kds_delivery: boolean | null, kds_id: number | null) => ({
    id,
    product_id: 100 + id,
    product_variant_id: null,
    quantity: 2,
    notes: null,
    fulfillment_destination: 'stock',
    skip_kds: true,
    variant_attributes: null,
    variant_sku: null,
    product_variants: null,
    products: { product_type: 'physical', kds_delivery, kds_id },
  });

  function build(extra: { prisma?: Record<string, unknown>; orderSync?: unknown } = {}) {
    const kdsSessions = { assertCanMutateStationTicket: jest.fn().mockResolvedValue(undefined) };
    const sse = { push: jest.fn() };
    const moduleRef = { get: jest.fn().mockReturnValue(extra.orderSync ?? null) };
    const service = new KitchenFireService(
      (extra.prisma ?? {}) as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      sse as any,
      kdsSessions as any,
      undefined,
      undefined,
      moduleRef as any,
    );
    return { service, kdsSessions, sse };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, user_id: 9 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('sendDeliveryLinesInTx', () => {
    it('con la tienda en «No» no escribe nada ni toma locks', async () => {
      const tx = buildTx({ lines: [line(1, true, null)] });
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7);
      expect(res).toMatchObject({ createdTicketIds: [], joinedTicketIds: [], orderItemIds: [] });
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.order_items.findMany).not.toHaveBeenCalled();
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
    });

    it('«Solo los que yo elija»: el agua marcada entra en «Pendientes» de su estación; la gaseosa no marcada no va', async () => {
      const tx = buildTx({ mode: 'selected', lines: [line(1, true, 3), line(2, null, 3)] });
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7);

      expect(res.orderItemIds).toEqual([1]);
      expect(res.createdTicketIds).toEqual([500]);
      const data = tx.kitchen_tickets.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        store_id: 1,
        order_id: 7,
        table_id: 4,
        kds_id: 3,
        status: 'pending',
        daily_number: 3,
      });
      expect(data).not.toHaveProperty('ready_at');
      expect(data.items.create).toEqual([
        expect.objectContaining({
          order_item_id: 1,
          status: 'pending',
          is_delivery_only: true,
          quantity: 2,
        }),
      ]);
    });

    it('cada estación recibe solo lo suyo y se une al ticket del fire de su misma estación', async () => {
      // Hamburguesa (fire) ya creó el ticket 40 en Cocina (kds 1); la cerveza va a Barra (kds 2).
      const tx = buildTx({
        mode: 'all',
        lines: [line(1, null, null), line(2, null, 2)],
        joinable: [{ id: 40, kds_id: 1 }],
      });
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7, { joinTicketIds: [40] });

      expect(res.joinedTicketIds).toEqual([40]);
      expect(tx.kitchen_ticket_items.createMany.mock.calls[0][0].data).toEqual([
        expect.objectContaining({
          kitchen_ticket_id: 40,
          order_item_id: 1,
          is_delivery_only: true,
          status: 'pending',
        }),
      ]);
      expect(res.createdTicketIds).toEqual([500]);
      expect(tx.kitchen_tickets.create.mock.calls[0][0].data.kds_id).toBe(2);
    });

    it('«Todos»: el producto marcado «No» no va', async () => {
      const tx = buildTx({ mode: 'all', lines: [line(1, false, null)] });
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7);
      expect(res.orderItemIds).toEqual([]);
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
    });

    it('nunca toca inventario', async () => {
      const tx = buildTx({ mode: 'all', lines: [line(1, null, null)] }) as any;
      tx.stock_levels = new Proxy({}, { get: () => { throw new Error('no stock'); } });
      tx.inventory_movements = tx.stock_levels;
      const { service } = build();
      await expect(service.sendDeliveryLinesInTx(tx, 1, 7)).resolves.toBeDefined();
    });

    it('dryRun solo cuenta, sin lock ni escritura', async () => {
      const tx = buildTx({ mode: 'all', lines: [line(1, null, null)] });
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7, { dryRun: true });
      expect(res.orderItemIds).toEqual([1]);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
      expect(tx.kitchen_ticket_items.createMany).not.toHaveBeenCalled();
    });

    it('dryRun sin KDS por defecto activo no cuenta líneas (el envío real tampoco las manda)', async () => {
      const tx = buildTx({ mode: 'all', lines: [line(1, null, null)] });
      tx.kds.findFirst.mockResolvedValue(null);
      const { service } = build();
      const res = await service.sendDeliveryLinesInTx(tx as any, 1, 7, { dryRun: true });
      expect(res.orderItemIds).toEqual([]);
      const real = await service.sendDeliveryLinesInTx(tx as any, 1, 7);
      expect(real.orderItemIds).toEqual([]);
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1507 — cocina física: solo sale el papel', () => {
    const paperTx = (over: { kitchen_auto_fire?: unknown; restaurant?: Record<string, unknown> } = {}) => {
      const chosen = (id: number, paper_delivery: boolean | null) => {
        const row = line(id, null, null);
        return { ...row, products: { ...row.products, paper_delivery } };
      };
      const tx = buildTx({ mode: 'selected', lines: [chosen(1, true), chosen(2, null)] }) as any;
      const settings = {
        restaurant: {
          paper_delivery_mode: 'selected', kitchen_mode: 'physical', kitchen_auto_fire: over.kitchen_auto_fire,
          ...over.restaurant,
        },
      };
      tx.kds.findMany = jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]);
      tx.store_settings.findFirst.mockResolvedValue({ settings });
      tx.order_events = { findMany: jest.fn().mockResolvedValue([]) };
      tx.kitchen_tickets.updateMany = jest.fn();
      tx.kitchen_print_tasks = { createMany: jest.fn() };
      return tx;
    };
    const withHistory = () => {
      const built = build();
      const record = jest.fn();
      (built.service as any).orderHistoryService = { record };
      return { ...built, record };
    };

    it('agregar a una mesa no imprime ni deja nada esperando', async () => {
      const tx = paperTx();
      const { service } = withHistory();
      const res = await service.sendDeliveryLinesInTx(tx, 1, 7);
      expect(res).toMatchObject({ createdTicketIds: [], orderItemIds: [] });
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
    });

    it('sin platos crea una hoja sin filas de cocina y anota lo que salió', async () => {
      const tx = paperTx({ kitchen_auto_fire: { enabled: true } });
      const { service, record } = withHistory();
      const res = await service.sendDeliveryLinesInTx(tx, 1, 7, { paper: true });

      // `orderItemIds` vacío: el cobro no deja la orden abierta por esto.
      expect(res).toMatchObject({ createdTicketIds: [500], orderItemIds: [], paperItemIds: [1] });
      const { data } = tx.kitchen_tickets.create.mock.calls[0][0];
      expect(data).toMatchObject({ order_id: 7, table_id: 4, kds_id: 1, status: 'delivered' });
      expect(data).not.toHaveProperty('items');
      expect(data).not.toHaveProperty('daily_number');
      expect(tx.kitchen_ticket_items.createMany).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          type: 'kitchen_fired',
          payload: expect.objectContaining({
            ticket_ids: [500],
            order_item_ids: [],
            paper_items: [
              { order_item_id: 1, product_id: 101, product_variant_id: null, quantity: 2 },
            ],
          }),
        }),
      );
      expect(tx.kitchen_print_tasks.createMany.mock.calls[0][0].data).toMatchObject([
        { kitchen_ticket_id: 500, document_id: '500:round' },
      ]);
    });

    describe('QUI-1518 — cocina híbrida: el KDS y la comanda se eligen por separado', () => {
      const send = async (restaurant: Record<string, unknown>) => {
        const tx = paperTx({
          kitchen_auto_fire: { enabled: true },
          restaurant: {
            kitchen_mode: 'hybrid',
            hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [] },
            ...restaurant,
          },
        });
        const { service } = withHistory();
        const res = await service.sendDeliveryLinesInTx(tx, 1, 7, { paper: true });
        return {
          res,
          tickets: tx.kitchen_tickets.create.mock.calls.map(([a]: any) => a.data),
          printed: tx.kitchen_print_tasks.createMany.mock.calls.flatMap(([a]: any) =>
            a.data.map((task: any) => task.kitchen_ticket_id),
          ),
        };
      };

      it('KDS sí y comanda no: va a la pantalla y no imprime', async () => {
        const { res, tickets, printed } = await send({ kds_delivery_mode: 'all', paper_delivery_mode: 'off' });
        expect(res.orderItemIds).toEqual([1, 2]);
        expect(res.paperItemIds).toBeUndefined();
        expect(tickets).toHaveLength(1);
        expect(tickets[0].status).toBe('pending');
        expect(printed).toEqual([]);
      });

      it('comanda sí y KDS no: solo sale la hoja, sin nada esperando en la pantalla', async () => {
        const { res, tickets, printed } = await send({ kds_delivery_mode: 'off' });
        expect(res).toMatchObject({ orderItemIds: [], paperItemIds: [1] });
        expect(tickets).toHaveLength(1);
        expect(tickets[0]).toMatchObject({ status: 'delivered', kds_id: 1 });
        expect(tickets[0]).not.toHaveProperty('items');
        expect(printed).toEqual([500]);
      });

      it('las dos: cada una con lo que se eligió en su opción', async () => {
        const { res, tickets, printed } = await send({ kds_delivery_mode: 'all' });
        expect(res).toMatchObject({ orderItemIds: [1, 2], paperItemIds: [1], createdTicketIds: [500, 501] });
        expect(tickets.map((t: any) => t.status)).toEqual(['pending', 'delivered']);
        expect(printed).toEqual([501]);
      });

      it('la hoja sale en una estación que imprima', async () => {
        const { tickets } = await send({
          kds_delivery_mode: 'off',
          hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [1] },
        });
        expect(tickets[0].kds_id).toBe(2);
      });
    });

    it('dryRun solo cuenta', async () => {
      const tx = paperTx();
      const { service } = withHistory();
      const res = await service.sendDeliveryLinesInTx(tx, 1, 7, { paper: true, dryRun: true });
      expect(res).toMatchObject({ orderItemIds: [], paperItemIds: [1] });
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.kitchen_tickets.create).not.toHaveBeenCalled();
    });

    it('el envío suelto no mueve el pedido programado ni pide entregas', async () => {
      const tx = paperTx();
      tx.$transaction = jest.fn((run: any) => run(tx));
      const { service } = build({ prisma: tx });
      jest.spyOn(service, 'emitDeliveryTicketsAfterCommit').mockResolvedValue();
      const emit = jest.spyOn((service as any).eventEmitter, 'emit');
      const withinTx = jest.fn();
      const res = await service.sendPendingDeliveryLines(7, { withinTx });
      expect(res).toMatchObject({ kitchen_ticket_ids: [500], fired_item_ids: [1], paper_only: true });
      expect(withinTx).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe('deliverTicketItem', () => {
    const row = (status: string, is_delivery_only = true, is_takeaway = false) => ({
      id: 70,
      order_item: { is_takeaway },
      status,
      is_delivery_only,
      order_item_id: 11,
      kitchen_ticket_id: 40,
      kitchen_ticket: { id: 40, kds_id: 2, order_id: 7 },
    });

    function prismaWith(r: unknown, open: { table?: boolean; station?: boolean } = {}) {
      const prisma: any = {
        $transaction: jest.fn((cb: any) => cb(prisma)),
        table_sessions: { findFirst: jest.fn().mockResolvedValue(open.table ? { id: 5 } : null) },
        service_sessions: { findFirst: jest.fn().mockResolvedValue(open.station ? { id: 6 } : null) },
        kds: { findFirst: jest.fn().mockResolvedValue({ name: 'Barra' }) },
        kitchen_ticket_items: {
          findFirst: jest.fn().mockResolvedValue(r),
          updateManyAndReturn: jest.fn().mockResolvedValue([]),
        },
        kitchen_tickets: {
          findFirst: jest.fn().mockResolvedValue({ id: 40, status: 'delivered', items: [] }),
        },
      };
      return prisma;
    }

    const fromKitchen = { returnOrder: false, from: 'kitchen', stationName: 'Barra' };

    // QUI-1505 — si la pantalla lo ofrece, va por el mismo camino del mesero.
    it.each([
      ['mesa', { table: true }],
      ['atención de estación', { station: true }],
    ])('con la %s abierta, lo ya listo se entrega por el camino del mesero', async (_l, open) => {
      const orderSync = { deliverOrderItem: jest.fn().mockResolvedValue({}) };
      const { service } = build({ prisma: prismaWith(row('ready'), open), orderSync });
      await service.deliverTicketItem(70);
      expect(orderSync.deliverOrderItem.mock.calls).toEqual([[7, 11, fromKitchen]]);
    });

    it('una entrega de algo pendiente de una mesa solo lo deja listo para el mesero', async () => {
      const orderSync = { deliverOrderItem: jest.fn() };
      const { service } = build({ prisma: prismaWith(row('pending'), { table: true }), orderSync });
      const ready = jest.spyOn(service, 'markTicketItemReady');
      const toggle = jest
        .spyOn(service as any, 'setTicketItemReady')
        .mockResolvedValue({ id: 40, status: 'ready' });
      await service.deliverTicketItem(70);
      expect(toggle).toHaveBeenCalledWith(70, true);
      expect(ready).not.toHaveBeenCalled();
      expect(orderSync.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('lo que es para llevar lo cierra la estación aunque la cuenta sea de mesa', async () => {
      const orderSync = { deliverOrderItem: jest.fn().mockResolvedValue({}) };
      const prisma = prismaWith(row('ready', true, true), { table: true });
      const { service } = build({ prisma, orderSync });
      await service.deliverTicketItem(70);
      expect(orderSync.deliverOrderItem).toHaveBeenCalledWith(7, 11, fromKitchen);
    });

    it('un toque entrega por la entrega de ítem de la orden (quién, cuándo e inventario una sola vez)', async () => {
      const prisma = prismaWith(row('ready'));
      const orderSync = { deliverOrderItem: jest.fn().mockResolvedValue({}) };
      const { service, kdsSessions } = build({ prisma, orderSync });

      const ticket = await service.deliverTicketItem(70);

      expect(prisma.kitchen_ticket_items.findFirst.mock.calls[0][0].where).toEqual({
        id: 70,
        kitchen_ticket: { store_id: 1 },
      });
      expect(kdsSessions.assertCanMutateStationTicket).toHaveBeenCalledWith(2);
      expect(orderSync.deliverOrderItem).toHaveBeenCalledWith(7, 11, fromKitchen);
      expect((ticket as any).id).toBe(40);
    });

    it('ya entregado → idempotente, sin segunda entrega', async () => {
      const orderSync = { deliverOrderItem: jest.fn() };
      const { service } = build({ prisma: prismaWith(row('delivered')), orderSync });
      await service.deliverTicketItem(70);
      expect(orderSync.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('un plato de cocina no se entrega por línea', async () => {
      const orderSync = { deliverOrderItem: jest.fn() };
      const { service } = build({ prisma: prismaWith(row('ready', false)), orderSync });
      await expect(service.deliverTicketItem(70)).rejects.toBeDefined();
      expect(orderSync.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('cancelado o de otra tienda → error', async () => {
      const orderSync = { deliverOrderItem: jest.fn() };
      const cancelled = build({ prisma: prismaWith(row('cancelled')), orderSync });
      await expect(cancelled.service.deliverTicketItem(70)).rejects.toBeDefined();
      const foreign = build({ prisma: prismaWith(null), orderSync });
      await expect(foreign.service.deliverTicketItem(70)).rejects.toBeDefined();
      expect(orderSync.deliverOrderItem).not.toHaveBeenCalled();
    });
  });

  it('QUI-1458: el envío al cobrar avisa todas las estaciones, no solo la primera', async () => {
    const { service } = build({
      prisma: { kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) } },
    });
    const emit = jest.spyOn((service as any).eventEmitter, 'emit');
    await service.emitKitchenFiredAfterCommit(
      1,
      2,
      { ticketId: 40, ticketIds: [40, 41], firedItemSnapshots: [], cogsTotal: 0, consumedLineCount: 0 },
      7,
    );
    expect(emit).toHaveBeenCalledWith(
      'kitchen.fired',
      expect.objectContaining({ kitchen_ticket_ids: [40, 41], order_id: 7 }),
    );
  });
});
