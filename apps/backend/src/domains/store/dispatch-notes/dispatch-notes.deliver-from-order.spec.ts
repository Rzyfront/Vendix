import { DispatchNotesService } from './dispatch-notes.service';
import { DispatchNotesController } from './dispatch-notes.controller';
import { DispatchNoteFlowService } from './dispatch-note-flow/dispatch-note-flow.service';
import { IN_STORE_NOTE_WHERE } from '../orders/order-flow/order-flow.service';
import { linesLeftToDispatch } from './utils/pending-order-lines.util';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * Despacho rápido (S3, S4, S5) — «Entrega completa» en una sola operación. La
 * base es de memoria y revierte la transacción completa si algo falla.
 */
const STORE_ID = 100;
const ORDER_ID = 590;

interface Line {
  id: number;
  product_id: number;
  product_variant_id: null;
  product_name: string;
  quantity: number;
  refunded_qty: number;
  unit_price: number;
  tax_amount_item: number;
  cancelled_at: Date | null;
  delivered_at: Date | null;
  skip_kds: boolean;
  products: { product_type: string };
}
interface Row {
  id: number;
  order_item_id: number;
  kitchen_ticket_id: number;
  status: string;
}
interface Db {
  state: string;
  settings: Record<string, unknown>;
  lines: Line[];
  rows: Row[];
  tickets: Array<{ id: number; status: string }>;
  notes: any[];
  history: any[];
  pooled_at: Date | null;
}

const line = (id: number, product_name: string, product_type = 'prepared'): Line => ({
  id,
  product_id: 300 + id,
  product_variant_id: null,
  product_name,
  quantity: 1,
  refunded_qty: 0,
  unit_price: 20000,
  tax_amount_item: 0,
  cancelled_at: null,
  delivered_at: null,
  skip_kds: false,
  products: { product_type },
});

function setup(kitchen_mode: string, statuses: Array<string | null>, chosen?: boolean) {
  let db: Db = {
    state: 'processing',
    settings: { restaurant: { kitchen_mode }, dispatch: { deliver_dishes_on_dispatch: chosen } },
    lines: statuses.map((_, i) => line(i + 1, ['Bandeja', 'Sopa', 'Arroz'][i])),
    rows: statuses.flatMap((status, i) =>
      status ? [{ id: i + 1, order_item_id: i + 1, kitchen_ticket_id: 70, status }] : [],
    ),
    tickets: [{ id: 70, status: 'in_preparation' }],
    notes: [],
    history: [],
    pooled_at: null,
  };
  const lastRow = (id: number) =>
    db.rows.filter((row) => row.order_item_id === id).sort((a, b) => b.id - a.id).slice(0, 1);
  const withKitchen = (l: Line) => ({ ...l, kitchen_ticket_items: lastRow(l.id) });

  const refund_items: any[] = [];
  const client: any = {
    withoutScope: () => client,
    refund_items: { findMany: jest.fn(async () => refund_items) },
    order_events: { findMany: jest.fn(async () => []) },
    inventory_transactions: { findMany: jest.fn(async () => []) },
    $queryRaw: jest.fn(async () => [{ state: db.state }]),
    stores: { findFirst: jest.fn(async () => ({ industries: ['restaurant'] })) },
    users: { findUnique: jest.fn(async () => ({ id: 9, state: 'active' })) },
    dispatch_route_stops: { findMany: jest.fn(async () => []) },
    dispatch_note_items: {
      findMany: jest.fn(async ({ where }: any) =>
        db.notes.find((n) => n.id === where.dispatch_note_id).dispatch_note_items,
      ),
    },
    store_settings: { findFirst: jest.fn(async () => ({ settings: db.settings })) },
    stock_reservations: { findFirst: jest.fn(async () => ({ location_id: 50 })) },
    sales_document_serials: { findMany: jest.fn(async () => []) },
    orders: {
      updateMany: jest.fn(async ({ data }: any) => {
        if (db.pooled_at) return { count: 0 };
        db.pooled_at = data.dispatch_pool_at;
        return { count: 1 };
      }),
      findFirst: jest.fn(async () => ({
        id: ORDER_ID,
        dispatch_pool_at: db.pooled_at,
        state: db.state,
        delivery_type: 'pickup',
        shipping_address_snapshot: null,
        addresses_orders_shipping_address_idToaddresses: null,
        customer_id: 9,
        currency: 'COP',
        shipping_cost: 0,
        remaining_balance: 0,
        stores: { industries: ['restaurant'] },
        users: { first_name: 'Ana', last_name: 'Ríos', document_number: '123' },
        order_items: db.lines.map(withKitchen),
      })),
    },
    order_items: {
      count: jest.fn(async ({ where }: any) =>
        db.lines.filter((l) => where.id.in.includes(l.id) && l.products.product_type === 'prepared').length,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        db.lines
          .filter((l) => where.id.in.includes(l.id))
          .filter((l) => !('delivered_at' in where) || l.delivered_at === null)
          .map(withKitchen),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = db.lines.filter((l) => where.id.in.includes(l.id));
        hit.forEach((l) => Object.assign(l, data));
        return { count: hit.length };
      }),
    },
    kitchen_ticket_items: {
      findFirst: jest.fn(async ({ where }: any) => lastRow(where.order_item_id)[0] ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        where.order_item_id
          ? db.rows.filter(
              (row) =>
                row.order_item_id === where.order_item_id &&
                row.id < where.id.lt &&
                !where.status.notIn.includes(row.status),
            )
          : db.rows.filter((row) =>
              (where.kitchen_ticket_id.in ?? [where.kitchen_ticket_id]).includes(row.kitchen_ticket_id),
            ),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        db.rows.filter((row) => where.id.in?.includes(row.id)).forEach((row) => Object.assign(row, data));
      }),
    },
    kitchen_tickets: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        db.tickets.filter((t) => where.id.in.includes(t.id)).forEach((t) => Object.assign(t, data));
      }),
    },
    dispatch_notes: {
      // Una copia, como la base: otra transacción no cambia lo ya leído.
      findFirst: jest.fn(async ({ where }: any) =>
        structuredClone(
          [...db.notes]
            .reverse()
            .find((n) => (typeof where.id === 'number' ? n.id === where.id : !where.id?.gt || n.id > where.id.gt)) ??
            null,
        ),
      ),
      findMany: jest.fn(async ({ where }: any) =>
        [...db.notes]
          .reverse()
          .filter((n) => !where.status?.in || where.status.in.includes(n.status))
          .filter((n) => !where.id?.in || where.id.in.includes(n.id)),
      ),
      // Las que siguen en la tienda: borradores, o confirmadas en una planilla sin despachar.
      count: jest.fn(async ({ where }: any) =>
        db.notes.filter(
          (n) =>
            where.status.in.includes(n.status) &&
            (n.status === 'draft' || n.dispatch_route_stops.some((stop: any) => stop.route.status === 'draft')),
        ).length,
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = db.notes.filter((n) => n.id === where.id && n.status === where.status);
        hit.forEach((n) => Object.assign(n, data));
        return { count: hit.length };
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.notes.find((n) => n.id === where.id), data),
      ),
      create: jest.fn(async ({ data }: any) => {
        const note = {
          ...data,
          id: db.notes.length + 1,
          sales_order_id: null,
          dispatch_route_stops: [],
          dispatch_note_items: data.dispatch_note_items.create,
        };
        db.notes.push(note);
        return note;
      }),
    },
  };
  // Una transacción a la vez (la orden queda bloqueada) y todo o nada.
  let queue: Promise<unknown> = Promise.resolve();
  client.$transaction = jest.fn((run: (tx: unknown) => Promise<unknown>) => {
    const turn = queue.then(async () => {
      const before = structuredClone(db);
      try {
        return await run(client);
      } catch (error) {
        db = before;
        throw error;
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  });

  const events = { emit: jest.fn() };
  const couriers = { recordUse: jest.fn() };
  const kitchenFire = { emitTicketUpdatedEvent: jest.fn() };
  const deps: any[] = [
    client,
    { generateNextNumber: jest.fn(async () => `REM-${db.notes.length + 1}`) },
    {},
    events,
    {},
    {},
    {},
    { recomputeOrderFulfillment: jest.fn() },
  ];
  while (deps.length < DispatchNotesService.length) deps.push(undefined);
  deps.splice(-4, 3, kitchenFire, {
    recordMany: jest.fn(async (_tx: unknown, rows: any[]) => db.history.push(...rows)),
  }, couriers);
  const service = new (DispatchNotesService as any)(...deps) as DispatchNotesService;
  const orderFlow = {
    // Como el real: con unidades por remitir la orden sigue en preparación.
    reconcileOrderFromDispatch: jest.fn(async () => {
      if (linesLeftToDispatch(db.lines, db.notes, 'pickup').length === 0) db.state = 'shipped';
    }),
  };
  const fulfillment = { recomputeOrderFulfillment: jest.fn() };
  const flow = new DispatchNoteFlowService(
    client,
    events as never,
    { isSerialized: jest.fn(async () => false) } as never,
    {} as never,
    orderFlow as never,
    couriers as never,
    { recordMany: jest.fn(async (_tx: unknown, rows: any[]) => db.history.push(...rows)) } as never,
    kitchenFire as never,
    fulfillment as never,
  );
  Object.assign(service, { noteFlow: flow });
  const stock = jest.spyOn(service as any, 'validateDispatchItemsStock').mockResolvedValue(undefined);
  const delivered = () => events.emit.mock.calls.filter(([name]) => name === 'dispatch_note.delivered');
  return { service, flow, events, fulfillment, orderFlow, client, couriers, kitchenFire, stock, delivered, refund_items, db: () => db };
}

describe('DispatchNotesService.deliverFromOrder — despacho rápido', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 1, organization_id: 5 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('física: entrega todos los platos, crea la remisión entregada y avisa una vez', async () => {
    const t = setup('physical', ['in_preparation', 'pending', 'ready']);
    const res: any = await t.service.deliverFromOrder(ORDER_ID, { courier_name: '  Juan   Pérez ' });

    expect(res).toMatchObject({ already_dispatched: false, status: 'delivered', courier_name: 'Juan Pérez' });
    expect(t.db().rows.map((row) => row.status)).toEqual(['delivered', 'delivered', 'delivered']);
    expect(t.db().tickets[0].status).toBe('delivered');
    expect(t.db().lines.every((l) => l.delivered_at)).toBe(true);
    expect(t.db().history.map((h) => [h.type, h.orderItemId])).toEqual([
      ['item_delivered', 1],
      ['item_delivered', 2],
      ['item_delivered', 3],
    ]);
    // El inventario sale por este evento: uno solo.
    expect(t.delivered()).toHaveLength(1);
    expect(t.couriers.recordUse).toHaveBeenCalledTimes(1);
    expect(t.kitchenFire.emitTicketUpdatedEvent).toHaveBeenCalledWith(70);
  });

  it('devueltas 2 de las 6 entregadas y anulada la de 4: despacha las 4 que faltan', async () => {
    const t = setup('physical', [null]);
    Object.assign(t.db().lines[0], { quantity: 10, refunded_qty: 2, products: { product_type: 'physical' } });
    const note = (id: number, status: string, units: number, over: object) => ({
      id, order_id: ORDER_ID, store_id: STORE_ID, dispatch_number: `REM-${id}`, status, direction: 'outbound',
      created_at: new Date(id), delivered_at: null, voided_at: null, dispatch_route_stops: [],
      dispatch_note_items: [
        { sales_order_item_id: 1, product_id: 301, product_variant_id: null, dispatched_quantity: units },
      ],
      ...over,
    });
    t.db().notes.push(
      note(1, 'delivered', 6, { delivered_at: new Date(2) }),
      note(2, 'voided', 4, { voided_at: new Date(9) }),
    );
    t.refund_items.push({
      order_item_id: 1, quantity: 2, inventory_action: 'restock', route_returned_quantity: null, created_at: new Date(5),
    });
    t.client.dispatch_notes.findMany.mockImplementation(async ({ where }: any) =>
      t.db().notes.filter((n) => (where.status?.in ? where.status.in.includes(n.status) : n.status !== 'voided')),
    );

    const [first] = (await t.service.getByOrder(ORDER_ID)) as any[];
    expect(first.dispatch_note_items[0]).toMatchObject({ dispatched_quantity: 6, returned_quantity: 2 });
    await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().notes.at(-1)!.dispatch_note_items[0]).toMatchObject({
      sales_order_item_id: 1,
      dispatched_quantity: 4,
    });
  });

  it.each(['virtual', 'hybrid'])('%s encendida: con todo listo despacha', async (mode) => {
    const t = setup(mode, ['ready', 'delivered'], true);
    await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().rows.map((row) => row.status)).toEqual(['delivered', 'delivered']);
    expect(t.db().notes).toHaveLength(1);
  });

  it('pantalla encendida: uno pendiente bloquea, lo nombra y no cambia nada', async () => {
    const t = setup('virtual', ['ready', 'pending'], true);
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      message: expect.stringContaining('Falta que la cocina marque listo: Sopa.'),
    });
    expect(t.db().rows.map((row) => row.status)).toEqual(['ready', 'pending']);
    expect(t.db().notes).toHaveLength(0);
  });

  it.each([
    ['virtual', undefined],
    ['physical', false],
  ])('%s con el ajuste apagado: bloquea como siempre', async (mode, chosen) => {
    const t = setup(mode, ['ready'], chosen);
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(t.db().rows[0].status).toBe('ready');
  });

  it('física: una comanda cancelada sigue bloqueando', async () => {
    const t = setup('physical', ['in_preparation', 'cancelled']);
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(t.db().rows[0].status).toBe('in_preparation');
  });

  it('sin existencias: ningún plato, remisión ni orden cambia', async () => {
    const t = setup('physical', ['in_preparation']);
    const before = structuredClone(t.db());
    t.stock.mockRejectedValue(new Error('No alcanza'));
    await expect(t.service.deliverFromOrder(ORDER_ID, { courier_name: 'Juan' })).rejects.toThrow('No alcanza');
    expect(t.db()).toEqual(before);
    expect(t.delivered()).toHaveLength(0);
    expect(t.couriers.recordUse).not.toHaveBeenCalled();
  });

  it('si la remisión falla después de entregar los platos, todo se revierte', async () => {
    const t = setup('physical', ['in_preparation']);
    const before = structuredClone(t.db());
    t.client.dispatch_notes.create.mockRejectedValue(new Error('caída'));
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toThrow('caída');
    expect(t.client.kitchen_ticket_items.updateMany).toHaveBeenCalled();
    expect(t.db()).toEqual(before);
    expect(t.delivered()).toHaveLength(0);
  });

  it('la cocina cambia entre el aviso y la transacción: no despacha', async () => {
    const t = setup('virtual', ['ready'], true);
    t.stock.mockImplementation(async () => {
      t.db().rows[0].status = 'in_preparation';
    });
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(t.db().notes).toHaveLength(0);
  });

  it('doble clic: una sola remisión, un solo aviso y la misma respuesta', async () => {
    const t = setup('physical', ['in_preparation']);
    const [a, b]: any[] = await Promise.all([
      t.service.deliverFromOrder(ORDER_ID, { courier_name: 'Juan' }),
      t.service.deliverFromOrder(ORDER_ID, { courier_name: 'Juan' }),
    ]);
    expect(t.db().notes).toHaveLength(1);
    expect([a.id, b.id]).toEqual([1, 1]);
    expect([a.already_dispatched, b.already_dispatched].sort()).toEqual([false, true]);
    expect(t.delivered()).toHaveLength(1);
    expect(t.couriers.recordUse).toHaveBeenCalledTimes(1);
  });

  it('reintento con la orden ya avanzada: devuelve la misma remisión sin repetir el aviso', async () => {
    const t = setup('physical', ['in_preparation']);
    await t.service.deliverFromOrder(ORDER_ID, {});
    t.db().state = 'delivered';
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).resolves.toMatchObject({
      id: 1,
      already_dispatched: true,
    });
    expect(t.delivered()).toHaveLength(1);
  });

  it('el servidor se detuvo tras guardar: el reintento repite el aviso marcado como repetido', async () => {
    const t = setup('physical', ['in_preparation']);
    await t.service.deliverFromOrder(ORDER_ID, {});
    t.db().notes[0].delivered_at = new Date(Date.now() - 60_000);
    await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().notes).toHaveLength(1);
    expect(t.delivered()[1][1]).toMatchObject({ dispatch_note_id: 1, replayed: true });
  });

  it('con otra remisión en borrador no dice que se entregó: la nombra y no repite el aviso', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    await t.service.createFromOrder(ORDER_ID, {
      target_status: 'draft',
      items: [{ order_item_id: 1, dispatched_quantity: 1, location_id: 50 }],
    } as any, { deliver_dishes: true });
    await t.service.deliverFromOrder(ORDER_ID, {});
    t.db().notes[1].delivered_at = new Date(Date.now() - 60_000);

    for (const status of ['draft', 'confirmed']) {
      t.db().notes[0].status = status;
      await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
        errorCode: 'DSP_ORDER_STATE_001',
        message: expect.stringContaining('sin entregar: REM-1'),
      });
    }
    expect(t.delivered()).toHaveLength(1);
  });

  it('lo reembolsado no vuelve a salir: de 10 con 4 entregadas y 2 reembolsadas quedan 4', async () => {
    const t = setup('physical', [null]);
    Object.assign(t.db().lines[0], { quantity: 10, products: { product_type: 'physical' } });
    const send = (dispatched_quantity: number) =>
      t.service.createFromOrder(
        ORDER_ID,
        {
          target_status: 'confirmed',
          items: [{ order_item_id: 1, dispatched_quantity, location_id: 50 }],
        } as any,
        { deliver_dishes: true },
      );
    await send(4);
    t.db().lines[0].refunded_qty = 2;

    await expect(send(6)).rejects.toMatchObject({
      errorCode: 'DSP_VALIDATE_005',
      message: expect.stringContaining('solo quedan 4'),
    });
    t.db().notes[0].status = 'delivered';
    await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().notes.map((n) => n.dispatch_note_items[0].dispatched_quantity)).toEqual([4, 4]);
  });

  it('con un ítem libre desde la venta: sale lo demás y el reintento reconoce el despacho', async () => {
    const t = setup('physical', ['in_preparation']);
    t.db().lines.push({ ...line(2, 'Ítem libre', 'physical'), product_id: null as never });
    const first: any = await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().notes[0].dispatch_note_items.map((item: any) => item.sales_order_item_id)).toEqual([1]);
    expect(await t.service.deliverFromOrder(ORDER_ID, {})).toMatchObject({ id: first.id, already_dispatched: true });
    expect(t.db().notes).toHaveLength(1);
  });

  it('solo con ítems libres: lo dice, no que ya se despachó', async () => {
    const t = setup('physical', []);
    t.db().lines.splice(0, Infinity, { ...line(2, 'Ítem libre', 'physical'), product_id: null as never });
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      message: expect.stringContaining('Solo tiene ítems libres'),
    });
  });

  it('un plato con unidades reembolsadas sale con las que quedan', async () => {
    const t = setup('physical', ['in_preparation']);
    Object.assign(t.db().lines[0], { quantity: 3, refunded_qty: 1 });
    await t.service.deliverFromOrder(ORDER_ID, {});
    expect(t.db().rows[0].status).toBe('delivered');
    expect(t.db().notes[0].dispatch_note_items[0].dispatched_quantity).toBe(2);
  });

  it('una orden cancelada no se da por despachada', async () => {
    const t = setup('physical', ['in_preparation']);
    await t.service.deliverFromOrder(ORDER_ID, {});
    t.db().state = 'cancelled';
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).rejects.toMatchObject({
      errorCode: 'DSP_ORDER_STATE_001',
    });
  });

  it('asistente: entrega solo los platos que lleva la remisión', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    await t.service.createFromOrder(
      ORDER_ID,
      {
        target_status: 'confirmed',
        items: [{ order_item_id: 2, dispatched_quantity: 1, location_id: 50 }],
      } as any,
      { deliver_dishes: true },
    );
    expect(t.db().rows.map((row) => row.status)).toEqual(['in_preparation', 'delivered']);
    expect(t.db().tickets[0].status).toBe('in_preparation');
    expect(t.db().notes[0].status).toBe('confirmed');
    expect(t.delivered()).toHaveLength(0);
  });

  it('asistente: un plato sin entregar no sale por partes, y nada cambia', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    t.db().lines[1].quantity = 3;
    const send = (dispatched_quantity: number) =>
      t.service.createFromOrder(
        ORDER_ID,
        {
          target_status: 'confirmed',
          items: [{ order_item_id: 2, dispatched_quantity, location_id: 50 }],
        } as any,
        { deliver_dishes: true },
      );
    await expect(send(1)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      message: expect.stringContaining('Sopa'),
    });
    expect(t.db().rows[1].status).toBe('in_preparation');
    expect(t.db().notes).toHaveLength(0);

    await send(3);
    expect(t.db().rows[1].status).toBe('delivered');
  });

  it('el segundo clic no encuentra existencias porque el primero ya las descontó: misma remisión', async () => {
    const t = setup('physical', ['in_preparation']);
    await t.service.deliverFromOrder(ORDER_ID, {});
    const { VendixHttpException, ErrorCodes } = jest.requireActual('src/common/errors');
    t.client.dispatch_notes.findMany.mockResolvedValueOnce([]);
    t.stock.mockRejectedValue(new VendixHttpException(ErrorCodes.DISPATCH_NOTE_INSUFFICIENT_STOCK));
    await expect(t.service.deliverFromOrder(ORDER_ID, {})).resolves.toMatchObject({
      id: 1,
      already_dispatched: true,
    });
  });

  it('los demás caminos (masivo, repartidor, agentes) siguen esperando a la cocina', async () => {
    const t = setup('physical', ['in_preparation']);
    await expect(t.service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(t.client.store_settings.findFirst).not.toHaveBeenCalled();
  });
});

describe('Remisión en borrador (D5): la cocina cambia al confirmar', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 1, organization_id: 5 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const draft = (t: ReturnType<typeof setup>, items: any[] = []) =>
    t.service.createFromOrder(ORDER_ID, { target_status: 'draft', items } as any, { deliver_dishes: true });
  const statuses = (t: ReturnType<typeof setup>) => t.db().rows.map((row) => row.status);

  it('guardar el borrador no entrega platos ni avisa a la cocina', async () => {
    const t = setup('physical', ['in_preparation', 'pending']);
    await draft(t);
    expect(t.db().notes[0].status).toBe('draft');
    expect(statuses(t)).toEqual(['in_preparation', 'pending']);
    expect(t.db().lines.some((l) => l.delivered_at)).toBe(false);
    expect(t.db().history).toEqual([]);
    expect(t.kitchenFire.emitTicketUpdatedEvent).not.toHaveBeenCalled();
    expect(t.db().state).toBe('processing');
  });

  it('eliminar el borrador pone la orden al día: puede que ya no falte nada', async () => {
    const removed = { id: 3, order_id: ORDER_ID, store_id: STORE_ID };
    const flow = { shipOrderSentInFull: jest.fn() };
    // Vale también para el asistente, que llama al servicio sin pasar por el controlador.
    const service = Object.assign(Object.create(DispatchNotesService.prototype), {
      prisma: { dispatch_notes: { delete: jest.fn(async () => removed) } },
      findOne: jest.fn(async () => ({ ...removed, status: 'draft' })),
      noteFlow: flow,
    }) as DispatchNotesService;
    await service.remove(3);
    expect(flow.shipOrderSentInFull).toHaveBeenCalledWith(removed);
  });

  it('anular el borrador no deja nada que devolver', async () => {
    const t = setup('physical', ['in_preparation']);
    await draft(t);
    const { rows, lines, tickets, state } = structuredClone(t.db());
    await t.flow.void(1, { void_reason: 'Se equivocó' } as never);
    expect(t.db().notes[0].status).toBe('voided');
    expect(t.db()).toMatchObject({ rows, lines, tickets, state });
  });

  it('física: confirmar entrega todos los platos y la orden queda enviada', async () => {
    const t = setup('physical', ['in_preparation', 'pending']);
    await draft(t);
    await t.flow.confirm(1);
    expect(statuses(t)).toEqual(['delivered', 'delivered']);
    expect(t.db().notes[0].status).toBe('confirmed');
    expect(t.db().history).toHaveLength(2);
    expect(t.kitchenFire.emitTicketUpdatedEvent).toHaveBeenCalledWith(70);
    expect(t.orderFlow.reconcileOrderFromDispatch).toHaveBeenCalledWith(ORDER_ID, STORE_ID);
  });

  it('pantalla: con un plato sin terminar no confirma, lo nombra y no cambia nada', async () => {
    const t = setup('virtual', ['ready', 'ready'], true);
    await draft(t);
    t.db().rows[1].status = 'in_preparation';
    await expect(t.flow.confirm(1)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      message: expect.stringContaining('Sopa'),
    });
    expect(statuses(t)).toEqual(['ready', 'in_preparation']);
    expect(t.db().notes[0].status).toBe('draft');
    expect(t.orderFlow.reconcileOrderFromDispatch).not.toHaveBeenCalled();

    t.db().rows[1].status = 'ready';
    await t.flow.confirm(1);
    expect(statuses(t)).toEqual(['delivered', 'delivered']);
  });

  it('ajuste apagado: confirmar no entrega y espera a la cocina', async () => {
    const t = setup('physical', ['delivered'], false);
    await draft(t);
    t.db().rows[0].status = 'ready';
    await expect(t.flow.confirm(1)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(statuses(t)).toEqual(['ready']);
    t.db().rows[0].status = 'delivered';
    await t.flow.confirm(1);
    expect(t.db().notes[0].status).toBe('confirmed');
  });

  it('doble toque al confirmar: los platos se entregan una sola vez', async () => {
    const t = setup('physical', ['in_preparation']);
    await draft(t);
    const taps = await Promise.allSettled([t.flow.confirm(1), t.flow.confirm(1)]);
    expect(taps.map((tap) => tap.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(t.db().history).toHaveLength(1);
  });

  it('solo entrega los platos de esa remisión; con otra en borrador la orden no queda enviada', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    const only = (order_item_id: number) => [{ order_item_id, dispatched_quantity: 1, location_id: 50 }];
    await draft(t, only(1));
    await draft(t, only(2));
    await t.flow.confirm(1);
    expect(statuses(t)).toEqual(['delivered', 'in_preparation']);
    expect(t.orderFlow.reconcileOrderFromDispatch).not.toHaveBeenCalled();
    await t.flow.confirm(2);
    expect(statuses(t)).toEqual(['delivered', 'delivered']);
    expect(t.orderFlow.reconcileOrderFromDispatch).toHaveBeenCalledTimes(1);
  });

  it('una línea sin producto no cabe en una remisión y no frena la orden', async () => {
    const t = setup('physical', ['in_preparation']);
    await draft(t);
    // El resumen de la orden nunca llega a completo por el ítem libre.
    t.db().lines.push({ ...line(2, 'Ítem libre', 'physical'), product_id: null as never });
    await t.flow.confirm(1);
    expect(t.fulfillment.recomputeOrderFulfillment).toHaveBeenCalledWith(ORDER_ID, STORE_ID);
    expect(t.db().state).toBe('shipped');
  });

  it('confirmada en una planilla sin despachar: sigue en la tienda y la orden no pasa a enviada', async () => {
    const t = setup('physical', ['in_preparation']);
    await draft(t);
    t.db().notes[0].dispatch_route_stops = [{ route: { status: 'draft' } }];
    await t.flow.confirm(1);
    expect(t.db().notes[0].status).toBe('confirmed');
    expect(t.orderFlow.reconcileOrderFromDispatch).not.toHaveBeenCalled();
    expect(t.client.dispatch_notes.count.mock.calls[0][0].where).toMatchObject({
      ...IN_STORE_NOTE_WHERE,
    });
  });

  it('dos borradores que se reparten un plato se confirman juntos', async () => {
    const t = setup('physical', ['in_preparation']);
    t.db().lines[0].quantity = 2;
    const half = [{ order_item_id: 1, dispatched_quantity: 1, location_id: 50 }];
    await draft(t, half);
    await draft(t, half);
    const note = { id: 1, order_id: ORDER_ID, store_id: STORE_ID };
    await expect(t.flow.deliverDraftDishesInTx(t.client, note)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    await t.flow.deliverDraftDishesInTx(t.client, { ...note, together: [2] });
    expect(statuses(t)).toEqual(['delivered']);
  });

  it('creada ya confirmada: la orden queda enviada solo si no le falta nada', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    await t.service.createFromOrder(
      ORDER_ID,
      {
        target_status: 'confirmed',
        items: [{ order_item_id: 1, dispatched_quantity: 1, location_id: 50 }],
      } as any,
      { deliver_dishes: true },
    );
    expect(t.fulfillment.recomputeOrderFulfillment).toHaveBeenCalledWith(ORDER_ID, STORE_ID);
    expect(t.db().state).toBe('processing');

    const full = setup('physical', ['in_preparation']);
    await full.service.createFromOrder(
      ORDER_ID,
      { target_status: 'confirmed', items: [] } as any,
      { deliver_dishes: true },
    );
    expect(full.orderFlow.reconcileOrderFromDispatch).toHaveBeenCalledWith(ORDER_ID, STORE_ID);

    // Esperando repartidor sigue en la tienda.
    const waiting = setup('physical', ['in_preparation']);
    await waiting.service.createFromOrder(
      ORDER_ID,
      { target_status: 'confirmed', items: [] } as any,
      { deliver_dishes: true, awaiting_carrier: true },
    );
    expect(waiting.orderFlow.reconcileOrderFromDispatch).not.toHaveBeenCalled();
  });

  it('lote: confirmadas entregan sus platos; en borrador no', async () => {
    const sent = setup('physical', ['in_preparation']);
    const batch = await sent.service.createFromOrdersBatch({
      orders: [ORDER_ID],
      target_status: 'confirmed',
    } as any);
    expect(batch.results[0].status).toBe('created');
    expect(statuses(sent)).toEqual(['delivered']);

    const saved = setup('physical', ['in_preparation']);
    await saved.service.createFromOrdersBatch({ orders: [ORDER_ID], target_status: 'draft' } as any);
    expect(statuses(saved)).toEqual(['in_preparation']);
  });
});

describe('«Enviar a despacho»: todo o nada', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 1, organization_id: 5 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const draft = (t: ReturnType<typeof setup>, order_item_id = 1) =>
    t.service.createFromOrder(
      ORDER_ID,
      { target_status: 'draft', items: [{ order_item_id, dispatched_quantity: 1, location_id: 50 }] } as any,
      { deliver_dishes: true },
    );
  const statuses = (t: ReturnType<typeof setup>) => t.db().notes.map((note) => note.status);
  const events = (t: ReturnType<typeof setup>, name: string) =>
    t.events.emit.mock.calls.filter(([event]) => event === name);

  it('confirma el borrador, remite lo que falta y devuelve las dos', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    await draft(t);

    const res: any = await t.service.sendToDispatchPool(ORDER_ID);

    expect(statuses(t)).toEqual(['confirmed', 'confirmed']);
    expect(t.db().rows.map((row) => row.status)).toEqual(['delivered', 'delivered']);
    expect(t.db().pooled_at).not.toBeNull();
    expect(res.already_pooled).toBe(false);
    expect(res.confirmed_dispatch_notes.map((note: any) => note.id).sort()).toEqual([1, 2]);
    expect(events(t, 'dispatch_note.confirmed')).toHaveLength(2);
    expect(events(t, 'order.awaiting_carrier')).toHaveLength(1);
    // La orden pasa a enviada cuando salga el repartidor.
    expect(t.orderFlow.reconcileOrderFromDispatch).not.toHaveBeenCalled();
  });

  it('el borrador no puede salir por la cocina: nada cambia y nadie se entera', async () => {
    const t = setup('virtual', ['ready', 'ready'], true);
    await draft(t);
    t.db().rows[0].status = 'in_preparation';
    const before = structuredClone(t.db());

    // Lo que falta (2) está listo; la vista previa solo mira esas líneas.
    await expect(t.service.sendToDispatchPool(ORDER_ID)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      message: expect.stringContaining('Bandeja'),
    });
    expect(t.db()).toEqual(before);
    expect(events(t, 'dispatch_note.confirmed')).toHaveLength(0);
    expect(events(t, 'order.awaiting_carrier')).toHaveLength(0);

    // Con la cocina lista, el reintento devuelve las dos para su tiquete.
    t.db().rows[0].status = 'ready';
    const res: any = await t.service.sendToDispatchPool(ORDER_ID);
    expect(res.confirmed_dispatch_notes).toHaveLength(2);
  });

  it('si falla el segundo borrador, el primero sigue en borrador', async () => {
    const t = setup('virtual', ['ready', 'ready'], true);
    await draft(t);
    await draft(t, 2);
    t.db().rows[1].status = 'in_preparation';
    const before = structuredClone(t.db());
    await expect(t.service.sendToDispatchPool(ORDER_ID)).rejects.toMatchObject({
      message: expect.stringContaining('Sopa'),
    });
    expect(t.db()).toEqual(before);
  });

  it('un plato repartido entre el borrador y lo que falta sale completo', async () => {
    const t = setup('physical', ['in_preparation']);
    t.db().lines[0].quantity = 3;
    await draft(t);
    await t.service.sendToDispatchPool(ORDER_ID);
    expect(t.db().rows[0].status).toBe('delivered');
    expect(statuses(t)).toEqual(['confirmed', 'confirmed']);
    expect(t.db().notes.map((note) => note.dispatch_note_items[0].dispatched_quantity)).toEqual([1, 2]);
  });

  it('un borrador que espera seriales sigue en borrador y la orden se publica', async () => {
    const t = setup('physical', ['in_preparation', 'in_preparation']);
    await draft(t);
    await draft(t, 2);
    Object.assign(t.db().notes[0].dispatch_note_items[0], {
      id: 900,
      product: { name: 'Celular', requires_serial_numbers: true },
    });
    const res: any = await t.service.sendToDispatchPool(ORDER_ID);
    expect(statuses(t)).toEqual(['draft', 'confirmed']);
    expect(t.db().pooled_at).not.toBeNull();
    expect(res.confirmed_dispatch_notes).toEqual([{ id: 2, order_id: ORDER_ID }]);
  });

  it('doble clic: publica una vez, avisa una vez y los dos reciben la orden publicada', async () => {
    const t = setup('physical', ['in_preparation']);
    const results: any[] = await Promise.all([
      t.service.sendToDispatchPool(ORDER_ID),
      t.service.sendToDispatchPool(ORDER_ID),
    ]);
    expect(t.db().notes).toHaveLength(1);
    expect(results.map((res) => res.already_pooled).sort()).toEqual([false, true]);
    expect(events(t, 'order.awaiting_carrier')).toHaveLength(1);

    // Se perdió la respuesta: el reintento trae la remisión para su tiquete.
    const again: any = await t.service.sendToDispatchPool(ORDER_ID);
    expect(again).toMatchObject({
      already_pooled: true,
      confirmed_dispatch_notes: [{ id: 1, order_id: ORDER_ID }],
    });
  });
});

describe('POST from-order/:orderId/deliver — permisos', () => {
  const call = (names: string[]) => {
    const service = { deliverFromOrder: jest.fn().mockResolvedValue({}) };
    const controller = Object.assign(Object.create(DispatchNotesController.prototype), {
      dispatchNotesService: service,
      responseService: { success: (data: unknown) => data },
    }) as DispatchNotesController;
    const user = { permissions: names.map((name) => ({ name, status: 'active' })) };
    return { service, run: () => controller.deliverFromOrder(ORDER_ID, {}, { user }) };
  };

  it('entregar sin poder crear remisiones no alcanza', async () => {
    const t = call(['store:dispatch_notes:deliver']);
    await expect(t.run()).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(t.service.deliverFromOrder).not.toHaveBeenCalled();
  });

  it('con los dos permisos despacha', async () => {
    const t = call(['store:dispatch_notes:deliver', 'store:dispatch_notes:create']);
    await t.run();
    expect(t.service.deliverFromOrder).toHaveBeenCalledWith(ORDER_ID, {});
  });
});
