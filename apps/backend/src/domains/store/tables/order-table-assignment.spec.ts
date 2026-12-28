import { Prisma } from '@prisma/client';
import { TableSessionsService } from './table-sessions.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';
import {
  planOrderTableAssignment,
  type OrderTableAssignmentSnapshot,
} from './order-table-assignment.policy';

/**
 * Hotfix «asignar mesa desde el detalle de la orden».
 * Política pura de dinero + escritura atómica de `assignOrderToTable`.
 */

const STORE_ID = 100;
const USER_ID = 42;
const ORDER_ID = 36638;

const baseSnapshot = (
  over: Partial<OrderTableAssignmentSnapshot> = {},
): OrderTableAssignmentSnapshot => ({
  state: 'processing',
  service_session_id: null,
  delivery_type: 'home_delivery',
  subtotal_amount: 50000,
  tax_amount: 0,
  discount_amount: 0,
  shipping_cost: 6000,
  tip_amount: null,
  grand_total: 56000,
  total_paid: 0,
  payment_form: '1',
  active_financial_split_id: null,
  payments: [],
  remaining_balance: 56000,
  dispatch_notes: [],
  payment_links: [],
  invoice_locked: false,
  ...over,
});

const ALL_PERMS = { can_remove_shipping: true };
const decide = (
  snapshot: OrderTableAssignmentSnapshot,
  options = ALL_PERMS,
) => planOrderTableAssignment(snapshot, options);

describe('planOrderTableAssignment (política de dinero)', () => {
  it('con envío y sin pagos: quita el envío y recalcula total y saldo con la fórmula única', () => {
    const plan = decide(baseSnapshot());
    expect(plan).toEqual({
      allowed: true,
      remove_shipping: true,
      clear_shipping_address: true,
      shipping_cost: 6000,
      current_grand_total: 56000,
      new_grand_total: 50000,
      new_remaining_balance: 50000,
    });
  });

  it('el descuento se conserva al quitar el envío', () => {
    const plan = decide(
      baseSnapshot({ discount_amount: 5000, grand_total: 51000 }),
    );
    expect(plan).toMatchObject({ allowed: true, new_grand_total: 45000 });
  });

  it('si la cabecera no cuadra con la fórmula, solo resta el envío (nunca mueve otro concepto)', () => {
    const plan = decide(baseSnapshot({ grand_total: 56500 }));
    expect(plan).toMatchObject({ allowed: true, new_grand_total: 50500 });
  });

  it('sin envío: no toca montos, solo método y mesa', () => {
    const plan = decide(
      baseSnapshot({ shipping_cost: 0, grand_total: 50000, delivery_type: 'pickup' }),
    );
    expect(plan).toMatchObject({
      allowed: true,
      remove_shipping: false,
      new_grand_total: 50000,
      new_remaining_balance: null,
    });
  });

  it('sin envío pero con pagos: permite, no toca montos y conserva la dirección', () => {
    const plan = decide(
      baseSnapshot({ shipping_cost: 0, grand_total: 50000, total_paid: 50000, remaining_balance: 0, payments: [{ state: 'succeeded' }] }),
    );
    expect(plan).toMatchObject({
      allowed: true,
      remove_shipping: false,
      clear_shipping_address: false,
    });
  });

  it.each([
    ['pago completo', { total_paid: 56000, remaining_balance: 0, payments: [{ state: 'succeeded' }] }, 'shipping_with_payments'],
    ['abono parcial', { total_paid: 10000, payments: [{ state: 'succeeded' }] }, 'partial_payment'],
    ['pago pendiente (pasarela)', { payments: [{ state: 'pending' }] }, 'pending_payment'],
    ['factura emitida', { invoice_locked: true }, 'shipping_with_invoice'],
    ['factura en borrador', { invoice_draft: true }, 'shipping_with_invoice'],
    ['cuentas divididas', { active_financial_split_id: 9 }, 'split'],
    ['crédito', { payment_form: '2' }, 'credit'],
    ['link de pago activo', { payment_links: [{ status: 'active' }] }, 'payment_link'],
  ])('con envío y %s: bloquea sin tocar montos', (_label, over, reason) => {
    const plan = decide(baseSnapshot(over as Partial<OrderTableAssignmentSnapshot>));
    expect(plan).toMatchObject({ allowed: false, reason, shipping_cost: 6000 });
  });

  it('saldo en 0 sin pagos (checkout sin contraentrega): sigue en 0, baja solo por delta', () => {
    const plan = decide(baseSnapshot({ remaining_balance: 0 }));
    expect(plan).toMatchObject({ allowed: true, new_grand_total: 50000, new_remaining_balance: 0 });
  });

  it('remisión confirmada (en ruta): bloquea aunque el envío sea $0', () => {
    expect(
      decide(baseSnapshot({ shipping_cost: 0, grand_total: 50000, dispatch_notes: [{ status: 'confirmed' }] })),
    ).toMatchObject({ allowed: false, reason: 'in_dispatch' });
  });

  it('links de pago vencidos o cancelados no bloquean', () => {
    expect(
      decide(baseSnapshot({ payment_links: [{ status: 'expired' }, { status: 'cancelled' }] })),
    ).toMatchObject({ allowed: true, remove_shipping: true });
  });

  it('pagos fallidos o cancelados no cuentan como actividad financiera', () => {
    const plan = decide(
      baseSnapshot({ payments: [{ state: 'failed' }, { state: 'cancelled' }] }),
    );
    expect(plan).toMatchObject({ allowed: true, remove_shipping: true });
  });

  it.each(['shipped', 'pending_delivery', 'delivered', 'finished', 'cancelled', 'refunded'])(
    'orden %s: rechaza',
    (state) => {
      expect(decide(baseSnapshot({ state }))).toMatchObject({
        allowed: false,
        reason: 'order_closed',
      });
    },
  );

  describe('MAJOR-1 · envío $0 con dinero en proceso o parcial', () => {
    const noShip = (over: Partial<OrderTableAssignmentSnapshot> = {}) =>
      baseSnapshot({ shipping_cost: 0, grand_total: 50000, remaining_balance: 50000, delivery_type: 'pickup', ...over });

    it.each([
      ['pago pendiente (comprobante/pasarela)', { payments: [{ state: 'pending' }] }, 'pending_payment', 'Tiene un pago pendiente'],
      ['pago autorizado sin capturar', { payments: [{ state: 'authorized' }] }, 'pending_payment', 'Tiene un pago pendiente'],
      ['link de pago activo', { payment_links: [{ status: 'active' }] }, 'payment_link', 'link de pago activo'],
      ['abono parcial', { total_paid: 20000, remaining_balance: 30000, payments: [{ state: 'succeeded' }] }, 'partial_payment', 'abono parcial'],
      ['pago reembolsado', { payments: [{ state: 'partially_refunded' }] }, 'refunded_payment', 'reembolsados'],
      ['venta a crédito', { payment_form: '2' }, 'credit', 'crédito'],
      ['cuenta por cobrar abierta', { open_receivable: true }, 'credit', 'cuenta por cobrar'],
      ['cuentas divididas', { active_financial_split_id: 3 }, 'split', 'cuentas divididas'],
    ])('envío $0 con %s: bloquea con mensaje claro', (_label, over, reason, text) => {
      const plan = decide(noShip(over as Partial<OrderTableAssignmentSnapshot>));
      expect(plan).toMatchObject({ allowed: false, reason });
      expect(plan.allowed === false && plan.message).toContain(text);
    });

    it('pagada pero con un pago pendiente adicional: bloquea (no hay doble cobro)', () => {
      expect(
        decide(noShip({ total_paid: 50000, remaining_balance: 0, payments: [{ state: 'succeeded' }, { state: 'pending' }] })),
      ).toMatchObject({ allowed: false, reason: 'pending_payment' });
    });

    it('saldo en 0 pero lo pagado no cubre el total: es abono parcial, bloquea', () => {
      expect(
        decide(noShip({ total_paid: 20000, remaining_balance: 0, payments: [{ state: 'succeeded' }] })),
      ).toMatchObject({ allowed: false, reason: 'partial_payment' });
    });

    it('totalmente pagada sin envío ni pendientes: permite sin tocar montos', () => {
      expect(
        decide(noShip({ total_paid: 50000, remaining_balance: 0, payments: [{ state: 'succeeded' }], payment_links: [{ status: 'paid' }] })),
      ).toMatchObject({ allowed: true, remove_shipping: false, new_grand_total: 50000, new_remaining_balance: null });
    });

    it('sin actividad financiera: permite', () => {
      expect(decide(noShip())).toMatchObject({ allowed: true, remove_shipping: false });
    });
  });

  describe('MAJOR-2 · remisión en borrador y pool de repartidores', () => {
    it.each([
      ['con envío', {}],
      ['con envío $0', { shipping_cost: 0, grand_total: 50000 }],
    ])('remisión en borrador %s: bloquea', (_label, over) => {
      const plan = decide(baseSnapshot({ ...over, dispatch_notes: [{ status: 'draft' }] }));
      expect(plan).toMatchObject({ allowed: false, reason: 'in_dispatch' });
      expect(plan.allowed === false && plan.message).toContain('borrador');
    });

    it('remisión anulada: no bloquea', () => {
      expect(decide(baseSnapshot({ dispatch_notes: [{ status: 'voided' }] }))).toMatchObject({ allowed: true });
    });

    it('orden publicada en el pool de repartidores: bloquea', () => {
      const plan = decide(baseSnapshot({ dispatch_pool_at: new Date('2026-12-20T10:00:00Z') }));
      expect(plan).toMatchObject({ allowed: false, reason: 'in_carrier_pool' });
      expect(plan.allowed === false && plan.message).toContain('pool');
    });

    it('orden reclamada por un repartidor: bloquea', () => {
      const plan = decide(baseSnapshot({ claimed_by_carrier_user_id: 77 }));
      expect(plan).toMatchObject({ allowed: false, reason: 'in_carrier_pool' });
      expect(plan.allowed === false && plan.message).toContain('repartidor');
    });
  });

  describe('MINOR-1 · quitar el envío exige store:orders:update', () => {
    it('con envío y sin el permiso: bloquea con el motivo', () => {
      const plan = decide(baseSnapshot(), { can_remove_shipping: false });
      expect(plan).toMatchObject({ allowed: false, reason: 'shipping_needs_permission' });
    });

    it('sin envío y sin el permiso: permite (no toca montos)', () => {
      expect(
        decide(baseSnapshot({ shipping_cost: 0, grand_total: 50000 }), { can_remove_shipping: false }),
      ).toMatchObject({ allowed: true, remove_shipping: false });
    });
  });

  it.each([
    ['con envío', {}],
    ['sin envío y pagada', { shipping_cost: 0, grand_total: 52000, total_paid: 52000, remaining_balance: 0, payments: [{ state: 'succeeded' }] }],
  ])('propina > 0 %s: bloquea (el cobro de mesa recalcularía sin ella)', (_label, over) => {
    expect(
      decide(baseSnapshot({ tip_amount: 2000, grand_total: 58000, ...over })),
    ).toMatchObject({ allowed: false, reason: 'tip' });
  });

  it('factura en borrador sin envío: permite (no hay monto que quitar)', () => {
    expect(
      decide(baseSnapshot({ shipping_cost: 0, grand_total: 50000, invoice_draft: true })),
    ).toMatchObject({ allowed: true, remove_shipping: false, clear_shipping_address: false });
  });

  it('orden de estación de servicio: rechaza', () => {
    expect(
      decide(baseSnapshot({ service_session_id: 5 })),
    ).toMatchObject({ allowed: false, reason: 'service_order' });
  });
});

describe('TableSessionsService.assignOrderToTable', () => {
  let service: TableSessionsService;
  let prismaMock: any;
  let push: jest.Mock;
  let emit: jest.Mock;
  let emitTicketUpdatedEvent: jest.Mock;
  let orderHistory: { record: jest.Mock };

  const orderRow = (over: Record<string, unknown> = {}) => ({
    id: ORDER_ID,
    state: 'processing',
    service_session_id: null,
    delivery_type: 'home_delivery',
    subtotal_amount: new Prisma.Decimal(50000),
    tax_amount: new Prisma.Decimal(0),
    discount_amount: new Prisma.Decimal(0),
    shipping_cost: new Prisma.Decimal(6000),
    tip_amount: null,
    grand_total: new Prisma.Decimal(56000),
    total_paid: new Prisma.Decimal(0),
    remaining_balance: new Prisma.Decimal(56000),
    payment_form: '1',
    active_financial_split_id: null,
    shipping_method_id: 3,
    shipping_rate_id: 8,
    shipping_address_id: 55,
    shipping_tax_amount: new Prisma.Decimal(958.4),
    shipping_tax_type: 'iva',
    shipping_tax_is_inclusive: true,
    dispatch_pool_at: null,
    claimed_by_carrier_user_id: null,
    shipping_method: { name: 'Domicilio' },
    ...over,
  });

  const table = (id: number, status = 'available') => ({
    id,
    name: `Mesa ${id}`,
    zone: null,
    status,
  });

  /** Arma la lectura en tx: primero el scope, luego el snapshot bajo lock. */
  const arrange = (opts: {
    order?: Record<string, unknown>;
    sessions?: Array<Record<string, unknown>>;
    target?: ReturnType<typeof table> | null;
    payments?: Array<{ state: string }>;
    invoice?: { id: number; status: string } | null;
    occupiedTarget?: boolean;
  } = {}) => {
    prismaMock.orders.findFirst
      .mockResolvedValueOnce({ id: ORDER_ID, store_id: STORE_ID })
      .mockResolvedValueOnce(orderRow(opts.order));
    prismaMock.table_sessions.findMany.mockResolvedValue(opts.sessions ?? []);
    prismaMock.payments.findMany.mockResolvedValue(opts.payments ?? []);
    prismaMock.invoices.findFirst.mockResolvedValue(opts.invoice ?? null);
    prismaMock.tables.findFirst.mockResolvedValue(
      opts.target === undefined ? table(39) : opts.target,
    );
    prismaMock.table_sessions.findFirst.mockResolvedValue(
      opts.occupiedTarget ? { id: 999 } : null,
    );
  };

  beforeEach(() => {
    prismaMock = {
      orders: { findFirst: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      payments: { findMany: jest.fn() },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      payment_links: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn() },
      accounts_receivable: { findFirst: jest.fn().mockResolvedValue(null) },
      tables: {
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(async ({ where }: any) => ({ id: where.id, name: `Mesa ${where.id}`, zone: null })),
      },
      table_sessions: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(async ({ data }: any) => ({
          id: 501,
          order_id: data.order_id,
          table_id: data.table_id,
          opened_at: new Date('2026-12-20T12:00:00Z'),
          opened_by: data.opened_by,
        })),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      kitchen_tickets: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        findMany: jest.fn().mockResolvedValue([{ id: 71 }, { id: 72 }]),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]),
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
    };

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
      permissions: ['store:table_sessions:update', 'store:orders:update'],
    } as any);

    push = jest.fn();
    emit = jest.fn();
    emitTicketUpdatedEvent = jest.fn().mockResolvedValue(undefined);
    orderHistory = { record: jest.fn().mockResolvedValue(null) };

    service = new TableSessionsService(
      prismaMock,
      { getById: jest.fn(), getActiveSession: jest.fn() } as any,
      { getStoreCurrency: jest.fn(), getSettings: jest.fn() } as any,
      {} as any,
      { push } as any,
      { emit } as any,
      {} as any,
      {} as any,
      { emitTicketUpdatedEvent } as any,
      {} as any,
      {} as any,
      orderHistory as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service, 'findOne')
      .mockImplementation(async (id: number) => ({ id, table_id: 39 }) as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const pushedTypes = () => push.mock.calls.map(([, evt]) => evt.type);

  it('mesa libre: toma el lock, abre sesión, ocupa la mesa, quita el envío y emite solo tras el commit', async () => {
    arrange();
    prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
      const result = await run(prismaMock);
      expect(push).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      return result;
    });

    const result = await service.assignOrderToTable({
      order_id: ORDER_ID,
      target_table_id: 39,
      expected_shipping_cost: 6000,
      expected_grand_total: 50000,
    });

    expect(result.mode).toBe('opened');
    // Lock del ciclo de vida antes de leer el snapshot.
    expect(prismaMock.$queryRaw).toHaveBeenCalled();
    expect(prismaMock.tables.updateMany).toHaveBeenCalledWith({
      where: { id: 39, store_id: STORE_ID, status: 'available' },
      data: expect.objectContaining({ status: 'occupied' }),
    });
    expect(prismaMock.table_sessions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: STORE_ID,
        table_id: 39,
        order_id: ORDER_ID,
        opened_by: USER_ID,
      }),
    });
    expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith({
      where: { order_id: ORDER_ID, store_id: STORE_ID },
      data: { table_id: 39 },
    });
    const data = prismaMock.orders.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      delivery_type: 'dine_in',
      shipping_method_id: null,
      shipping_rate_id: null,
      shipping_cost: 0,
      shipping_tax_amount: 0,
      grand_total: 50000,
      remaining_balance: 50000,
      shipping_address_id: null,
    });
    expect(orderHistory.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: STORE_ID,
        type: 'order_updated',
        payload: expect.objectContaining({ origin: 'table_assignment', mode: 'opened' }),
      }),
    );
    expect(pushedTypes()).toEqual(
      expect.arrayContaining(['session_opened', 'table_status_changed']),
    );
    expect(emitTicketUpdatedEvent).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith('order.shipping_assigned', {
      store_id: STORE_ID,
      order_id: ORDER_ID,
      shipping_method_id: null,
      delivery_type: 'dine_in',
    });
    // QUI-1458: lo que la orden ya traía se entrega como lo de cualquier mesa.
    expect(emit).toHaveBeenCalledWith('order.auto_delivery_requested', {
      store_id: STORE_ID,
      order_id: ORDER_ID,
      trigger: 'added',
      all_lines: true,
    });
  });

  it('mesa con sesión abierta de otra cuenta: rechaza sin escribir', async () => {
    arrange({ target: table(39, 'occupied') });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code });
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('mesa marcada disponible pero con una sesión abierta colgada: rechaza', async () => {
    arrange({ occupiedTarget: true });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code });
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('cambiar de mesa: traslada la sesión abierta, la anterior queda en limpieza y emite session_moved', async () => {
    arrange({
      order: { delivery_type: 'dine_in', shipping_cost: new Prisma.Decimal(0), grand_total: new Prisma.Decimal(50000), shipping_method_id: null, shipping_rate_id: null, shipping_address_id: null },
      sessions: [{ id: 300, table_id: 12, closed_at: null, guest_count: 4, table: { name: 'Mesa 12' } }],
    });
    // 1ª: ¿destino ocupado? no. 2ª: ¿queda otra cuenta en la mesa anterior? no.
    prismaMock.table_sessions.findFirst.mockResolvedValue(null);

    const result = await service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 });

    expect(result.mode).toBe('moved');
    expect(prismaMock.table_sessions.create).not.toHaveBeenCalled();
    expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
      where: { id: 300, store_id: STORE_ID, table_id: 12, closed_at: null },
      data: expect.objectContaining({ table_id: 39 }),
    });
    expect(prismaMock.tables.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 12 },
        data: expect.objectContaining({ status: 'cleaning' }),
      }),
    );
    // Ya era de mesa y sin envío: no se reescribe la orden.
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(orderHistory.record).toHaveBeenCalledTimes(1);
    expect(pushedTypes()).toEqual(
      expect.arrayContaining(['session_moved', 'table_status_changed']),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('reenvío a la misma mesa (doble clic): no-op idempotente', async () => {
    arrange({
      order: { delivery_type: 'dine_in', shipping_cost: new Prisma.Decimal(0), grand_total: new Prisma.Decimal(50000), shipping_method_id: null, shipping_rate_id: null, shipping_address_id: null },
      sessions: [{ id: 300, table_id: 39, closed_at: null, guest_count: 2, table: { name: 'Mesa 39' } }],
    });
    const result = await service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 });
    expect(result.mode).toBe('unchanged');
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(orderHistory.record).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('orden con envío y pagos: bloquea y no toca montos ni mesas', async () => {
    arrange({
      order: { total_paid: new Prisma.Decimal(56000), remaining_balance: new Prisma.Decimal(0) },
      payments: [{ state: 'succeeded' }],
    });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code,
    });
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('orden con envío y factura emitida: bloquea y no toca montos', async () => {
    arrange({ invoice: { id: 9, status: 'accepted' } });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code,
    });
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('orden ya pagada sin envío: asigna sin tocar montos y la mesa nace pagada', async () => {
    arrange({
      order: { delivery_type: 'pickup', shipping_cost: new Prisma.Decimal(0), grand_total: new Prisma.Decimal(50000), total_paid: new Prisma.Decimal(50000), remaining_balance: new Prisma.Decimal(0) },
      payments: [{ state: 'succeeded' }],
    });
    await service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 });
    const data = prismaMock.orders.update.mock.calls[0][0].data;
    expect(data).toEqual(
      expect.objectContaining({ delivery_type: 'dine_in', shipping_method_id: null }),
    );
    expect(data).not.toHaveProperty('grand_total');
    expect(data).not.toHaveProperty('shipping_cost');
    expect(data).not.toHaveProperty('remaining_balance');
    expect(data).not.toHaveProperty('shipping_address_id');
    expect(prismaMock.table_sessions.create.mock.calls[0][0].data.paid_at).toBeInstanceOf(Date);
  });

  it('orden cerrada: rechaza', async () => {
    arrange({ order: { state: 'finished' } });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_TABLE_REASSIGN_ORDER_STATE_001.code,
    });
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
  });

  describe('concurrencia', () => {
    it('el envío cambió desde la confirmación: 409 sin escribir', async () => {
      arrange({ order: { shipping_cost: new Prisma.Decimal(8000), grand_total: new Prisma.Decimal(58000) } });
      await expect(
        service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39, expected_shipping_cost: 6000 }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.SYS_CONFLICT_001.code });
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('otra persona tomó la mesa entre la lectura y el claim: 409', async () => {
      arrange();
      prismaMock.tables.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.SYS_CONFLICT_001.code });
      expect(prismaMock.table_sessions.create).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('un «Cambiar de mesa» concurrente movió la sesión: 409 sin liberar la mesa anterior', async () => {
      arrange({
        order: { delivery_type: 'dine_in', shipping_cost: new Prisma.Decimal(0), grand_total: new Prisma.Decimal(50000), shipping_method_id: null, shipping_rate_id: null, shipping_address_id: null },
        sessions: [{ id: 300, table_id: 12, closed_at: null, guest_count: 4, table: { name: 'Mesa 12' } }],
      });
      prismaMock.table_sessions.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.SYS_CONFLICT_001.code });
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    });

    it('carrera con el índice único de sesión abierta (P2002): 409 tipado y sin eventos', async () => {
      arrange();
      prismaMock.table_sessions.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }),
      );
      await expect(
        service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code });
      expect(push).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('conflicto de escritura (P2034): 409 reintentable', async () => {
      arrange();
      prismaMock.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('conflict', { code: 'P2034', clientVersion: 'test' }),
      );
      await expect(
        service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.SYS_CONFLICT_001.code });
    });
  });

  it('MINOR-2 · auditoría: guarda saldo, impuesto y tarifa del envío antes/después', async () => {
    arrange();
    await service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 });
    const changes = orderHistory.record.mock.calls[0][1].payload.changes;
    expect(changes).toEqual(
      expect.arrayContaining([
        { field: 'shipping_cost', from: 6000, to: 0 },
        { field: 'grand_total', from: 56000, to: 50000 },
        { field: 'remaining_balance', from: 56000, to: 50000 },
        { field: 'shipping_tax_amount', from: 958.4, to: 0 },
        { field: 'shipping_tax_type', from: 'iva', to: null },
        { field: 'shipping_tax_is_inclusive', from: true, to: null },
        { field: 'shipping_rate_id', from: 8, to: null },
      ]),
    );
  });

  it('MINOR-3 · el total cambió entre la vista previa y la confirmación: 409 sin escribir', async () => {
    arrange();
    await expect(
      service.assignOrderToTable({
        order_id: ORDER_ID,
        target_table_id: 39,
        expected_shipping_cost: 6000,
        expected_grand_total: 47000,
      }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.SYS_CONFLICT_001.code });
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('MINOR-1 · sin store:orders:update no quita el envío (y la vista previa lo dice)', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
      permissions: ['store:table_sessions:update'],
    } as any);
    arrange();
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code,
    });
    expect(prismaMock.orders.update).not.toHaveBeenCalled();

    prismaMock.orders.findFirst.mockReset().mockResolvedValueOnce(orderRow());
    const preview = await service.previewOrderTableAssignment(ORDER_ID);
    expect(preview.plan).toMatchObject({ allowed: false, reason: 'shipping_needs_permission' });
  });

  it('MAJOR-1 · envío $0 con pago pendiente: bloquea sin tocar mesas ni montos', async () => {
    arrange({
      order: { delivery_type: 'pickup', shipping_cost: new Prisma.Decimal(0), grand_total: new Prisma.Decimal(50000), remaining_balance: new Prisma.Decimal(50000), shipping_method_id: null, shipping_rate_id: null, shipping_address_id: null },
      payments: [{ state: 'pending' }],
    });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code,
      message: expect.stringContaining('pago pendiente'),
    });
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.table_sessions.create).not.toHaveBeenCalled();
  });

  it('MAJOR-2 · remisión en borrador o pool: bloquea en la escritura', async () => {
    arrange();
    prismaMock.dispatch_notes.findMany.mockResolvedValueOnce([{ status: 'draft' }]);
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code });

    arrange({ order: { dispatch_pool_at: new Date('2026-12-20T10:00:00Z') } });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code });
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
  });

  it('cartera abierta o factura en borrador se leen con el scope de la orden', async () => {
    arrange();
    prismaMock.accounts_receivable.findFirst.mockResolvedValueOnce({ id: 4 });
    await expect(
      service.assignOrderToTable({ order_id: ORDER_ID, target_table_id: 39 }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code });
    expect(prismaMock.accounts_receivable.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ store_id: STORE_ID, source_id: ORDER_ID }),
      }),
    );
    expect(prismaMock.invoices.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ order_id: ORDER_ID, status: 'draft' }),
      }),
    );
  });

  it('vista previa: devuelve la misma decisión que aplicará la escritura', async () => {
    prismaMock.orders.findFirst.mockResolvedValueOnce(orderRow());
    prismaMock.table_sessions.findMany.mockResolvedValue([]);
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.invoices.findFirst.mockResolvedValue(null);
    const preview = await service.previewOrderTableAssignment(ORDER_ID);
    expect(preview).toMatchObject({
      order_id: ORDER_ID,
      delivery_type: 'home_delivery',
      current_table: null,
      plan: { allowed: true, remove_shipping: true, new_grand_total: 50000 },
    });
  });
});
