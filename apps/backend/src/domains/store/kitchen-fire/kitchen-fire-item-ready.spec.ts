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
        update: jest.fn(async ({ data }: any) => Object.assign(state, data)),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn(async ({ where }: any) => {
          const item = state.items.find((it) => it.id === where.id);
          return item && where.kitchen_ticket.store_id === state.store_id
            ? { ...item, kitchen_ticket_id: 40, kitchen_ticket: { kds_id: 2, status: state.status } }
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
    return {
      service,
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
    expect(t.emitter.emit).not.toHaveBeenCalled();
    expect(t.sessions.assertCanMutateStationTicket).toHaveBeenCalledWith(2);
  });

  it('el último plato vivo deja listo el ticket por el camino de «Listo»; cancelados, entregados y «Por entregar» no cuentan', async () => {
    const t = build('in_preparation', [
      { id: 1, status: 'ready' },
      { id: 2, status: 'in_preparation' },
      { id: 3, status: 'cancelled' },
      { id: 4, status: 'delivered' },
      { id: 5, status: 'ready', is_delivery_only: true },
    ]);
    const markReady = jest.spyOn(t.service, 'markReady');
    const ticket: any = await t.service.markTicketItemReady(2);

    expect(markReady).toHaveBeenCalledWith(40);
    expect(ticket.status).toBe('ready');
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

  it('rechaza otra tienda, líneas «Por entregar», platos cerrados y tickets cerrados', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.errorCode);
    const ready: Item = { id: 1, status: 'in_preparation' };

    expect(await code(build('in_preparation', [ready], 2).service.markTicketItemReady(1))).toBe(
      'KITCHEN_TICKET_NOT_FOUND',
    );
    const delivery = build('ready', [{ id: 1, status: 'ready', is_delivery_only: true }]);
    expect(await code(delivery.service.unmarkTicketItemReady(1))).toBe(
      'KITCHEN_TICKET_INVALID_STATE',
    );
    expect(delivery.statuses()).toEqual(['ready']);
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
});
