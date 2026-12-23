import { Prisma } from '@prisma/client';
import {
  createPrismaMock,
  MockRequestContext,
  mockRequestContext,
} from '../../../../testing/prisma-mock';
import {
  MovementOriginService,
  MovementRow,
  TwinCandidate,
  pickCancellation,
  pickTwin,
} from './movement-origin.service';

const AT = new Date('2026-12-22T15:00:00.000Z');
const ms = (offset: number) => new Date(AT.getTime() + offset);

const twin = (over: Partial<TwinCandidate> = {}): TwinCandidate => ({
  movement_id: 1,
  transaction_id: 100,
  order_item_id: 34,
  order_id: 12,
  quantity_change: -2,
  transaction_date: ms(-3),
  claimed_at: null,
  ...over,
});

const row = (over: Partial<MovementRow> = {}): MovementRow => ({
  id: 1,
  product_id: 9,
  product_variant_id: null,
  from_location_id: 5,
  to_location_id: null,
  quantity: 2,
  movement_type: 'sale',
  source_module: null,
  reason: 'POS Sale',
  created_at: AT,
  ...over,
});

const mockPermissions = (permissions: string[]) =>
  mockRequestContext({
    store_id: 1,
    permissions,
  } as Partial<MockRequestContext>);

describe('pickTwin', () => {
  it('usa la más cercana cuando la otra venta ya tenía su movimiento', () => {
    const older = twin({
      transaction_id: 99,
      order_id: 11,
      transaction_date: ms(-900),
      claimed_at: ms(-895),
    });
    expect(pickTwin([older, twin()])?.order_id).toBe(12);
  });

  it('no adivina entre dos órdenes escritas a la vez, salvo que el motivo la nombre', () => {
    const rival = twin({ transaction_id: 99, order_id: 11, transaction_date: ms(-4) });
    expect(pickTwin([rival, twin()])).toBeNull();
    expect(pickTwin([rival, twin()], 11)?.transaction_id).toBe(99);
  });

  it('dos líneas de la misma orden no son ambiguas', () => {
    const sibling = twin({ transaction_id: 99, order_item_id: 33 });
    expect(pickTwin([sibling, twin()])?.order_item_id).toBe(34);
  });
});

describe('MovementOriginService (QUI-1367)', () => {
  const prisma = {
    ...createPrismaMock({
      orders: ['findMany', 'findFirst'],
      order_items: ['findMany', 'findFirst'],
      order_events: ['findMany'],
      refunds: ['findMany'],
      dispatch_notes: ['findMany', 'findFirst'],
      production_orders: ['findMany', 'findFirst'],
      kitchen_tickets: ['findMany'],
      return_orders: ['findMany', 'findFirst'],
      stock_transfers: ['findFirst'],
      inventory_cost_layers: ['findFirst'],
      inventory_adjustments: ['findMany'],
      inventory_valuation_snapshots: ['findFirst'],
    }),
    $queryRaw: jest.fn(),
  } as any;
  const service = new MovementOriginService(prisma);

  const fullOrder = (over = {}) => ({
    id: 12,
    store_id: 1,
    order_number: 'POS-12',
    created_at: AT,
    state: 'finished',
    channel: 'pos',
    grand_total: 30000,
    remaining_balance: 0,
    payment_form: null,
    customer_alias: null,
    contact_name: null,
    users: { first_name: 'Luz', last_name: 'Mar', legal_name: null },
    payments: [],
    users_orders_seller: { id: 3, first_name: 'Beto', last_name: 'Gil' },
    users_orders_created_by: null,
    table_sessions: [],
    service_session: null,
    ...over,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockPermissions(['store:orders:read', 'store:table_sessions:read']);
    prisma.$queryRaw.mockResolvedValue([twin()]);
    for (const model of ['orders', 'order_items', 'refunds', 'dispatch_notes', 'production_orders', 'kitchen_tickets', 'return_orders', 'inventory_adjustments']) {
      prisma[model].findMany.mockResolvedValue([]);
    }
    prisma.order_items.findMany.mockResolvedValue([{ id: 34, order_id: 12 }]);
    prisma.orders.findFirst.mockResolvedValue(fullOrder());
    prisma.order_items.findFirst.mockResolvedValue(null);
    prisma.order_events.findMany.mockResolvedValue([]);
  });

  const orderLine = (over = {}) => ({
    id: 34,
    product_name: 'Lasaña',
    variant_attributes: null,
    quantity: 1,
    weight: null,
    weight_unit: null,
    sale_unit_code_snapshot: null,
    sale_quantity_snapshot: null,
    stock_units_consumed: null,
    products: { stock_uom: null },
    notes: null,
    delivered_at: null,
    cancelled_at: null,
    cancellation_reason: null,
    product_variants: null,
    delivered_by_user: null,
    kitchen_ticket_items: [{ status: 'ready' }],
    ...over,
  });
  const partialEvent = (at: Date, name: string, cancelled: number, before: number) => ({
    actor_label: name,
    created_at: at,
    payload: { partial: true, quantity_cancelled: cancelled, quantity_before: before },
  });
  const cancellation = row({
    movement_type: 'return',
    source_module: 'order_item_cancellation',
    reason: 'REUSO-INSUMO: orden #12 ítem #34 (2 de 4, Se arrepintió)',
  });
  const itemOf = async (movement: MovementRow): Promise<any> =>
    ((await service.describeDetail(movement)).order as any).item;

  it('cancelación parcial: dice quién canceló cuántas en ESTE movimiento', async () => {
    prisma.order_items.findFirst.mockResolvedValue(orderLine());
    prisma.order_events.findMany.mockResolvedValue([
      partialEvent(ms(7_000), 'Beto Gil', 1, 2),
      partialEvent(ms(10), 'Ana Paz', 2, 4),
    ]);
    const item = await itemOf(cancellation);
    expect(item.cancelled_by).toBeNull();
    expect(item.partial_cancellation).toEqual({
      quantity: 2,
      quantity_before: 4,
      cancelled_at: ms(10),
      cancelled_by: 'Ana Paz',
    });

    // El consumo de esa misma línea no es una cancelación.
    expect((await itemOf(row())).partial_cancellation).toBeNull();
  });

  it('línea cancelada entera: el nombre sale de su propio evento, también si ya se había entregado', async () => {
    prisma.order_items.findFirst.mockResolvedValue(orderLine({ cancelled_at: ms(60_000) }));
    prisma.order_events.findMany.mockResolvedValue([
      partialEvent(ms(10), 'Ana Paz', 2, 4),
      { actor_label: 'Beto Gil', created_at: ms(60_002), payload: { destination: 'restock' } },
    ]);
    const item = await itemOf(cancellation);
    expect(item.cancelled_by).toBe('Beto Gil');
    expect(item.partial_cancellation?.cancelled_by).toBe('Ana Paz');
    expect(prisma.order_events.findMany.mock.calls[0][0].where.event_type.in).toContain(
      'item_delivery_reverted',
    );
  });

  it('sin evento de esa operación no se atribuye la cancelación a nadie', () => {
    const before = partialEvent(ms(-5), 'Ana Paz', 1, 4);
    const late = partialEvent(ms(20_001), 'Beto Gil', 1, 3);
    expect(pickCancellation([before, late], AT)).toBeNull();
    expect(pickCancellation([before], null)).toBeNull();
  });

  it('envía el peso y la unidad de venta de la línea como números', async () => {
    prisma.order_items.findFirst.mockResolvedValue(
      orderLine({
        weight: new Prisma.Decimal('1.350'),
        weight_unit: 'kg',
        products: { stock_uom: { code: 'g', dimension: 'mass' } },
      }),
    );
    expect(await itemOf(row())).toMatchObject({
      quantity: 1,
      weight: 1.35,
      weight_unit: 'kg',
      sale_quantity_snapshot: null,
      products: { stock_uom: { code: 'g', dimension: 'mass' } },
    });
  });

  it('el listado hace las mismas consultas con 1 fila que con 50', async () => {
    const count = async (rows: number) => {
      jest.clearAllMocks();
      prisma.orders.findMany.mockResolvedValue([{ id: 12, order_number: 'POS-12' }]);
      const movements = Array.from({ length: rows }, (_, i) => row({ id: i + 1 }));
      const origins = await service.describeList(movements);
      expect(origins.get(1)).toEqual({
        type_label: 'Venta',
        reason_label: 'Venta',
        order_number: 'POS-12',
      });
      return (
        prisma.$queryRaw.mock.calls.length +
        prisma.orders.findMany.mock.calls.length +
        prisma.order_items.findMany.mock.calls.length
      );
    };
    expect(await count(50)).toBe(await count(1));
  });

  it('no busca orden para compras, traslados ni ajustes', async () => {
    const origins = await service.describeList([
      row({ movement_type: 'stock_in', reason: 'Purchase order receipt' }),
    ]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(origins.get(1)?.order_number).toBeNull();
  });

  it('sin permiso de órdenes solo sale el número', async () => {
    mockPermissions([]);
    prisma.orders.findFirst.mockResolvedValue({ order_number: 'POS-12' });

    const detail = await service.describeDetail(row());

    expect(detail.order).toEqual({ order_number: 'POS-12', can_open: false });
    expect(prisma.orders.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.orders.findFirst.mock.calls[0][0].select).toEqual({ order_number: true });
    expect(prisma.order_items.findFirst).not.toHaveBeenCalled();
  });

  it('una orden de otra tienda no aparece', async () => {
    prisma.orders.findFirst.mockResolvedValue(null);
    expect((await service.describeDetail(row())).order).toBeNull();
  });

  it('muestra la mesa y no la estación; el enlace a la mesa solo si sigue abierta', async () => {
    const session = {
      id: 77,
      closed_at: null as Date | null,
      table: { name: 'Mesa 4', zone: 'Terraza' },
      opener: { id: 8, first_name: 'Ana', last_name: 'Paz' },
    };
    const station = { station: { name: 'Silla 1' } };
    prisma.orders.findFirst.mockResolvedValue(
      fullOrder({ table_sessions: [session], service_session: station }),
    );
    let order: any = (await service.describeDetail(row())).order;
    expect(order.table).toEqual({ name: 'Mesa 4', zone: 'Terraza', session_id: 77 });
    expect(order.station).toBeNull();
    expect(order.attended_by).toEqual({ role: 'waiter', name: 'Ana Paz' });

    session.closed_at = AT;
    order = (await service.describeDetail(row())).order;
    expect(order.table.session_id).toBeNull();

    prisma.orders.findFirst.mockResolvedValue(fullOrder({ service_session: station }));
    order = (await service.describeDetail(row())).order;
    expect(order.table).toBeNull();
    expect(order.station).toBe('Silla 1');
    expect(order.attended_by).toEqual({ role: 'seller', name: 'Beto Gil' });
  });

  it('una entrega cancelada llega a su orden por la línea que se canceló a la vez', async () => {
    prisma.$queryRaw.mockResolvedValue([twin({ order_item_id: null, order_id: null })]);
    prisma.orders.findMany.mockResolvedValue([{ id: 12, order_number: 'POS-12' }]);
    const undelivered = row({
      movement_type: 'return',
      reason: 'Reversa entrega ítem orden — restock (frío)',
      from_location_id: null,
      to_location_id: 5,
    });
    const line = { id: 34, order_id: 12, product_id: 9, product_variant_id: null, cancelled_at: ms(20) };

    prisma.order_items.findMany.mockResolvedValue([line]);
    expect((await service.describeList([undelivered])).get(1)?.order_number).toBe('POS-12');

    // Dos líneas canceladas a la vez: no se adivina.
    prisma.order_items.findMany.mockResolvedValue([line, { ...line, id: 35, order_id: 13 }]);
    expect((await service.describeList([undelivered])).get(1)?.order_number).toBeNull();
  });

  it('la compra se abre solo con su permiso', async () => {
    prisma.inventory_cost_layers.findFirst.mockResolvedValue({
      purchase_orders: { id: 4, order_number: 'OC-4' },
    });
    const purchase = row({
      movement_type: 'stock_in',
      reason: 'Purchase order receipt',
      from_location_id: null,
      to_location_id: 5,
    });
    prisma.$queryRaw.mockResolvedValue([]);
    const detail = await service.describeDetail(purchase);
    expect(detail.order).toBeNull();
    expect(detail.document).toEqual({
      type: 'purchase_order',
      id: 4,
      number: 'OC-4',
      can_open: false,
    });
  });

  it('el saldo anterior no se infla cuando la salida se recortó a cero', async () => {
    prisma.$queryRaw.mockResolvedValue([twin({ quantity_change: -5 })]);
    prisma.inventory_valuation_snapshots.findFirst
      .mockResolvedValueOnce({ id: 10, location_id: 5, quantity_on_hand: 0 })
      .mockResolvedValueOnce({ quantity_on_hand: 2 });
    expect((await service.describeDetail(row({ quantity: 5 }))).balance).toEqual({
      before: 2,
      after: 0,
    });
  });
});
