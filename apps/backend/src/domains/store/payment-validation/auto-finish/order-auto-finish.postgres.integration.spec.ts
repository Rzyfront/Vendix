import { ErrorCodes } from '@common/errors/error-codes';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { AccountsReceivableService } from '../../accounts-receivable/accounts-receivable.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PaymentAssistantSettingsService } from '../services/payment-assistant-settings.service';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { OrderAutoFinishService } from './order-auto-finish.service';

const MINUTE = 60_000;

/**
 * QUI-1489 — como dueño, quiero que una orden se finalice sola cuando su pago quede
 * validado. Aquí corren de verdad validar, los bloqueos, el historial y «Finalizar».
 */
describeDestructiveE2E('Finalizar la orden al validar su pago contra Postgres real (QUI-1489)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let transferId: number;
  let sequence = 0;

  const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const audit = { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const stock = { commitOrderDelivery: jest.fn() };
  const none = undefined;
  const orderFlow = new OrderFlowService(
    prisma, events as any, { getSettings: async () => ({}) } as any,
    { assertSessionForSales: async () => undefined } as any, {} as any, {} as any, {} as any, stock as any, audit as any,
    none, none, none, none, none, none, new OrderHistoryService(prisma),
  );
  const tables = { projectOrderPaymentToTableSession: jest.fn().mockResolvedValue(null) };
  Object.assign(orderFlow, { resolveTableSessions: () => tables });
  const receivables = new AccountsReceivableService(
    prisma, events as any, { recordModuleCashMovement: async () => null } as any,
    { assertSessionForSales: async () => undefined } as any,
  );
  /** Otra instancia, como otro servidor o el mismo después de reiniciar. */
  const server = () => new OrderAutoFinishService(prisma, orderFlow, notifications as any);
  const actions = new PaymentValidationActionsService(
    prisma, orderFlow, {} as any, new PaymentMatchingService(prisma), audit as any, none, events as any, server(),
  );
  const settings = new PaymentAssistantSettingsService(
    prisma, {} as any, audit as any, { get: () => undefined } as any,
    new PaymentDisclaimerService(prisma, audit as any, notifications as any),
    { isGranted: async () => false, planNamesWith: async () => [] } as any,
  );

  const asOwner = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, user_id: userId, is_super_admin: false, is_owner: true, permissions: [] } as never,
      fn,
    );
  const turn = (on: boolean) => asOwner(() => settings.update({ auto_finish_orders: on } as any));
  const validate = (ref: string) => asOwner(() => actions.validate(ref));
  const paid = (ref: string) => asOwner(() => server().attemptByPayment(storeId, ref));
  const later = () => server().sweep(new Date(Date.now() + 10 * MINUTE));
  const note = (orderId: number) => db.payment_order_finishes.findFirst({ where: { order_id: orderId } });
  const stateOf = async (id: number) => (await db.orders.findUniqueOrThrow({ where: { id } })).state;
  const closings = (orderId: number) =>
    db.order_events.findMany({ where: { order_id: orderId, event_type: 'state_changed', to_state: 'finished' } });

  /** Una venta pagada por transferencia; `collected` = ya cobrada, falta verificarla. */
  async function sale(opts: { channel?: 'pos' | 'ecommerce'; transfers?: number; collected?: boolean; owed?: number } = {}) {
    sequence += 1;
    const { channel = 'pos', transfers = 1, collected = false, owed = 0 } = opts;
    const amount = 100_000 + sequence * 1_000;
    const total = amount * transfers + owed;
    const before = new Date(Date.now() - 5 * MINUTE);
    const order = await db.orders.create({
      data: {
        store_id: storeId, order_number: `AF-${run}-${sequence}`, channel,
        state: collected ? 'processing' : 'pending_payment',
        delivery_type: channel === 'pos' ? 'direct_delivery' : 'pickup',
        subtotal_amount: total, grand_total: total,
        total_paid: collected ? total - owed : 0, remaining_balance: collected ? owed : total,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: total, total_price: total }] },
        payments: {
          create: Array.from({ length: transfers }, () => ({
            amount, state: collected ? ('succeeded' as const) : ('pending' as const), store_payment_method_id: transferId,
            created_at: before, updated_at: before, ...(collected ? { paid_at: before } : {}),
          })),
        },
      },
      include: { payments: { orderBy: { id: 'asc' } } },
    });
    return { orderId: order.id, refs: order.payments.map((p) => `order_payment:${p.id}`), ref: `order_payment:${order.payments[0].id}` };
  }
  /** Una venta a crédito sin abonos, con su cuenta por cobrar. */
  async function creditSale(opts: { state?: 'created' | 'pending_payment'; delivery_type?: 'direct_delivery' | 'pickup' } = {}) {
    sequence += 1;
    const { state = 'pending_payment', delivery_type = 'direct_delivery' } = opts;
    const total = 100_000;
    const order = await db.orders.create({
      data: {
        store_id: storeId, customer_id: userId, order_number: `AF-${run}-${sequence}`, channel: 'pos', state, delivery_type,
        payment_form: '2', subtotal_amount: total, grand_total: total, total_paid: 0, remaining_balance: total,
        order_items: { create: [{ product_name: 'Camisa', quantity: 1, unit_price: total, total_price: total }] },
      },
    });
    const ar = await db.accounts_receivable.create({
      data: {
        store_id: storeId, organization_id: organizationId, customer_id: userId, source_type: 'credit_sale', source_id: order.id,
        original_amount: total, balance: total, issue_date: new Date(), due_date: new Date(Date.now() + 30 * 24 * 60 * MINUTE),
      },
    });
    return { orderId: order.id, arId: ar.id };
  }
  /** Un abono por transferencia registrado en Cuentas por cobrar. */
  const abono = async (arId: number, amount: number) => {
    const { payment } = await asOwner(() =>
      receivables.registerPayment(arId, { amount, payment_method: 'bank_transfer' } as any, userId),
    );
    return `ar_payment:${payment.id}`;
  };
  const deliver = (orderId: number) =>
    db.order_items.updateMany({ where: { order_id: orderId }, data: { delivered_at: new Date() } });

  beforeAll(async () => {
    assertDisposableDatabase();
    const started_at = new Date(Date.now() - 60 * MINUTE);
    await db.transfer_verification_rollout.upsert({ where: { id: 1 }, create: { id: 1, started_at }, update: { started_at } });
    const org = await db.organizations.create({
      data: { name: `Finish ${run}`, slug: `finish-${run}`, email: `finish-${run}@example.com` },
    });
    organizationId = org.id;
    storeId = (
      await db.stores.create({ data: { name: `Finish ${run}`, slug: `finish-${run}`, organization_id: org.id, industries: ['retail'] } })
    ).id;
    userId = (
      await db.users.create({
        data: {
          organization_id: org.id, email: `finish-${run}@example.com`, username: `finish-${run}`, password: 'x',
          first_name: 'Dueño', last_name: 'Prueba',
        },
      })
    ).id;
    const system = await db.system_payment_methods.create({
      data: { name: `transfer-af-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal' },
    });
    transferId = (
      await db.store_payment_methods.create({ data: { store_id: storeId, system_payment_method_id: system.id, state: 'enabled' } })
    ).id;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    stock.commitOrderDelivery.mockResolvedValue({ committedItemCount: 0, totalCost: 0 });
    await turn(true);
  });

  afterAll(async () => {
    await db.transfer_verification_rollout.deleteMany({ where: { id: 1 } });
    await prisma.$disconnect();
  });

  it('venta entregada: se finaliza una sola vez aunque el aviso llegue dos veces a dos servidores', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    expect(await stateOf(orderId)).toBe('processing');
    const outcomes = await Promise.all([paid(ref), paid(ref), later()]);
    expect(await stateOf(orderId)).toBe('finished');
    expect(outcomes.filter((o) => o === 'finished' || o === 1)).toHaveLength(1);
    expect(await paid(ref)).toBe('skipped');
    const history = await closings(orderId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      actor_user_id: userId,
      payload: expect.objectContaining({ auto_finished_by: 'payment_validated', validated_by: 'manual', payment_ref: ref }),
    });
    expect(await note(orderId)).toMatchObject({ status: 'finished', locked_until: null });
  });

  it('a mano y sola en el mismo instante es un solo cierre', async () => {
    for (let round = 0; round < 5; round++) {
      const { orderId, ref } = await sale();
      await validate(ref);
      await Promise.allSettled([paid(ref), asOwner(() => orderFlow.confirmDelivery(orderId))]);
      expect(await stateOf(orderId)).toBe('finished');
      expect(await closings(orderId)).toHaveLength(1);
      expect((await note(orderId))?.status).not.toBe('waiting');
    }
  });

  it('si se finaliza mientras la entrega automática termina, no vuelve a «Entregada»', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    await deliver(orderId);
    events.emit.mockClear();
    // La entrega ya leyó la orden en proceso; el cierre termina antes de que ella escriba.
    let closed: string | undefined;
    stock.commitOrderDelivery.mockImplementationOnce(async () => {
      closed = await paid(ref);
      return { committedItemCount: 0, totalCost: 0 };
    });
    const sync = await asOwner(() => orderFlow.syncOrderDeliveryFromItems(orderId, 'advance'));
    expect(closed).toBe('finished');
    expect(sync).toMatchObject({ transitioned: false, previousState: 'finished' });
    expect(await stateOf(orderId)).toBe('finished');
    expect(await closings(orderId)).toHaveLength(1);
    expect(await db.order_events.count({ where: { order_id: orderId, to_state: 'delivered' } })).toBe(0);
    expect(events.emit).not.toHaveBeenCalledWith('order.status_changed', expect.objectContaining({ new_state: 'delivered' }));
  });

  it('la entrega automática sola sigue pasando la orden a «Entregada»', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    await deliver(orderId);
    const sync = await asOwner(() => orderFlow.syncOrderDeliveryFromItems(orderId, 'advance'));
    expect(sync.transitioned).toBe(true);
    expect(await stateOf(orderId)).toBe('delivered');
    expect(await paid(ref)).toBe('finished');
  });

  it.each([
    ['shipped', 'waiting', 'waiting'],
    ['cancelled', 'closed', 'cancelled'],
  ] as const)('si la orden pasa a %s justo antes del cierre, no se da por fallida ni avisa', async (state, outcome, status) => {
    const { orderId, ref } = await sale();
    await validate(ref);
    const confirm = orderFlow.confirmDelivery.bind(orderFlow);
    const spy = jest.spyOn(orderFlow, 'confirmDelivery').mockImplementationOnce(async (...args) => {
      await db.orders.update({ where: { id: orderId }, data: { state } });
      return confirm(...args);
    });
    try {
      expect(await paid(ref)).toBe(outcome);
    } finally {
      spy.mockRestore();
    }
    expect((await note(orderId))?.status).toBe(status);
    expect(await stateOf(orderId)).toBe(state);
    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
    if (state === 'shipped') {
      await db.orders.update({ where: { id: orderId }, data: { state: 'delivered' } });
      await later();
      expect(await stateOf(orderId)).toBe('finished');
    }
  });

  it('sin entregar espera y dice por qué; al entregar se finaliza, aunque el servidor se haya reiniciado', async () => {
    const { orderId, ref } = await sale({ channel: 'ecommerce' });
    await validate(ref);
    expect(await paid(ref)).toBe('waiting');
    expect(await asOwner(() => server().statusOf(orderId))).toEqual({
      status: 'waiting', message: 'Pago validado · Falta entregar',
    });
    await deliver(orderId);
    // El servidor se cayó en pleno intento: la fila quedó tomada y ya venció.
    await db.payment_order_finishes.updateMany({
      where: { order_id: orderId }, data: { locked_until: new Date(Date.now() - MINUTE) },
    });
    await later();
    expect(await stateOf(orderId)).toBe('finished');
    expect(await asOwner(() => server().statusOf(orderId))).toBeNull();
  });

  it('con dos transferencias espera la última; con saldo, el pago completo', async () => {
    const split = await sale({ transfers: 2, collected: true });
    await validate(split.refs[0]);
    expect(await paid(split.refs[0])).toBe('waiting');
    expect((await note(split.orderId))?.last_error).toBe('verification');
    await validate(split.refs[1]);
    expect(await paid(split.refs[1])).toBe('finished');

    const deposit = await sale({ collected: true, owed: 40_000 });
    await validate(deposit.ref);
    expect(await paid(deposit.ref)).toBe('waiting');
    expect((await note(deposit.orderId))?.last_error).toBe('payment');
    expect(await stateOf(deposit.orderId)).toBe('processing');
  });

  it.each(['created', 'pending_payment'] as const)(
    'crédito en %s pagado desde Cuentas por cobrar: espera el saldo y se finaliza una vez con el último abono',
    async (state) => {
      const { orderId, arId } = await creditSale({ state });
      const first = await abono(arId, 40_000);
      await validate(first);
      expect(await paid(first)).toBe('waiting');
      expect((await note(orderId))?.last_error).toBe('payment');

      const last = await abono(arId, 60_000);
      expect(await paid(first)).toBe('waiting');
      expect((await note(orderId))?.last_error).toBe('verification');
      await validate(last);
      const outcomes = await Promise.all([paid(last), paid(last)]);
      expect(outcomes.filter((o) => o === 'finished')).toHaveLength(1);
      expect(await stateOf(orderId)).toBe('finished');
      expect(tables.projectOrderPaymentToTableSession).toHaveBeenCalledWith(orderId, null);
      const history = await closings(orderId);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        from_state: state, payload: expect.objectContaining({ auto_finished_by: 'payment_validated', payment_ref: last }),
      });
      expect(Number((await db.orders.findUniqueOrThrow({ where: { id: orderId } })).total_paid)).toBe(100_000);
    },
  );

  it('crédito saldado sin entregar: dice «Falta entregar» y se finaliza al entregarlo', async () => {
    const { orderId, arId } = await creditSale({ delivery_type: 'pickup' });
    const ref = await abono(arId, 100_000);
    await validate(ref);
    expect(await paid(ref)).toBe('waiting');
    expect(await asOwner(() => server().statusOf(orderId))).toEqual({
      status: 'waiting', message: 'Pago validado · Falta entregar',
    });
    await deliver(orderId);
    await later();
    expect(await stateOf(orderId)).toBe('finished');
  });

  it('la revisión de cada minuto no se adelanta a quien acaba de validar', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    await server().sweep();
    expect(await stateOf(orderId)).toBe('processing');
    expect(await paid(ref)).toBe('finished');
  });

  it('apagada no anota nada, encenderla no toca lo anterior y apagarla suelta lo que esperaba', async () => {
    await turn(false);
    const old = await sale();
    await validate(old.ref);
    expect(await note(old.orderId)).toBeNull();
    await turn(true);
    await later();
    expect(await stateOf(old.orderId)).toBe('processing');

    const waiting = await sale({ channel: 'ecommerce' });
    await validate(waiting.ref);
    await turn(false);
    await turn(true);
    await deliver(waiting.orderId);
    await later();
    expect(await stateOf(waiting.orderId)).toBe('processing');
    expect((await note(waiting.orderId))?.status).toBe('cancelled');
  });

  it('si no se puede finalizar, el pago sigue validado, la orden abierta y se avisa una vez', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    stock.commitOrderDelivery.mockRejectedValue(new VendixHttpException(ErrorCodes.INV_STOCK_002));
    expect(await paid(ref)).toBe('failed');
    await later();
    expect(await stateOf(orderId)).toBe('processing');
    expect((await db.payments.findFirstOrThrow({ where: { order_id: orderId } })).state).toBe('succeeded');
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(await asOwner(() => server().statusOf(orderId))).toMatchObject({ status: 'failed' });
    await turn(false);
    expect(await asOwner(() => server().statusOf(orderId))).toBeNull();
  });

  it('un fallo pasajero se reintenta solo y sin avisar', async () => {
    const { orderId, ref } = await sale();
    await validate(ref);
    stock.commitOrderDelivery.mockRejectedValueOnce(new Error('conexión perdida'));
    expect(await paid(ref)).toBe('waiting');
    expect(await stateOf(orderId)).toBe('processing');
    await later();
    expect(await stateOf(orderId)).toBe('finished');
    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
  });
});
