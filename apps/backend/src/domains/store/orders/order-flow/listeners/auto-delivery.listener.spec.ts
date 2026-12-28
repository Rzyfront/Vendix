import { VendixHttpException } from '@common/errors';
import { ErrorCodes } from '@common/errors/error-codes';
import { RequestContextService } from '@common/context/request-context.service';
import { ORDER_ITEMS_CHANGED_EVENT } from '../../services/order-sse.service';
import { AutoDeliveryListener } from './auto-delivery.listener';

jest.mock('../order-flow.service', () => ({ OrderFlowService: class OrderFlowService {} }));

/** QUI-1458 — quién entrega solo, cuándo, y qué pasa si no se puede. */
describe('AutoDeliveryListener', () => {
  const STORE = 5;
  const ORDER = 80;

  interface Line {
    id: number;
    product_name: string;
    type: 'physical' | 'prepared';
    kitchen?: string;
    ticket?: number;
    delivered_at?: Date | null;
  }

  /** La cuenta en memoria; `deliverOrderItem` marca la línea como la real. */
  function build(
    lines: Line[],
    {
      restaurant = {},
      order = {},
      waiting = [],
      onDelivery = false,
    }: { restaurant?: object; order?: object; waiting?: number[]; onDelivery?: boolean } = {},
  ) {
    const prisma = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { restaurant: { auto_delivery: true, kitchen_mode: 'virtual', ...restaurant } },
        }),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER,
          state: 'processing',
          channel: 'pos',
          delivery_type: 'direct_delivery',
          service_session_id: null,
          fulfillment_schedule: null,
          table_sessions: [{ id: 1 }],
          ...order,
        }),
      },
      order_items: {
        findMany: jest.fn(async ({ where }: { where: { id?: { in: number[] } } }) =>
          lines
            .filter((line) => !where.id || where.id.in.includes(line.id))
            .map((line) => ({
              id: line.id,
              product_name: line.product_name,
              item_type: line.type,
              cancelled_at: null,
              delivered_at: line.delivered_at ?? null,
              products: { product_type: line.type, kds_delivery: null },
              kitchen_ticket_items: line.kitchen ? [{ status: line.kitchen }] : [],
            })),
        ),
        findFirst: jest.fn(async ({ where }: { where: { id: number } }) => {
          const line = lines.find((l) => l.id === where.id);
          return line ? { cancelled_at: null, delivered_at: line.delivered_at ?? null } : null;
        }),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(onDelivery ? { id: 1 } : null) },
      kds: { findFirst: jest.fn().mockResolvedValue(null) },
      kitchen_ticket_items: {
        findMany: jest.fn(
          async ({ where }: { where: { kitchen_ticket_id: { in: number[] } } }) =>
            lines
              .filter((l) => l.ticket != null && where.kitchen_ticket_id.in.includes(l.ticket))
              .map((l) => ({ order_item_id: l.id })),
        ),
      },
      order_events: {
        findMany: jest.fn().mockResolvedValue(waiting.map((order_item_id) => ({ order_item_id }))),
      },
    };
    const deliverOrderItem = jest.fn(async (_order: number, id: number): Promise<unknown> => {
      const line = lines.find((l) => l.id === id)!;
      line.delivered_at = new Date();
      if (line.kitchen) line.kitchen = 'delivered';
      return null;
    });
    const syncOrderDeliveryAfterItemChange = jest.fn().mockResolvedValue(undefined);
    const history = {
      record: jest.fn().mockResolvedValue(null),
      recordMany: jest.fn().mockResolvedValue(undefined),
    };
    const sse = { pushOrderEvent: jest.fn() };
    const emitter = { emit: jest.fn() };
    const runner = { runInStoreContext: jest.fn((_id: number, fn: () => Promise<void>) => fn()) };
    const listener = new AutoDeliveryListener(
      prisma as never,
      { deliverOrderItem, syncOrderDeliveryAfterItemChange } as never,
      history as never,
      sse as never,
      runner as never,
      emitter as never,
    );
    return {
      listener,
      prisma,
      deliverOrderItem,
      syncOrderDeliveryAfterItemChange,
      history,
      sse,
      runner,
      delivered: () => deliverOrderItem.mock.calls.map(([, id]) => id),
      changes: () => emitter.emit.mock.calls.filter(([name]) => name === ORDER_ITEMS_CHANGED_EVENT),
    };
  }

  const water = (id: number, over: Partial<Line> = {}): Line => ({
    id,
    product_name: `Agua ${id}`,
    type: 'physical',
    ...over,
  });
  const dish = (id: number, kitchen: string, ticket = 40): Line => ({
    id,
    product_name: `Plato ${id}`,
    type: 'prepared',
    kitchen,
    ticket,
  });
  const added = (ids: number[], over: object = {}) => ({
    store_id: STORE,
    order_id: ORDER,
    trigger: 'added' as const,
    order_item_ids: ids,
    ...over,
  });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE, user_id: 9, is_super_admin: false, is_owner: false });
  });
  afterEach(() => jest.restoreAllMocks());

  it('apagado: no lee la cuenta ni entrega nada', async () => {
    const t = build([water(1)], { restaurant: { auto_delivery: false } });
    await t.listener.handleRequest(added([1]));
    expect(t.prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(t.deliverOrderItem).not.toHaveBeenCalled();
  });

  it('20 productos: solo los recién agregados, por la entrega de siempre y con un solo aviso', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => water(i + 1));
    const t = build([...lines, water(99)]);
    await t.listener.handleRequest(added(lines.map((l) => l.id)));

    expect(t.delivered()).toEqual(lines.map((l) => l.id));
    expect(t.deliverOrderItem).toHaveBeenCalledWith(ORDER, 1, {
      returnOrder: false,
      automatic: true,
    });
    expect(t.changes()).toHaveLength(1);
  });

  it('sin existencias: queda pendiente, dice por qué y las demás sí se entregan', async () => {
    const t = build([water(1), water(2)]);
    t.deliverOrderItem.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.INV_STOCK_002));
    await t.listener.handleRequest(added([1, 2]));

    expect(t.delivered()).toEqual([1, 2]);
    const reason = 'No hay existencias suficientes.';
    expect(t.history.record).toHaveBeenCalledWith(
      t.prisma,
      expect.objectContaining({
        type: 'item_auto_delivery_failed',
        orderItemId: 1,
        payload: { product_name: 'Agua 1', reason },
      }),
    );
    expect(t.sse.pushOrderEvent).toHaveBeenCalledWith(STORE, ORDER, 'order.list_updated', {
      reason: 'items',
      auto_delivery_failed: [{ order_item_id: 1, product_name: 'Agua 1', reason }],
    });
  });

  it('doble «Listo»: el segundo no entrega otra vez', async () => {
    const t = build([dish(1, 'ready'), dish(2, 'in_preparation')]);
    const ready = { store_id: STORE, order_id: ORDER, ticket_id: 40 };
    await t.listener.handleTicketReady(ready);
    await t.listener.handleTicketReady(ready);
    expect(t.delivered()).toEqual([1]);
  });

  it('si otra persona la entregó o canceló mientras tanto, no se reporta como falla', async () => {
    const line = water(1);
    const t = build([line]);
    t.deliverOrderItem.mockImplementationOnce(async () => {
      line.delivered_at = new Date();
      throw new Error('race');
    });
    await t.listener.handleRequest(added([1]));
    expect(t.history.record).not.toHaveBeenCalled();
    expect(t.sse.pushOrderEvent).not.toHaveBeenCalled();
  });

  it('una falla de la base nunca llega a quien agregó o dio «Listo»', async () => {
    const t = build([water(1)]);
    t.prisma.orders.findFirst.mockRejectedValue(new Error('db'));
    await expect(t.listener.handleRequest(added([1]))).resolves.toBeUndefined();
  });

  it('cocina en papel: el plato se entrega al enviarlo', async () => {
    const t = build([dish(1, 'pending'), dish(2, 'pending', 41)], {
      restaurant: { kitchen_mode: 'physical' },
    });
    await t.listener.handleFired({ store_id: STORE, order_id: ORDER, kitchen_ticket_id: 40 });
    expect(t.delivered()).toEqual([1]);
  });

  it('cocina en papel con varias estaciones: se entregan los platos de todas', async () => {
    const t = build([dish(1, 'pending'), dish(2, 'pending', 41)], {
      restaurant: { kitchen_mode: 'physical' },
    });
    await t.listener.handleFired({
      store_id: STORE,
      order_id: ORDER,
      kitchen_ticket_id: 40,
      kitchen_ticket_ids: [40, 41],
    });
    expect(t.delivered()).toEqual([1, 2]);
  });

  it('QR sin envío automático: espera, y se entrega cuando el pedido se envía', async () => {
    const t = build([water(1)]);
    await t.listener.handleRequest(added([1], { awaits_confirmation: true }));
    expect(t.deliverOrderItem).not.toHaveBeenCalled();
    expect(t.history.recordMany).toHaveBeenCalledWith(t.prisma, [
      expect.objectContaining({ type: 'item_awaiting_confirmation', orderItemId: 1 }),
    ]);

    const sent = build([water(1)], { waiting: [1] });
    await sent.listener.handleFired({ store_id: STORE, order_id: ORDER, kitchen_ticket_id: 40 });
    expect(sent.delivered()).toEqual([1]);
  });

  it('venta de caja completa: entrega todo; en una mesa, lo pendiente de antes sigue a mano', async () => {
    const sale = { store_id: STORE, order_id: ORDER, trigger: 'added' as const, whole_order: true };
    const pos = build([water(1), water(2)], { order: { table_sessions: [] } });
    await pos.listener.handleRequest(sale);
    expect(pos.delivered()).toEqual([1, 2]);

    const table = build([water(1), water(2)]);
    await table.listener.handleRequest(sale);
    expect(table.deliverOrderItem).not.toHaveBeenCalled();
  });

  it('un borrador de caja no se entrega; una mesa abierta, que también es borrador, sí', async () => {
    const draft = build([water(1)], { order: { state: 'draft', table_sessions: [] } });
    await draft.listener.handleRequest(added([1], { whole_order: true }));
    expect(draft.deliverOrderItem).not.toHaveBeenCalled();

    const table = build([water(1)], { order: { state: 'draft' } });
    await table.listener.handleRequest(added([1]));
    expect(table.delivered()).toEqual([1]);
  });

  it('QR con solo bebidas: al cobrar la mesa queda entregado lo que esperaba', async () => {
    const t = build([water(1), water(2)], { waiting: [1], order: { state: 'finished' } });
    await t.listener.handleRequest(added([], { whole_order: true }));
    expect(t.delivered()).toEqual([1]);
  });

  describe('mesa que abrió el comensal con el QR', () => {
    const qrTable = { state: 'draft', channel: 'ecommerce', delivery_type: 'dine_in' };

    it('lo que agrega el mesero se entrega al agregarlo', async () => {
      const t = build([water(1)], { order: qrTable });
      await t.listener.handleRequest(added([1]));
      expect(t.delivered()).toEqual([1]);
    });

    it('lo del comensal queda anotado y se entrega al enviar los platos o al cobrar', async () => {
      const t = build([water(1)], { order: qrTable });
      await t.listener.handleRequest(added([1], { awaits_confirmation: true }));
      expect(t.deliverOrderItem).not.toHaveBeenCalled();
      expect(t.history.recordMany).toHaveBeenCalledWith(t.prisma, [
        expect.objectContaining({
          type: 'item_awaiting_confirmation',
          orderItemId: 1,
          payload: { product_name: 'Agua 1', waits_for: 'confirmation' },
        }),
      ]);

      const sent = build([water(1), dish(2, 'pending')], { waiting: [1], order: qrTable });
      await sent.listener.handleFired({ store_id: STORE, order_id: ORDER, kitchen_ticket_id: 40 });
      expect(sent.delivered()).toEqual([1]);

      const paid = build([water(1)], { waiting: [1], order: { ...qrTable, state: 'finished' } });
      await paid.listener.handleRequest(added([], { whole_order: true }));
      expect(paid.delivered()).toEqual([1]);
    });

    // Cuentas divididas, pago del QR confirmado por el personal y pago en línea desde la mesa.
    it.each([
      ['la última cuenta dividida o el personal que confirma el pago', 'processing', {}],
      ['la pasarela, con la cuenta todavía abierta', 'draft', { only_if_paid: true }],
    ])('cobra %s: la gaseosa que esperaba queda entregada, una sola vez aunque avisen dos', async (_who, state, over) => {
      const t = build([water(1), water(2)], {
        waiting: [1],
        order: { ...qrTable, state, remaining_balance: 0 },
      });
      const charged = added([], { whole_order: true, ...over });
      await t.listener.handleRequest(charged);
      await t.listener.handleRequest(charged);
      expect(t.delivered()).toEqual([1]);
    });

    it('un abono en línea a la mesa no entrega; con la opción apagada, saldarla tampoco', async () => {
      const charged = added([], { whole_order: true, only_if_paid: true });
      const partial = build([water(1)], { waiting: [1], order: { ...qrTable, remaining_balance: 500 } });
      await partial.listener.handleRequest(charged);
      expect(partial.deliverOrderItem).not.toHaveBeenCalled();

      const off = build([water(1)], {
        waiting: [1],
        order: { ...qrTable, remaining_balance: 0 },
        restaurant: { auto_delivery: false },
      });
      await off.listener.handleRequest(charged);
      expect(off.deliverOrderItem).not.toHaveBeenCalled();
    });

    it('con «Enviar a cocina lo del QR» se entrega al pedirlo', async () => {
      const t = build([water(1)], { order: qrTable, restaurant: { qr_auto_fire: true } });
      await t.listener.handleRequest(added([1], { awaits_confirmation: true }));
      expect(t.delivered()).toEqual([1]);
    });
  });

  describe('venta que se paga después', () => {
    const sale = { store_id: STORE, order_id: ORDER, trigger: 'added' as const, whole_order: true };
    const unpaid = { state: 'pending_payment', table_sessions: [] };

    it('a crédito: la gaseosa se entrega al vender y el plato con su «Listo»', async () => {
      const lines = [water(1), dish(2, 'pending')];
      const t = build(lines, { order: { ...unpaid, payment_form: '2' } });
      await t.listener.handleRequest(sale);
      expect(t.delivered()).toEqual([1]);

      lines[1].kitchen = 'ready';
      await t.listener.handleTicketReady({ store_id: STORE, order_id: ORDER, ticket_id: 40 });
      expect(t.delivered()).toEqual([1, 2]);
    });

    it('contra entrega a domicilio: el plato sale con su «Listo», lo demás con el despacho', async () => {
      const t = build([water(1), dish(2, 'ready')], {
        onDelivery: true,
        order: { ...unpaid, delivery_type: 'home_delivery' },
      });
      await t.listener.handleRequest(added([1]));
      await t.listener.handleTicketReady({ store_id: STORE, order_id: ORDER, ticket_id: 40 });
      expect(t.delivered()).toEqual([2]);
    });

    it('pago en línea sin confirmar: espera, y al confirmarse se entrega', async () => {
      const t = build([water(1)], { order: unpaid });
      await t.listener.handleRequest(sale);
      expect(t.deliverOrderItem).not.toHaveBeenCalled();

      const paid = build([water(1)], { order: { table_sessions: [] } });
      await paid.listener.handleStatusChanged({
        store_id: STORE,
        order_id: ORDER,
        old_state: 'pending_payment',
        new_state: 'processing',
      });
      expect(paid.delivered()).toEqual([1]);
    });

    it('ya entregada y recién pagada: la orden queda entregada', async () => {
      const t = build([water(1, { delivered_at: new Date() })], { order: { table_sessions: [] } });
      await t.listener.handleRequest(sale);
      expect(t.deliverOrderItem).not.toHaveBeenCalled();
      expect(t.syncOrderDeliveryAfterItemChange).toHaveBeenCalledWith(ORDER, 'advance');
    });
  });

  it('en una orden guardada sin cobrar, lo que se agrega después también espera el cobro', async () => {
    const t = build([water(1), water(2)], { order: { state: 'created', table_sessions: [] } });
    await t.listener.handleRequest(added([2]));
    expect(t.deliverOrderItem).not.toHaveBeenCalled();
    expect(t.history.recordMany).toHaveBeenCalledWith(t.prisma, [
      expect.objectContaining({ orderItemId: 2, payload: { product_name: 'Agua 2', waits_for: 'payment' } }),
    ]);

    await t.listener.handleRequest(added([], { whole_order: true }));
    expect(t.delivered()).toEqual([1, 2]);
  });

  it('una espera ya anotada no se anota dos veces', async () => {
    const t = build([water(1)], { waiting: [1], order: { state: 'created', table_sessions: [] } });
    await t.listener.handleFired({ store_id: STORE, order_id: ORDER, kitchen_ticket_id: 40 });
    expect(t.deliverOrderItem).not.toHaveBeenCalled();
    expect(t.history.recordMany).not.toHaveBeenCalled();
  });

  it('estación con Barra: espera el «Listo» de su fila; sin pantalla que la reciba, se entrega', async () => {
    const byBar = { kds_delivery_mode: 'all' };
    const station = { state: 'draft', table_sessions: [], service_session_id: 7 };
    const atBar = build([water(1, { kitchen: 'pending', ticket: 40 })], { restaurant: byBar, order: station });
    await atBar.listener.handleRequest(added([1]));
    expect(atBar.deliverOrderItem).not.toHaveBeenCalled();

    const noScreen = build([water(1)], { restaurant: byBar, order: station });
    await noScreen.listener.handleRequest(added([1]));
    expect(noScreen.delivered()).toEqual([1]);
  });

  it('usa los ajustes que ya leyó quien avisa, sin otra consulta', async () => {
    const t = build([water(1)]);
    await t.listener.handleRequest(
      added([1], { settings: { restaurant: { auto_delivery: true, kitchen_mode: 'virtual' } } }),
    );
    expect(t.prisma.store_settings.findFirst).not.toHaveBeenCalled();
    expect(t.delivered()).toEqual([1]);
  });

  it('guardada, enviada a cocina y cobrada: la gaseosa queda entregada y el plato espera su «Listo»', async () => {
    const t = build([water(1), dish(2, 'in_preparation')], {
      order: { table_sessions: [], remaining_balance: 0 },
    });
    await t.listener.handleRequest(added([], { whole_order: true, only_if_paid: true }));
    expect(t.delivered()).toEqual([1]);
  });

  it('un abono no entrega; al completar el pago sí', async () => {
    const charge = added([], { whole_order: true, only_if_paid: true });
    const partial = build([water(1)], { order: { table_sessions: [], remaining_balance: 500 } });
    await partial.listener.handleRequest(charge);
    expect(partial.deliverOrderItem).not.toHaveBeenCalled();

    const paid = build([water(1)], { order: { table_sessions: [], remaining_balance: 0 } });
    await paid.listener.handleRequest(charge);
    expect(paid.delivered()).toEqual([1]);
  });

  it('un domicilio nunca queda entregado al cliente', async () => {
    const t = build([water(1)], {
      order: { delivery_type: 'home_delivery', table_sessions: [] },
    });
    await t.listener.handleRequest(added([1], { whole_order: true }));
    expect(t.deliverOrderItem).not.toHaveBeenCalled();
  });

  it('fuera de una petición corre con la tienda del aviso', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined);
    const t = build([water(1)]);
    await t.listener.handleRequest(added([1]));
    expect(t.runner.runInStoreContext).toHaveBeenCalledWith(STORE, expect.any(Function));
    expect(t.delivered()).toEqual([1]);
  });
});
