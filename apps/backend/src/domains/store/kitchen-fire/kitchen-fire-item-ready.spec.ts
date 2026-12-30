import { KitchenFireService } from './kitchen-fire.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/** QUI-1327 — marcar plato por plato como listo dentro de un ticket. */
describe('KitchenFireService — plato por plato (QUI-1327)', () => {
  type Item = { id: number; status: string; is_delivery_only?: boolean };

  /** Ticket en memoria: prueba el resultado, no los argumentos de Prisma. */
  function build(status: string, items: Item[], storeId = 1) {
    const state = {
      id: 40,
      store_id: storeId,
      order_id: 7,
      kds_id: 2,
      status,
      items: items.map((it) => ({
        is_delivery_only: false,
        product_id: 100,
        order_item_id: it.id + 100,
        ...it,
      })),
    };
    const matches = (value: string, cond: any): boolean =>
      cond == null ||
      (typeof cond === 'string'
        ? value === cond
        : (cond.in?.includes(value) ?? true) &&
          !(cond.notIn?.includes(value) ?? false) &&
          cond.not !== value);
    const prisma: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((cb: any) => cb(prisma)),
      recipes: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 1, product_id: 100, product_variant_id: null, is_active: true }]),
      },
      kitchen_tickets: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.store_id === state.store_id ? structuredClone(state) : null,
        ),
        findMany: jest.fn().mockResolvedValue([{ id: 40 }]),
        update: jest.fn(async ({ data }: any) => Object.assign(state, data)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.store_id !== state.store_id || !matches(state.status, where.status)) {
            return { count: 0 };
          }
          Object.assign(state, data);
          return { count: 1 };
        }),
      },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      kds: { findFirst: jest.fn().mockResolvedValue({ name: 'Barra' }) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      kitchen_ticket_items: {
        findMany: jest.fn(async ({ where }: any) =>
          state.items
            .filter(
              (it) =>
                (where.id == null || where.id.in.includes(it.id)) &&
                matches(it.status, where.status) &&
                (where.is_delivery_only == null || it.is_delivery_only === where.is_delivery_only),
            )
            .map((it) => ({
              id: it.id,
              order_item_id: it.order_item_id,
              order_item: { product_name: 'Cerveza' },
              kitchen_ticket: { order_id: 7, store_id: storeId, kds_id: 2, kds: { name: 'Barra' } },
            })),
        ),
        findFirst: jest.fn(async ({ where }: any) => {
          const item = state.items.find((it) => it.id === where.id);
          return item && where.kitchen_ticket.store_id === state.store_id
            ? {
                ...item,
                order_item: { is_takeaway: false },
                kitchen_ticket_id: 40,
                kitchen_ticket: { id: 40, order_id: 7, kds_id: 2, status: state.status },
              }
            : null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const rows = state.items.filter(
            (it) =>
              (where.id == null || it.id === where.id) &&
              matches(it.status, where.status) &&
              (where.is_delivery_only == null || it.is_delivery_only === where.is_delivery_only),
          );
          rows.forEach((it) => (it.status = data.status));
          return { count: rows.length };
        }),
        updateManyAndReturn: jest.fn(async ({ where, data }: any) => {
          const rows = state.items.filter(
            (it) =>
              (where.id == null || where.id.in.includes(it.id)) &&
              matches(it.status, where.status) &&
              it.is_delivery_only === where.is_delivery_only,
          );
          rows.forEach((it) => (it.status = data.status));
          return rows.map((it) => ({ id: it.id }));
        }),
      },
    };
    const sessions = {
      assertCanMutateStationTicket: jest.fn().mockResolvedValue(undefined),
      attributeOpenSessionToTicketConsumption: jest.fn().mockResolvedValue(undefined),
    };
    const sse = { push: jest.fn() };
    const emitter = { emit: jest.fn() };
    const service = new KitchenFireService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      emitter as any,
      sse as any,
      sessions as any,
    );
    const record = jest.fn().mockResolvedValue(null);
    const history = {
      record,
      recordMany: jest.fn(async (tx: any, events: any[]) => {
        for (const event of events) await record(tx, event);
      }),
    };
    (service as any).orderHistoryService = history;
    // Entrega real de la orden, reducida a lo que mueve en cocina.
    const deliverOrderItem = jest.fn(async (_orderId: number, orderItemId: number) => {
      const item = state.items.find((it) => it.order_item_id === orderItemId)!;
      if (item.status !== 'ready') throw new Error('ORDER_ITEM_NOT_DELIVERABLE');
      item.status = 'delivered';
      if (state.items.every((it) => ['delivered', 'cancelled'].includes(it.status))) {
        state.status = 'delivered';
      }
    });
    jest.spyOn(service as any, 'resolveOrderSync').mockReturnValue({ deliverOrderItem });
    return {
      service,
      history,
      deliverOrderItem,
      prisma,
      state,
      sessions,
      emitter,
      events: () => sse.push.mock.calls.map(([, event]) => event.type),
      statuses: () => state.items.map((it) => it.status),
    };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, user_id: 9 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('marca solo ese plato: el ticket sigue en preparación y se avisa en vivo', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'in_preparation' },
      { id: 2, status: 'in_preparation' },
    ]);
    const ticket: any = await t.service.markTicketItemReady(1);

    expect(t.statuses()).toEqual(['ready', 'in_preparation']);
    expect(ticket.status).toBe('in_preparation');
    expect(t.events()).toEqual(['ticket.updated']);
    // QUI-1458: sin aviso de ticket listo; solo «puede entregarse solo», y solo ese plato.
    expect(t.emitter.emit.mock.calls).toEqual([
      ['order.auto_delivery_requested', { store_id: 1, order_id: 7, order_item_ids: [101], trigger: 'ready' }],
    ]);
    expect(t.sessions.assertCanMutateStationTicket).toHaveBeenCalledWith(2);
  });

  it('el último plato vivo deja listo el ticket por el camino de «Listo»; cancelados, entregados y lo ya listo no cuentan', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'ready' },
      { id: 2, status: 'in_preparation' },
      { id: 3, status: 'cancelled' },
      { id: 4, status: 'delivered' },
      { id: 5, status: 'ready', is_delivery_only: true },
    ]);
    const ticket: any = await t.service.markTicketItemReady(2);

    expect(ticket.status).toBe('ready');
    expect(ticket.ready_at).toBeTruthy();
    expect(t.statuses()).toEqual(['ready', 'ready', 'cancelled', 'delivered', 'ready']);
    expect(t.events()).toEqual(['ticket.ready']);
    expect(t.emitter.emit).toHaveBeenCalledWith(
      'kitchen.ticket_ready',
      expect.objectContaining({ ticket_id: 40 }),
    );
  });

  it('en un ticket pendiente primero lo inicia', async () => {
    const t = build('pending', [
      { id: 1, status: 'pending' },
      { id: 2, status: 'pending' },
    ]);
    await t.service.markTicketItemReady(1);
    expect(t.state.status).toBe('in_preparation');
    expect(t.statuses()).toEqual(['ready', 'in_preparation']);
    expect(t.events()).toEqual(['ticket.started', 'ticket.updated']);
  });

  it('desmarcar devuelve solo ese plato; si el ticket ya estaba listo vuelve a preparación', async () => {
    const t = build('ready', [
      { id: 1, status: 'ready' },
      { id: 2, status: 'ready' },
    ]);
    await t.service.unmarkTicketItemReady(1);
    expect(t.state.status).toBe('in_preparation');
    expect(t.statuses()).toEqual(['in_preparation', 'ready']);
    expect(t.events()).toEqual(['ticket.reverted']);
  });

  it('repetir la misma marca no cambia nada ni vuelve a avisar', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'ready' },
      { id: 2, status: 'in_preparation' },
    ]);
    await t.service.markTicketItemReady(1);
    expect(t.statuses()).toEqual(['ready', 'in_preparation']);
    expect(t.events()).toEqual([]);
  });

  it('rechaza otra tienda, platos cerrados y tickets cerrados', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.errorCode);
    const ready: Item = { id: 1, status: 'in_preparation' };

    expect(await code(build('in_preparation', [ready], 2).service.markTicketItemReady(1))).toBe(
      'KITCHEN_TICKET_NOT_FOUND',
    );
    for (const [status, expected] of [
      ['cancelled', 'KITCHEN_TICKET_ALREADY_CANCELLED'],
      ['delivered', 'KITCHEN_TICKET_ALREADY_DELIVERED'],
      ['expired', 'KITCHEN_TICKET_EXPIRED'],
    ]) {
      const item = build('in_preparation', [{ id: 1, status }]);
      expect(await code(item.service.markTicketItemReady(1))).toBe(expected);
      expect(await code(build(status, [ready]).service.markTicketItemReady(1))).toBe(expected);
    }
  });

  it.each([
    ['cancelado al marcarlo', 'markTicketItemReady', 'in_preparation', 'cancelled'],
    ['entregado al desmarcarlo', 'unmarkTicketItemReady', 'ready', 'delivered'],
  ] as const)('no revive un plato %s desde otra pantalla', async (_label, action, before, after) => {
    const t = build('in_preparation', [
      { id: 1, status: before },
      { id: 2, status: 'in_preparation' },
    ]);
    // La otra pantalla commitea entre la lectura bajo lock y el UPDATE.
    const write = t.prisma.kitchen_ticket_items.updateMany.getMockImplementation();
    t.prisma.kitchen_ticket_items.updateMany.mockImplementationOnce((args: any) => {
      t.state.items[0].status = after;
      return write(args);
    });

    const err = await t.service[action](1).catch((e: any) => e);
    expect(err.errorCode).toBe('KITCHEN_TICKET_ITEM_CHANGED');
    expect(err.getStatus()).toBe(409);
    expect(t.statuses()).toEqual([after, 'in_preparation']);
    expect(t.events()).toEqual([]);
  });

  it('cancelar desde la orden el último plato sin terminar deja listo el ticket por el camino de «Listo»', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'ready' },
      { id: 2, status: 'cancelled' },
    ]);
    await t.service.emitTicketUpdatedEvent(40);
    expect(t.state.status).toBe('ready');
    expect(t.events()).toEqual(['ticket.ready']);
    expect(t.emitter.emit).toHaveBeenCalledWith(
      'kitchen.ticket_ready',
      expect.objectContaining({ ticket_id: 40 }),
    );
  });

  it('con otro plato en preparación, o sin ninguno listo, solo avisa el cambio', async () => {
    for (const other of ['in_preparation', 'delivered']) {
      const t = build('in_preparation', [
        { id: 1, status: other === 'delivered' ? 'cancelled' : 'ready' },
        { id: 2, status: other },
      ]);
      await t.service.emitTicketUpdatedEvent(40);
      expect(t.state.status).toBe('in_preparation');
      expect(t.events()).toEqual(['ticket.updated']);
    }
  });

  it('QUI-1518: una hoja que solo va en papel (sin productos) no llega al tablero', async () => {
    const t = build('delivered', []);
    await t.service.emitTicketUpdatedEvent(40);
    expect(t.events()).toEqual([]);
  });

  // QUI-1396 — dos pantallas tocan el mismo ticket: la segunda no repite nada.
  describe('dos toques a la vez', () => {
    /** La otra pantalla commitea entre la lectura y el cambio de esta. */
    const race = (t: ReturnType<typeof build>, status: string) => {
      const write = t.prisma.kitchen_tickets.updateMany.getMockImplementation();
      t.prisma.kitchen_tickets.updateMany.mockImplementationOnce((args: any) => {
        t.state.status = status;
        t.state.items.forEach((it) => (it.status = status));
        return write(args);
      });
    };

    it.each([
      ['startPreparation', 'pending', 'in_preparation'],
      ['markReady', 'in_preparation', 'ready'],
    ] as const)('%s: responde el estado vigente sin otro evento ni aviso', async (action, before, after) => {
      const t = build(before, [{ id: 1, status: before }]);
      race(t, after);
      const ticket: any = await t.service[action](40);
      expect(ticket.status).toBe(after);
      expect(t.events()).toEqual([]);
      expect(t.emitter.emit).not.toHaveBeenCalled();
      expect(t.history.record).not.toHaveBeenCalled();
      expect(t.prisma.kitchen_ticket_items.updateMany).not.toHaveBeenCalled();
    });

    it.each(['startPreparation', 'markReady'] as const)(
      '%s: no revive un ticket que se canceló en medio',
      async (action) => {
        const t = build('pending', [{ id: 1, status: 'pending' }]);
        race(t, 'cancelled');
        await expect(t.service[action](40)).rejects.toMatchObject({
          errorCode: 'KITCHEN_TICKET_ALREADY_CANCELLED',
        });
        expect(t.state.status).toBe('cancelled');
        expect(t.events()).toEqual([]);
      },
    );
  });

  it('QUI-1396: un fallo al imputar el turno no frena el cambio ni su aviso', async () => {
    const t = build('pending', [{ id: 1, status: 'pending' }]);
    t.sessions.attributeOpenSessionToTicketConsumption.mockRejectedValue(new Error('db'));
    const ticket: any = await t.service.startPreparation(40);
    expect(ticket.status).toBe('in_preparation');
    expect(t.events()).toEqual(['ticket.started']);
  });

  it('devolver a preparación un ticket listo no revive el plato ya entregado', async () => {
    const t = build('ready', [
      { id: 1, status: 'delivered' },
      { id: 2, status: 'ready' },
    ]);
    await t.service.revertTicket(40);
    expect(t.statuses()).toEqual(['delivered', 'in_preparation']);
  });

  it('volver a pendiente un ticket en preparación no revive el plato que el mesero ya entregó', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'delivered' },
      { id: 2, status: 'in_preparation' },
    ]);
    await t.service.revertTicket(40);
    expect(t.statuses()).toEqual(['delivered', 'pending']);
  });

  // QUI-1458 — deshacer el «Listo» de un plato que se entregó solo.
  describe('«Entregas automáticas»', () => {
    function delivered(automatic: boolean) {
      const t = build('in_preparation', [
        { id: 1, status: 'delivered' },
        { id: 2, status: 'in_preparation' },
      ]);
      t.prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 7, state: 'processing' }]);
      t.prisma.order_events = {
        findFirst: jest.fn().mockResolvedValue({ payload: automatic ? { automatic: true } : null }),
      };
      t.prisma.order_items = {
        findFirst: jest.fn().mockResolvedValue({ order_id: 7 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      t.prisma.audit_logs = { create: jest.fn().mockResolvedValue({}) };
      return t;
    }

    it('vuelve a preparación y la línea deja de estar entregada', async () => {
      const t = delivered(true);
      await t.service.unmarkTicketItemReady(1);
      expect(t.statuses()).toEqual(['in_preparation', 'in_preparation']);
      expect(t.events()).toEqual(['ticket.reverted']);
      expect(t.prisma.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 101, order_id: 7 },
          data: expect.objectContaining({ delivered_at: null, delivered_by_user_id: null }),
        }),
      );
      expect(t.history.record).toHaveBeenCalledWith(
        t.prisma,
        expect.objectContaining({ type: 'item_delivery_reverted', orderItemId: 101 }),
      );
      // Cancelarlo después pide el mismo permiso que si siguiera entregado (QUI-1440).
      expect(t.prisma.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'kitchen_ticket.delivery_reopened',
          resource_id: 7,
          metadata: { ticket_id: 40, order_item_ids: [101] },
        }),
      });
    });

    it('si el plato ya pasó a la cuenta de una habitación, se deshace en esa cuenta', async () => {
      const t = delivered(true);
      t.prisma.order_items.findFirst.mockResolvedValue({ order_id: 500 });
      await t.service.unmarkTicketItemReady(1);
      expect(t.prisma.order_events.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ order_id: { in: [500, 7] } }) }),
      );
      expect(t.prisma.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 101, order_id: 500 } }),
      );
      expect(t.prisma.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ resource_id: 500 }),
      });
    });

    it('un ticket vencido no se reabre', async () => {
      const t = delivered(true);
      t.state.status = 'expired';
      await expect(t.service.unmarkTicketItemReady(1)).rejects.toMatchObject({
        errorCode: 'KITCHEN_TICKET_EXPIRED',
      });
      expect(t.prisma.order_items.updateMany).not.toHaveBeenCalled();
    });

    it('lo que entregó una persona no se reabre desde cocina', async () => {
      const t = delivered(false);
      await expect(t.service.unmarkTicketItemReady(1)).rejects.toMatchObject({
        errorCode: 'KITCHEN_TICKET_ALREADY_DELIVERED',
      });
      expect(t.statuses()).toEqual(['delivered', 'in_preparation']);
      expect(t.prisma.order_items.updateMany).not.toHaveBeenCalled();
    });
  });

  // QUI-1366 — lo que se entrega por KDS espera a que su estación lo despache.
  describe('«Por entregar»: Pendiente → Listo → Entregado', () => {
    const beer = (id: number, status = 'pending'): Item => ({ id, status, is_delivery_only: true });

    it('«Listo» en el ticket: queda listo, avisa al mesero y guarda quién lo despachó', async () => {
      const t = build('pending', [beer(1), beer(2)]);
      await t.service.markReady(40);
      expect(t.state.status).toBe('ready');
      expect(t.statuses()).toEqual(['ready', 'ready']);
      expect(t.events()).toEqual(['ticket.ready']);
      expect(t.emitter.emit).toHaveBeenCalledWith(
        'kitchen.ticket_ready',
        expect.objectContaining({ ticket_id: 40 }),
      );
      expect(t.history.record).toHaveBeenCalledTimes(2);
      expect(t.history.record).toHaveBeenCalledWith(
        t.prisma,
        expect.objectContaining({
          type: 'item_ready',
          orderId: 7,
          storeId: 1,
          orderItemId: 101,
          payload: expect.objectContaining({ station_name: 'Barra', product_name: 'Cerveza' }),
        }),
      );
      // QUI-1396: el filtro automático de tienda no cubre esta escritura.
      expect(t.prisma.kitchen_ticket_items.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ kitchen_ticket: { store_id: 1 } }),
        }),
      );
      expect(t.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('una por una: el ticket queda listo con la última, sin pasar por preparación', async () => {
      const t = build('pending', [beer(1), beer(2)]);
      await t.service.markTicketItemReady(1);
      expect(t.state.status).toBe('pending');
      expect(t.statuses()).toEqual(['ready', 'pending']);
      await t.service.markTicketItemReady(2);
      expect(t.state.status).toBe('ready');
      expect(t.events()).toEqual(['ticket.updated', 'ticket.ready']);
      expect(t.history.record).toHaveBeenCalledTimes(2);
    });

    it('junto a un plato: marcar la bebida no inicia el plato, e iniciarlo no la toca', async () => {
      const t = build('pending', [{ id: 1, status: 'pending' }, beer(2)]);
      await t.service.startPreparation(40);
      expect(t.statuses()).toEqual(['in_preparation', 'pending']);

      const other = build('pending', [{ id: 1, status: 'pending' }, beer(2)]);
      await other.service.markTicketItemReady(2);
      expect(other.state.status).toBe('pending');
      expect(other.statuses()).toEqual(['pending', 'ready']);
    });

    it('el último plato no da por lista la bebida que la estación no ha marcado', async () => {
      const t = build('in_preparation', [{ id: 1, status: 'in_preparation' }, beer(2)]);
      await t.service.markTicketItemReady(1);
      expect(t.state.status).toBe('in_preparation');
      expect(t.statuses()).toEqual(['ready', 'pending']);
      await t.service.emitTicketUpdatedEvent(40);
      expect(t.statuses()).toEqual(['ready', 'pending']);
    });

    it('si se cancela el plato que faltaba, el ticket queda listo con la bebida ya marcada', async () => {
      const t = build('pending', [{ id: 1, status: 'cancelled' }, beer(2, 'ready')]);
      await t.service.emitTicketUpdatedEvent(40);
      expect(t.state.status).toBe('ready');
    });

    it('deshacer «Listo» la devuelve a Pendientes (renglón o ticket)', async () => {
      const byLine = build('ready', [beer(1, 'ready'), beer(2, 'ready')]);
      await byLine.service.unmarkTicketItemReady(1);
      expect(byLine.state.status).toBe('pending');
      expect(byLine.statuses()).toEqual(['pending', 'ready']);

      const byTicket = build('ready', [beer(1, 'ready')]);
      await byTicket.service.revertTicket(40);
      expect(byTicket.state.status).toBe('pending');
      expect(byTicket.statuses()).toEqual(['pending']);
    });

    it('sin mesa, la estación la cierra ella misma y quedan los dos pasos', async () => {
      const t = build('pending', [beer(1)]);
      await t.service.deliverTicketItem(1);
      expect(t.state.status).toBe('delivered');
      expect(t.deliverOrderItem).toHaveBeenCalledTimes(1);
      expect(t.history.record).toHaveBeenCalledWith(
        t.prisma,
        expect.objectContaining({ type: 'item_ready' }),
      );

      const whole = build('pending', [beer(1), beer(2)]);
      await whole.service.markDelivered(40);
      expect(whole.statuses()).toEqual(['delivered', 'delivered']);
      expect(whole.deliverOrderItem).toHaveBeenCalledTimes(2);
    });

    it('QUI-1505: con mesa abierta, cada línea va una vez por el camino del mesero', async () => {
      const t = build('ready', [{ id: 1, status: 'ready' }, beer(2, 'ready'), { id: 3, status: 'cancelled' }]);
      t.prisma.table_sessions.findFirst.mockResolvedValue({ id: 5 });
      // La línea 102 se cargó a la cuenta de una habitación: se entrega allá.
      t.prisma.order_items.findMany.mockResolvedValue([{ id: 101, order_id: 7 }, { id: 102, order_id: 9 }]);

      await t.service.markDelivered(40);

      const opts = { returnOrder: false, from: 'kitchen', stationName: 'Barra' };
      expect(t.deliverOrderItem.mock.calls).toEqual([[7, 101, opts], [9, 102, opts]]);
      expect(t.statuses()).toEqual(['delivered', 'delivered', 'cancelled']);
      expect(t.state.status).toBe('delivered');

      // Repetir el toque no entrega otra vez.
      await t.service.markDelivered(40).catch(() => undefined);
      expect(t.deliverOrderItem).toHaveBeenCalledTimes(2);
    });

    it('QUI-1505: si la entrega de la mesa falla, el ticket no queda entregado', async () => {
      const t = build('ready', [{ id: 1, status: 'ready' }]);
      t.prisma.table_sessions.findFirst.mockResolvedValue({ id: 5 });
      t.deliverOrderItem.mockRejectedValueOnce(new Error('sin existencias'));
      await expect(t.service.markDelivered(40)).rejects.toThrow('sin existencias');
      expect(t.state.status).toBe('ready');
      expect(t.statuses()).toEqual(['ready']);
    });

    it('al cerrar la mesa se reenvía solo lo que sigue por entregar, sin cambiar su estado', async () => {
      const t = build('ready', [beer(1, 'ready')]);
      await t.service.emitOpenDeliveryTicketsOfOrder(7);
      const { where } = t.prisma.kitchen_tickets.findMany.mock.calls[0][0];
      expect(where.order_id).toBe(7);
      expect(where.status.in).not.toContain('delivered');
      expect(where.items.some.is_delivery_only).toBe(true);
      expect(t.events()).toEqual(['ticket.updated']);
      expect(t.statuses()).toEqual(['ready']);

      // Un fallo al avisar no tumba el cierre, que ya quedó guardado.
      t.prisma.kitchen_tickets.findMany.mockRejectedValue(new Error('db'));
      await expect(t.service.emitOpenDeliveryTicketsOfOrder(7)).resolves.toBeUndefined();
    });

    it('QUI-1512: la nota de la orden se reenvía a los tickets que siguen en pantalla', async () => {
      const t = build('ready', [beer(1, 'ready')]);
      expect(await t.service.activeTicketIdsOfOrder(7)).toEqual([40]);
      expect(t.prisma.kitchen_tickets.findMany.mock.calls[0][0].where).toEqual({
        order_id: 7,
        status: { in: ['pending', 'in_preparation', 'ready'] },
      });
      // Un fallo al leerlos no tumba la nota, que ya quedó guardada.
      t.prisma.kitchen_tickets.findMany.mockRejectedValue(new Error('db'));
      expect(await t.service.activeTicketIdsOfOrder(7)).toEqual([]);
    });

    it('si la entrega falla, el tablero se entera de que quedó lista', async () => {
      const t = build('pending', [beer(1)]);
      t.deliverOrderItem.mockRejectedValueOnce(new Error('sin existencias'));
      await expect(t.service.deliverTicketItem(1)).rejects.toThrow('sin existencias');
      expect(t.state.status).toBe('ready');
      expect(t.statuses()).toEqual(['ready']);
      expect(t.events()).toEqual(['ticket.ready']);
    });

    it('cancelarla desde el KDS sigue bloqueado: su inventario lo devuelve la orden', async () => {
      const t = build('pending', [beer(1)]);
      t.state.order_id = null as any;
      await expect(t.service.cancelTicket(40, 'reuse')).rejects.toMatchObject({
        errorCode: 'KITCHEN_TICKET_INVALID_STATE',
      });
      expect(t.statuses()).toEqual(['pending']);
    });

    it('una comanda abierta antes del cambio (nació lista) se sigue entregando', async () => {
      const t = build('ready', [beer(1, 'ready')]);
      await t.service.deliverTicketItem(1);
      expect(t.state.status).toBe('delivered');
    });
  });
});
