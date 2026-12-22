import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { PaymentsService } from '../payments/payments.service';
import { TableSessionsService } from './table-sessions.service';

/**
 * QUI-1343 — como cajero, quiero que dos equipos no puedan cobrar la misma mesa
 * a la vez, para no cobrarle dos veces al cliente.
 *
 * Un mock solo prueba el orden de las llamadas. Aquí corren de verdad el bloqueo
 * de la orden y la lectura de los pagos, en conexiones distintas.
 */
describeDestructiveE2E('Cobro de una mesa contra Postgres real (QUI-1343)', () => {
  jest.setTimeout(60_000);
  const TOTAL = 100_000;
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let methodId: number;
  let sequence = 0;

  /** Lo que no es de este ticket (promos, cupón, propina, seriales) va fijo. */
  const payments: any = Object.assign(Object.create(PaymentsService.prototype), {
    assertPosTipPolicy: async () => undefined,
    calculatePosPromotionQuote: async () => ({ total_discount: 0 }),
    calculatePosCouponDiscount: async () => ({ discount_amount: 0 }),
    buildPosDiscountSplit: () => undefined,
    retaxMergedPosOrderItemsForTableClose: async () => ({
      tax_amount: 0,
      discount_amount_base: 0,
    }),
    orderHasSerializedItems: async () => false,
  });

  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const sessions = new TableSessionsService(
    prisma,
    {} as any,
    { getSettings: async () => ({}) } as any,
    notifications as any,
    { push: jest.fn() } as any,
    { emit: jest.fn() } as any,
    { assertSessionForSales: async () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    { settlePaidTableOrder: async () => undefined } as any,
    { record: async () => null } as any,
    {} as any,
    {} as any,
  );

  const asStaff = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Mesa abierta con una cuenta de $100.000. */
  async function openCheck() {
    sequence += 1;
    const table = await db.tables.create({
      data: {
        store_id: storeId,
        name: `Mesa ${run}-${sequence}`,
        public_token: `mesa-${run}-${sequence}`,
      },
    });
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `MT-${run}-${sequence}`,
        state: 'draft',
        subtotal_amount: TOTAL,
        grand_total: TOTAL,
        order_items: {
          create: [
            { product_name: 'Almuerzo', quantity: 1, unit_price: TOTAL, total_price: TOTAL },
          ],
        },
      },
    });
    const session = await db.table_sessions.create({
      data: { store_id: storeId, table_id: table.id, order_id: order.id, opened_by: userId },
    });
    return { orderId: order.id, sessionId: session.id };
  }

  const addPayment = (orderId: number, amount: number, state: 'pending' | 'succeeded') =>
    db.payments.create({
      data: { order_id: orderId, amount, state, store_payment_method_id: methodId },
    });

  /** El cobro de mesa real hasta el saldo, y su pago en la misma transacción. */
  const charge = (check: { orderId: number; sessionId: number }, expected = TOTAL) =>
    asStaff(() =>
      db.$transaction(
        async (tx) => {
          const applied = await payments.applyPosPaymentToTableSession(
            tx,
            { table_session_id: check.sessionId, expected_amount_due: expected },
            { id: userId },
            storeId,
          );
          await tx.payments.create({
            data: {
              order_id: check.orderId,
              amount: applied.tableBalanceDue ?? TOTAL,
              state: 'succeeded',
              store_payment_method_id: methodId,
            },
          });
        },
        { maxWait: 10_000, timeout: 20_000 },
      ),
    );

  const confirm = (check: { sessionId: number }, paymentId: number) =>
    asStaff(() => sessions.confirmPayment(check.sessionId, paymentId));

  const received = async (orderId: number) =>
    Number(
      (
        await db.payments.aggregate({
          where: { order_id: orderId, state: 'succeeded' },
          _sum: { amount: true },
        })
      )._sum.amount ?? 0,
    );

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: { name: `Mesa ${run}`, slug: `mesa-${run}`, email: `mesa-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: { name: `Mesa ${run}`, slug: `mesa-${run}`, organization_id: org.id },
    });
    storeId = store.id;
    const user = await db.users.create({
      data: {
        organization_id: org.id,
        email: `mesero-${run}@example.com`,
        username: `mesero-${run}`,
        password: 'x',
        first_name: 'Mesero',
        last_name: 'Prueba',
      },
    });
    userId = user.id;
    const system = await db.system_payment_methods.create({
      data: { name: `cash-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'internal' },
    });
    const method = await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: system.id, state: 'enabled' },
    });
    methodId = method.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('dos equipos cobran la misma mesa a la vez: entra un solo pago', async () => {
    for (let round = 0; round < 5; round++) {
      const check = await openCheck();
      const results = await Promise.allSettled([charge(check), charge(check)]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({ errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED' });
      expect(await received(check.orderId)).toBe(TOTAL);
    }
  });

  it('«Cobrar» y «Confirmar» a la vez: entra uno solo, gane quien gane', async () => {
    for (let round = 0; round < 8; round++) {
      const check = await openCheck();
      const pending = await addPayment(check.orderId, TOTAL, 'pending');
      const confirming = confirm(check, pending.id);
      await new Promise((resolve) => setTimeout(resolve, round * 4));
      const results = await Promise.allSettled([confirming, charge(check)]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({ errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED' });
      expect(await received(check.orderId)).toBe(TOTAL);
    }
  });

  it('dos pagos del comensal que juntos pasan del total: solo se confirma uno', async () => {
    const check = await openCheck();
    const first = await addPayment(check.orderId, 60_000, 'pending');
    const second = await addPayment(check.orderId, 60_000, 'pending');
    const results = await Promise.allSettled([confirm(check, first.id), confirm(check, second.id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await received(check.orderId)).toBe(60_000);
  });

  it('pantalla desactualizada: rechaza el total viejo y acepta el saldo', async () => {
    const check = await openCheck();
    const partial = await addPayment(check.orderId, 60_000, 'pending');
    await confirm(check, partial.id);
    await expect(charge(check, TOTAL)).rejects.toMatchObject({
      errorCode: 'POS_TABLE_BALANCE_CHANGED_001',
    });
    expect(await received(check.orderId)).toBe(60_000);
    await charge(check, 40_000);
    expect(await received(check.orderId)).toBe(TOTAL);
  });

  it('el detalle de la orden la tiene tomada para cobrar: la mesa no cobra ni confirma', async () => {
    const check = await openCheck();
    const pending = await addPayment(check.orderId, TOTAL, 'pending');
    await db.orders.update({
      where: { id: check.orderId },
      data: { state: 'processing', updated_at: new Date() },
    });
    const busy = { errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001' };
    await expect(charge(check)).rejects.toMatchObject(busy);
    await expect(confirm(check, pending.id)).rejects.toMatchObject(busy);
    expect(await received(check.orderId)).toBe(0);
  });
});
