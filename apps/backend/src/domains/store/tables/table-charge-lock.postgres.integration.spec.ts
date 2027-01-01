import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { POS_SALE_COMPLETED_EVENT } from '../invoicing/pos/pos-sale-completed.event';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { PaymentMatchingService } from '../payment-validation/services/payment-matching.service';
import { paymentSourceSql } from '../payment-validation/services/payment-source.sql';
import { PaymentsService } from '../payments/payments.service';
import { WebhookHandlerService } from '../payments/services/webhook-handler.service';
import { resolvePaymentReceivedSaleFields } from '../payments/utils/payment-sale-share.util';
import { syncOrderBalanceFromPayments } from '../payments/utils/order-balance-sync.util';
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
  let wompiMethodId: number;
  let transferMethodId: number;
  let sequence = 0;

  /** Lo que no es de este ticket (promos, cupón, propina, seriales) va fijo. */
  const payments: any = Object.assign(Object.create(PaymentsService.prototype), {
    assertPosTipPolicy: async () => undefined,
    calculatePosPromotionQuote: async () => ({ total_discount: 0 }),
    calculatePosCouponDiscount: async () => ({ discount_amount: 0 }),
    buildPosDiscountSplit: () => ({ promotionTotal: 0, promotionByLine: null, couponTotal: 0 }),
    retaxMergedPosOrderItemsForTableClose: async () => ({
      tax_amount: 0,
      discount_amount_base: 0,
    }),
    orderHasSerializedItems: async () => false,
  });

  let settings: Record<string, unknown> = {};
  const sessionEvents = { emit: jest.fn() };
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
  const sessions = new TableSessionsService(
    prisma,
    {} as any,
    { getSettings: async () => settings } as any,
    notifications as any,
    { push: jest.fn() } as any,
    sessionEvents as any,
    { assertSessionForSales: async () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    { settlePaidTableOrder: async () => undefined } as any,
    { record: async () => null } as any,
    {} as any,
    {} as any,
  );

  const webhookEvents = { emit: jest.fn() };
  const webhook = new WebhookHandlerService(
    prisma,
    webhookEvents as any,
    { runInStoreContext: (_storeId: number, fn: () => Promise<unknown>) => asStaff(fn) } as any,
    {} as any,
    {} as any,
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
        roles: ['owner'],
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

  /** El comensal paga en línea y Wompi lo aprueba; devuelve el pago guardado. */
  const payOnline = async (orderId: number, amount: number, tag: string) => {
    const reference = `vendix_${storeId}_${orderId}_${tag}`;
    const { id } = await db.payments.create({
      data: {
        order_id: orderId, amount, state: 'pending',
        store_payment_method_id: wompiMethodId, gateway_reference: reference,
      },
    });
    webhookEvents.emit.mockClear();
    await webhook.applyWompiTransaction({
      id: `w-${run}-${tag}`, status: 'APPROVED', reference, amount_in_cents: amount * 100,
    }, storeId);
    return db.payments.findUniqueOrThrow({ where: { id } });
  };

  const saleEntries = (): any[] =>
    webhookEvents.emit.mock.calls.filter(([name]) => name === 'payment.received').map(([, sale]) => sale);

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
    const transferSystem = await db.system_payment_methods.create({
      data: { name: `transfer-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal' },
    });
    transferMethodId = (await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: transferSystem.id, state: 'enabled' },
    })).id;
    const wompiSystem = await db.system_payment_methods.create({
      data: { name: `wompi-${run}`, display_name: 'Wompi', type: 'wompi', provider: 'wompi' },
    });
    wompiMethodId = (await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: wompiSystem.id, state: 'enabled' },
    })).id;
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

  it('QUI-1351: «Cobrar» salda la cuenta y anula solo el pago que el comensal dejó por confirmar', async () => {
    const check = await openCheck();
    const diner = await addPayment(check.orderId, TOTAL, 'pending');
    await db.payments.update({
      where: { id: diner.id },
      data: { gateway_response: { table_session_id: check.sessionId } },
    });
    const other = await addPayment(check.orderId, TOTAL, 'pending');
    await charge(check);
    const paid = await db.payments.findFirstOrThrow({
      where: { order_id: check.orderId, state: 'succeeded' },
    });
    await asStaff(() => sessions.projectOrderPaymentToTableSession(check.orderId, paid.id));

    const state = async (id: number) => (await db.payments.findUniqueOrThrow({ where: { id } })).state;
    expect(await state(diner.id)).toBe('cancelled');
    expect(await state(other.id)).toBe('pending');
    expect(await received(check.orderId)).toBe(TOTAL);
    await expect(confirm(check, diner.id)).rejects.toMatchObject({
      errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED',
    });
  });

  describe('QUI-1488: con «Esperar la confirmación»', () => {
    const none = {} as any;
    const orderFlow = new OrderFlowService(
      prisma, { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      { getSettings: async () => ({}) } as any, none, none, none,
      { computeEta: () => ({ readyAt: null, deliveredAt: null }) } as any, none,
      { logCustom: async () => undefined } as any,
    );
    const awaitingError = { errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' };
    const isAwaiting = async (check: { sessionId: number }) =>
      (await asStaff(() => sessions.findOne(check.sessionId))).order?.awaiting_transfer;
    /** El cobro por transferencia que queda esperando al banco. */
    const chargeAndWait = (check: { orderId: number; sessionId: number }) =>
      asStaff(() =>
        db.$transaction(
          async (tx) => {
            await payments.applyPosPaymentToTableSession(
              tx, { table_session_id: check.sessionId, expected_amount_due: TOTAL }, { id: userId }, storeId,
            );
            await tx.orders.update({ where: { id: check.orderId }, data: { state: 'pending_payment' } });
            return tx.payments.create({
              data: {
                order_id: check.orderId, amount: TOTAL, state: 'pending', store_payment_method_id: transferMethodId,
                gateway_response: { metadata: { awaiting_bank: true } },
              },
            });
          },
          { maxWait: 10_000, timeout: 20_000 },
        ),
      );
    const verify = (check: { orderId: number }, paymentId: number) =>
      asStaff(() =>
        orderFlow.confirmPayment(check.orderId, {
          source: 'job', paymentId, manualValidation: true, automatic: { guard: async () => undefined },
        }),
      );

    it('dos equipos cobran a la vez: queda una sola transferencia por verificar', async () => {
      for (let round = 0; round < 5; round++) {
        const check = await openCheck();
        const results = await Promise.allSettled([chargeAndWait(check), chargeAndWait(check)]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject(awaitingError);
        expect(await db.payments.count({ where: { order_id: check.orderId } })).toBe(1);
      }
    });

    it('mientras espera no entra efectivo ni otro pago del comensal; al verificarla queda pagada una vez', async () => {
      const check = await openCheck();
      const diner = await addPayment(check.orderId, TOTAL, 'pending');
      const transfer = await chargeAndWait(check);
      await expect(charge(check)).rejects.toMatchObject(awaitingError);
      await expect(confirm(check, diner.id)).rejects.toMatchObject(awaitingError);
      expect(await isAwaiting(check)).toBe(true);
      expect(await received(check.orderId)).toBe(0);

      await db.payments.update({ where: { id: diner.id }, data: { state: 'cancelled' } });
      await verify(check, transfer.id);
      expect(await received(check.orderId)).toBe(TOTAL);
      expect(await isAwaiting(check)).toBe(false);
      await expect(charge(check)).rejects.toMatchObject({ errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED' });
    });

    it('si Pagos la rechaza, la mesa se cobra otra vez y la rechazada queda anulada', async () => {
      const check = await openCheck();
      const lost = await chargeAndWait(check);
      await asStaff(() => orderFlow.rejectManualPayment(check.orderId, lost.id, 'No aparece en el banco'));
      expect(await isAwaiting(check)).toBe(false);
      const next = await chargeAndWait(check);
      expect((await db.payments.findUniqueOrThrow({ where: { id: lost.id } })).state).toBe('cancelled');
      await verify(check, next.id);
      expect(await received(check.orderId)).toBe(TOTAL);
    });

    it('QUI-1519: «Cobrar» con un aviso también espera al banco; el rechazado no respalda nada', async () => {
      const check = await openCheck();
      const report = (metadata: object) =>
        db.payments.create({
          data: {
            order_id: check.orderId, amount: 40_000, state: 'pending', store_payment_method_id: transferMethodId,
            gateway_response: {
              table_session_id: check.sessionId, metadata,
              reported_payment: { source: 'staff', by_user_id: userId, by_name: 'M', at: new Date().toISOString() },
            } as Prisma.InputJsonObject,
          },
        });
      const open = await report({});
      const rejected = await report({ bank_rejected_at: new Date().toISOString() });
      const applied: any = await asStaff(() =>
        db.$transaction((tx) => payments.applyPosPaymentToTableSession(
          tx, { table_session_id: check.sessionId, expected_amount_due: TOTAL }, { id: userId }, storeId,
        )),
      );
      expect(applied.tableHasDinerPayment).toBe(false);
      expect(applied.reportedPayments.map((payment: { id: number }) => payment.id)).toEqual([open.id]);
      expect((await db.payments.findUniqueOrThrow({ where: { id: rejected.id } })).state).toBe('cancelled');
    });

    describe('el comensal pagó con el QR y el mesero toca «Confirmar»', () => {
      beforeEach(() => {
        settings = { transfer_verification: { on_charge: 'wait' } };
        sessionEvents.emit.mockClear();
        (orderFlow as any).resolveTableSessions = () => sessions;
      });
      afterEach(() => {
        settings = {};
      });
      /** La transferencia que el comensal registró desde su celular. */
      const dinerTransfer = (check: { orderId: number; sessionId: number }, amount = TOTAL) =>
        db.payments.create({
          data: {
            order_id: check.orderId, amount, state: 'pending', store_payment_method_id: transferMethodId,
            gateway_response: { table_session_id: check.sessionId, suggested_tip: 0 },
          },
        });
      const listed = (paymentId: number) =>
        asStaff(() => new PaymentMatchingService(prisma).loadMatchablePayment(`order_payment:${paymentId}`));
      const orderOf = (id: number) => db.orders.findUniqueOrThrow({ where: { id } });
      const sales = () => sessionEvents.emit.mock.calls.filter(([name]) => name === 'payment.received');
      const waiting = { state: 'pending', awaiting_transfer: true };

      it('no se cobra ni se cierra hasta verificarla en Pagos; al verificarla queda pagada una sola vez', async () => {
        const check = await openCheck();
        const transfer = await dinerTransfer(check);
        // Antes de «Confirmar» no se verifica en Pagos, como hoy.
        expect((await listed(transfer.id)).pending_basis).toBe(false);

        const both = await Promise.all([confirm(check, transfer.id), confirm(check, transfer.id)]);
        for (const result of both) expect(result).toMatchObject({ ...waiting, payment_id: transfer.id });
        expect(await received(check.orderId)).toBe(0);
        expect((await orderOf(check.orderId)).state).toBe('draft');
        expect((await db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } })).paid_at).toBeNull();
        expect(sales()).toHaveLength(0);
        expect(sessionEvents.emit.mock.calls.filter(([name]) => name === 'payment.awaiting_transfer')).toHaveLength(1);
        expect(await isAwaiting(check)).toBe(true);
        await expect(charge(check)).rejects.toMatchObject(awaitingError);
        expect(await listed(transfer.id)).toMatchObject({ pending_basis: true, awaiting_bank: true, at_table: true });
        const [row] = await db.$queryRaw<Array<{ validation_state: string }>>(
          Prisma.sql`${paymentSourceSql(storeId)} SELECT u.validation_state FROM u
            WHERE u.source_type = 'order_payment' AND u.source_id = ${transfer.id}`,
        );
        expect(row.validation_state).toBe('pending');

        await verify(check, transfer.id);
        expect(await received(check.orderId)).toBe(TOTAL);
        expect((await db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } })).paid_at).not.toBeNull();
        expect(sales()).toEqual([[
          'payment.received', expect.objectContaining({ payment_id: transfer.id, amount: TOTAL, bank_verified: true }),
        ]]);
        // Sigue siendo del mesero que la confirmó en la mesa.
        expect((await db.payments.findUniqueOrThrow({ where: { id: transfer.id } })).collected_by_user_id).toBe(userId);
        expect(await verify(check, transfer.id)).toMatchObject({ payment_confirmation_applied: false });
        expect(await received(check.orderId)).toBe(TOTAL);
      });

      it('si el asistente no la acepta, nada cambia', async () => {
        const check = await openCheck();
        const transfer = await dinerTransfer(check);
        await confirm(check, transfer.id);
        await expect(asStaff(() => orderFlow.confirmPayment(check.orderId, {
          source: 'job', paymentId: transfer.id, manualValidation: true,
          automatic: { guard: async () => { throw new Error('ambiguo'); } },
        }))).rejects.toThrow('ambiguo');
        expect(await received(check.orderId)).toBe(0);
        expect(await isAwaiting(check)).toBe(true);
      });

      it('cada comensal paga su parte: las dos esperan, no caben tres y la mesa queda pagada con la última', async () => {
        const check = await openCheck();
        const first = await dinerTransfer(check, 60_000);
        const second = await dinerTransfer(check, 40_000);
        const third = await dinerTransfer(check, 40_000);
        await confirm(check, first.id);
        await confirm(check, second.id);
        await expect(confirm(check, third.id)).rejects.toMatchObject(awaitingError);

        await verify(check, first.id);
        expect(await received(check.orderId)).toBe(60_000);
        expect((await db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } })).paid_at).toBeNull();
        await verify(check, second.id);
        expect(await received(check.orderId)).toBe(TOTAL);
        expect((await db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } })).paid_at).not.toBeNull();
      });

      it('«Registrar Pago» en el detalle de la orden no cobra lo que ya espera al banco', async () => {
        const check = await openCheck();
        await db.orders.update({ where: { id: check.orderId }, data: { delivery_type: 'dine_in' } });
        const parts = [await dinerTransfer(check, 60_000), await dinerTransfer(check, 40_000)];
        for (const part of parts) await confirm(check, part.id);

        (orderFlow as any).sessionsService = { assertSessionForSales: async () => undefined };
        const payFromDetail = (store_payment_method_id: number) =>
          asStaff(() => orderFlow.payOrder(check.orderId, {
            store_payment_method_id, payment_type: 'direct', amount_received: TOTAL,
          } as any));
        await expect(payFromDetail(methodId)).rejects.toMatchObject(awaitingError);
        await expect(payFromDetail(transferMethodId)).rejects.toMatchObject(awaitingError);

        expect((await orderOf(check.orderId)).state).toBe('draft');
        const rows = await db.payments.findMany({ where: { order_id: check.orderId }, orderBy: { id: 'asc' } });
        expect(rows.map((row) => [row.id, row.state, Number(row.amount)])).toEqual([
          [parts[0].id, 'pending', 60_000], [parts[1].id, 'pending', 40_000],
        ]);
        for (const part of parts) await verify(check, part.id);
        expect(await received(check.orderId)).toBe(TOTAL);
      });

      describe('«Registrar Pago» con la transferencia del comensal sin confirmar', () => {
        beforeEach(() => {
          (orderFlow as any).sessionsService = { assertSessionForSales: async () => undefined };
          (orderFlow as any).settingsService = { getSettings: async () => settings };
        });
        afterEach(() => {
          (orderFlow as any).settingsService = { getSettings: async () => ({}) };
        });
        const register = (orderId: number) =>
          asStaff(() => orderFlow.payOrder(orderId, {
            store_payment_method_id: transferMethodId, payment_type: 'direct', payment_reference: 'REF-1',
          } as any));

        it('queda esperando al banco y se cobra una sola vez al verificarla', async () => {
          const check = await openCheck();
          await db.orders.update({ where: { id: check.orderId }, data: { delivery_type: 'dine_in' } });
          const transfer = await dinerTransfer(check);
          expect(await register(check.orderId)).toMatchObject({
            awaiting_transfer: true, payment: { id: transfer.id },
          });
          expect(await received(check.orderId)).toBe(0);
          expect(await isAwaiting(check)).toBe(true);
          expect((await orderOf(check.orderId)).state).toBe('draft');
          const rows = await db.payments.findMany({ where: { order_id: check.orderId } });
          expect(rows).toHaveLength(1);
          expect(rows[0].gateway_reference).toBe('REF-1');
          await verify(check, transfer.id);
          expect(await received(check.orderId)).toBe(TOTAL);
        });

        it('si no es exactamente ese cobro, no anula ni cambia lo que pidió el comensal', async () => {
          const check = await openCheck();
          await db.orders.update({ where: { id: check.orderId }, data: { delivery_type: 'dine_in' } });
          const part = await dinerTransfer(check, 60_000);
          await expect(register(check.orderId)).rejects.toMatchObject(awaitingError);
          expect((await orderOf(check.orderId)).state).toBe('draft');
          const row = await db.payments.findUniqueOrThrow({ where: { id: part.id } });
          expect([row.state, Number(row.amount)]).toEqual(['pending', 60_000]);
        });
      });

      describe('llegó al banco más de lo que hoy se debe', () => {
        const verifyByHand = (check: { orderId: number }, paymentId: number) =>
          asStaff(() => orderFlow.confirmPayment(check.orderId, { source: 'http', paymentId, manualValidation: true }));

        it('la cuenta bajó: se registra completa, se asienta lo que se debía y avisa el sobrante', async () => {
          const check = await openCheck();
          const transfer = await dinerTransfer(check);
          await confirm(check, transfer.id);
          await db.orders.update({
            where: { id: check.orderId }, data: { subtotal_amount: 60_000, grand_total: 60_000 },
          });
          await db.order_items.updateMany({
            where: { order_id: check.orderId }, data: { unit_price: 60_000, total_price: 60_000 },
          });
          // El asistente no decide qué hacer con lo que sobra.
          await expect(verify(check, transfer.id)).rejects.toMatchObject({ errorCode: 'POS_TABLE_BALANCE_CHANGED_001' });
          expect(await received(check.orderId)).toBe(0);

          notifications.createAndBroadcast.mockClear();
          await verifyByHand(check, transfer.id);
          expect(await received(check.orderId)).toBe(TOTAL);
          expect(sales()).toEqual([[
            'payment.received',
            expect.objectContaining({ amount: 60_000, received_amount: TOTAL, subtotal_amount: 60_000, bank_verified: true }),
          ]]);
          expect((await db.payments.findUniqueOrThrow({ where: { id: transfer.id } })).gateway_response).toMatchObject({
            overpaid_amount: 40_000, reconciliation_reason: 'table_overpaid',
          });
          expect(notifications.createAndBroadcast).toHaveBeenCalledWith(
            storeId, 'table_payment_confirmed', 'Transferencia de más en una mesa',
            expect.stringContaining('devuelve lo que sobra'), expect.anything(),
          );
          expect(await verifyByHand(check, transfer.id)).toMatchObject({ payment_confirmation_applied: false });
          expect(await received(check.orderId)).toBe(TOTAL);
        });

        it('el comensal también pagó en línea: la transferencia no se anula y se registra sin otra venta', async () => {
          const check = await openCheck();
          const transfer = await dinerTransfer(check);
          await confirm(check, transfer.id);
          const online = await payOnline(check.orderId, TOTAL, `doble-${check.orderId}`);
          await asStaff(() => sessions.projectOrderPaymentToTableSession(check.orderId, online.id));
          expect((await db.payments.findUniqueOrThrow({ where: { id: transfer.id } })).state).toBe('pending');

          sessionEvents.emit.mockClear();
          await verifyByHand(check, transfer.id);
          expect(await received(check.orderId)).toBe(2 * TOTAL);
          expect(sales()).toHaveLength(0);
        });

        it('también pagó en línea y se cierra la mesa: la transferencia sigue por verificar y se registra el sobrante', async () => {
          const check = await openCheck();
          await db.orders.update({ where: { id: check.orderId }, data: { delivery_type: 'dine_in' } });
          const transfer = await dinerTransfer(check);
          // La pidió otro comensal y nadie la confirmó: esa sí se anula al cerrar.
          const unconfirmed = await dinerTransfer(check);
          await confirm(check, transfer.id);
          await payOnline(check.orderId, TOTAL, `cierre-${check.orderId}`);
          const sessionOf = () => db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } });
          expect((await sessionOf()).paid_at).toBeNull();

          const stubs = (sessions as any).orderFlowService;
          const kitchen = (sessions as any).kitchenFireService;
          (sessions as any).orderFlowService = orderFlow;
          (sessions as any).kitchenFireService = { emitOpenDeliveryTicketsOfOrder: async () => undefined };
          try {
            await asStaff(() => sessions.closeSession(check.sessionId));
          } finally {
            (sessions as any).orderFlowService = stubs;
            (sessions as any).kitchenFireService = kitchen;
          }
          const stateOf = async (id: number) => (await db.payments.findUniqueOrThrow({ where: { id } })).state;
          expect((await sessionOf()).closed_at).not.toBeNull();
          expect((await orderOf(check.orderId)).state).toBe('processing');
          expect(await stateOf(unconfirmed.id)).toBe('cancelled');
          expect(await stateOf(transfer.id)).toBe('pending');
          expect(await listed(transfer.id)).toMatchObject({ pending_basis: true, awaiting_bank: true });

          // Pasado el minuto en que la orden recién cerrada se considera en cobro.
          await db.orders.update({
            where: { id: check.orderId }, data: { updated_at: new Date(Date.now() - 5 * 60_000) },
          });
          sessionEvents.emit.mockClear();
          await verifyByHand(check, transfer.id);
          expect(await received(check.orderId)).toBe(2 * TOTAL);
          expect(sales()).toHaveLength(0);
          expect((await db.payments.findUniqueOrThrow({ where: { id: transfer.id } })).gateway_response).toMatchObject({
            reconciliation_required: true, reconciliation_reason: 'table_overpaid',
          });
        });
      });

      it('si Pagos la rechaza, no se confirma otra vez y la mesa se cobra con «Cobrar»', async () => {
        const check = await openCheck();
        const lost = await dinerTransfer(check);
        await confirm(check, lost.id);
        await asStaff(() => orderFlow.rejectManualPayment(check.orderId, lost.id, 'No aparece en el banco'));
        expect(await isAwaiting(check)).toBe(false);
        await expect(confirm(check, lost.id)).rejects.toMatchObject(awaitingError);
        expect(await verify(check, lost.id)).toMatchObject({ payment_confirmation_applied: false });
        await charge(check);
        expect(await received(check.orderId)).toBe(TOTAL);
        expect((await db.payments.findUniqueOrThrow({ where: { id: lost.id } })).state).toBe('cancelled');
      });

      it('el efectivo se confirma como siempre; con «cerrar y verificar después», la transferencia también', async () => {
        const cash = await openCheck();
        const bill = await addPayment(cash.orderId, TOTAL, 'pending');
        expect(await confirm(cash, bill.id)).toMatchObject({ state: 'succeeded' });

        for (const on_charge of ['close', undefined]) {
          settings = on_charge ? { transfer_verification: { on_charge } } : {};
          const check = await openCheck();
          const transfer = await dinerTransfer(check);
          expect(await confirm(check, transfer.id)).toEqual({
            state: 'succeeded', payment_id: transfer.id, order_id: check.orderId,
          });
          expect(await received(check.orderId)).toBe(TOTAL);
        }
      });
    });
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

  it('el aviso de Wompi se busca dentro de la tienda que lo recibe', async () => {
    const check = await openCheck();
    const reference = `vendix_${storeId}_${check.orderId}_tienda`;
    const wompi = await db.payments.create({
      data: {
        order_id: check.orderId, amount: TOTAL, state: 'pending',
        store_payment_method_id: wompiMethodId, gateway_reference: reference,
      },
    });
    const state = async () => (await db.payments.findUniqueOrThrow({ where: { id: wompi.id } })).state;
    const txn = { id: `w-${run}-tienda`, status: 'APPROVED', reference, amount_in_cents: TOTAL * 100 };

    await webhook.applyWompiTransaction(txn, storeId + 1_000_000);
    expect(await state()).toBe('pending');
    await webhook.applyWompiTransaction(txn, storeId);
    expect(await state()).toBe('succeeded');
    webhookEvents.emit.mockClear();
  });

  it('abre el pago en línea por 50.000, la cuenta sube a 60.000 y Wompi cobra 60.000: saldo 0', async () => {
    const check = await openCheck();
    await db.orders.update({
      where: { id: check.orderId },
      data: { subtotal_amount: 60_000, grand_total: 60_000 },
    });
    await db.order_items.updateMany({
      where: { order_id: check.orderId },
      data: { unit_price: 60_000, total_price: 60_000 },
    });
    const reference = `vendix_${storeId}_${check.orderId}_crece`;
    const wompi = await db.payments.create({
      data: {
        order_id: check.orderId, amount: 50_000, state: 'pending',
        store_payment_method_id: wompiMethodId, gateway_reference: reference,
      },
    });
    webhookEvents.emit.mockClear();

    await webhook.applyWompiTransaction({
      id: `w-${run}-crece`, status: 'APPROVED', reference, amount_in_cents: 6_000_000,
    }, storeId);

    expect(Number((await db.payments.findUniqueOrThrow({ where: { id: wompi.id } })).amount)).toBe(60_000);
    const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([Number(order.total_paid), Number(order.remaining_balance)]).toEqual([60_000, 0]);
    const entries = webhookEvents.emit.mock.calls.filter(([name]) => name === 'payment.received');
    expect(entries).toHaveLength(1);
    expect(entries[0][1]).toMatchObject({ amount: 60_000, subtotal_amount: 60_000 });
    await expect(charge(check, 10_000)).rejects.toMatchObject({
      errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED',
    });
    webhookEvents.emit.mockClear();
  });

  it.each([
    ['otro pago en línea por 50.000 ya entró', 50_000, 60_000, 'draft', 10_000],
    ['la caja ya cobró toda la mesa', TOTAL, TOTAL, 'processing', 0],
  ])('Wompi aprueba tarde y %s: el dinero queda registrado y marcado, y se asienta solo lo que se debía', async (_case, paid, online, state, booked) => {
    const check = await openCheck();
    if (paid < TOTAL) {
      // $50.000 + 10.000 de IVA: la parte que falta debe llevar su impuesto.
      const line = await db.order_items.findFirstOrThrow({ where: { order_id: check.orderId } });
      await db.order_items.update({
        where: { id: line.id },
        data: {
          unit_price: 50_000, total_price: 50_000, tax_amount_item: 10_000,
          order_item_taxes: {
            create: [{ tax_name: 'IVA', tax_rate: 0.2, tax_amount: 10_000, tax_type: 'iva' }],
          },
        },
      });
    }
    await db.orders.update({
      where: { id: check.orderId },
      data: {
        state: state as any,
        ...(paid < TOTAL ? { subtotal_amount: 50_000, tax_amount: 10_000, grand_total: 60_000 } : {}),
      },
    });
    await addPayment(check.orderId, paid, 'succeeded');
    jest.spyOn(webhook as any, 'confirmOrderPaid').mockResolvedValue(undefined);
    const late = await payOnline(check.orderId, online, `tarde-${state}`);

    expect(late.state).toBe('succeeded');
    expect(late.gateway_response).toMatchObject({
      reconciliation_required: true, reconciliation_reason: 'table_overpaid',
    });
    const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([Number(order.total_paid), Number(order.remaining_balance)]).toEqual([paid + online, 0]);
    const entries = saleEntries();
    expect(entries).toHaveLength(booked > 0 ? 1 : 0);
    if (booked > 0) {
      expect(entries[0]).toMatchObject({ payment_id: late.id, amount: booked, received_amount: online });
      expect(entries[0].tax_amount).toBeGreaterThan(0);
      expect(entries[0].tax_breakdown).toEqual([{ tax_type: 'iva', tax_amount: entries[0].tax_amount }]);
      expect(entries[0].subtotal_amount + entries[0].tax_amount).toBeCloseTo(booked, 2);
    }
    expect(webhookEvents.emit).toHaveBeenCalledWith('table.gateway_payment_settled', expect.objectContaining({
      table_session_id: check.sessionId, payment_id: late.id, amount: online, overpaid: true,
      overpaid_amount: online - booked, unbooked_amount: online - booked,
    }));
    webhookEvents.emit.mockClear();
  });

  it.each([
    ['sin volver a cobrar', 'created', 0, TOTAL, { late: 'charge_voided', overpaid: false, overpaid_amount: 0 }],
    ['y la caja ya cobró de nuevo', 'processing', TOTAL, 2 * TOTAL, { late: 'charge_voided', overpaid: true, overpaid_amount: TOTAL }],
    ['con la orden cancelada', 'cancelled', 0, 0, { late: 'order_closed', overpaid: false, overpaid_amount: 0 }],
  ])('el pago en línea se anuló con el cobro y Wompi lo aprueba después, %s: saldo real, aviso una sola vez y sin asiento', async (_case, state, paid, totalPaid, notice) => {
    const check = await openCheck();
    const reference = `vendix_${storeId}_${check.orderId}_anulado`;
    const voided = await db.payments.create({
      data: {
        order_id: check.orderId, amount: TOTAL, state: 'cancelled',
        store_payment_method_id: wompiMethodId, gateway_reference: reference,
      },
    });
    if (paid > 0) await addPayment(check.orderId, paid, 'succeeded');
    await db.orders.update({
      where: { id: check.orderId },
      data: { state: state as any, total_paid: paid, remaining_balance: TOTAL - paid },
    });
    webhookEvents.emit.mockClear();
    const approve = () => webhook.applyWompiTransaction({
      id: `w-${run}-${state}`, status: 'APPROVED', reference, amount_in_cents: TOTAL * 100,
    }, storeId);
    await approve();
    await approve();

    const late = await db.payments.findUniqueOrThrow({ where: { id: voided.id } });
    expect(late.state).toBe('succeeded');
    expect(late.gateway_response).toMatchObject({
      reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation',
    });
    const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([order.state, Number(order.total_paid), Number(order.remaining_balance)])
      .toEqual([state, totalPaid, state === 'cancelled' ? TOTAL : 0]);
    const notices = webhookEvents.emit.mock.calls.filter(([name]) => name === 'table.gateway_payment_settled');
    expect(notices).toEqual([[expect.any(String), expect.objectContaining({
      payment_id: late.id, table_session_id: check.sessionId, amount: TOTAL, unbooked_amount: TOTAL, ...notice,
    })]]);
    expect(webhookEvents.emit.mock.calls.filter(([name]) => name === 'payment.received')).toHaveLength(0);
    webhookEvents.emit.mockClear();
  });

  it.each(['created', 'delivered'])('cobro anulado (orden en %s) y pago en línea en dos partes: saldo real y asientos que suman la venta', async (state) => {
    const check = await openCheck();
    await db.payments.create({
      data: { order_id: check.orderId, amount: TOTAL, state: 'cancelled', store_payment_method_id: methodId },
    });
    await db.orders.update({
      where: { id: check.orderId },
      data: { state: state as any, total_paid: 0, remaining_balance: TOTAL },
    });
    const balance = async () => {
      const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
      return [order.state, Number(order.total_paid), Number(order.remaining_balance)];
    };

    await payOnline(check.orderId, 40_000, `parte1-${state}`);
    expect(await balance()).toEqual([state, 40_000, 60_000]);
    expect(saleEntries()).toEqual([expect.objectContaining({ amount: 40_000, subtotal_amount: 40_000 })]);

    await payOnline(check.orderId, 60_000, `parte2-${state}`);
    expect(await balance()).toEqual([state, TOTAL, 0]);
    expect(saleEntries()).toEqual([expect.objectContaining({ amount: 60_000, subtotal_amount: 60_000 })]);
    webhookEvents.emit.mockClear();
  });

  it('el total guardado quedó viejo: se actualiza con la orden bloqueada, y una cuenta saldada no se toca', async () => {
    const check = await openCheck();
    await addPayment(check.orderId, 60_000, 'succeeded');
    const repricer = Object.assign(Object.create(TableSessionsService.prototype), sessions, {
      openOrderPromotion: {
        repriceInTx: async () => ({ subtotal: TOTAL, tax_amount: 0, discount_amount: 0, items_total: 110_000 }),
      },
    }) as TableSessionsService;
    await asStaff(() => repricer.refreshOpenAccountTotals(check.orderId));
    const grown = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([Number(grown.grand_total), Number(grown.remaining_balance)]).toEqual([110_000, 50_000]);

    await addPayment(check.orderId, 50_000, 'succeeded');
    (repricer as any).openOrderPromotion.repriceInTx = async () => ({ tax_amount: 0, discount_amount: 0, items_total: 120_000 });
    await asStaff(() => repricer.refreshOpenAccountTotals(check.orderId));
    expect(Number((await db.orders.findUniqueOrThrow({ where: { id: check.orderId } })).grand_total)).toBe(110_000);
  });

  /**
   * El comensal paga por QR $59.500 (50.000 + IVA 9.500), se agrega un producto
   * de $10.000 sin impuesto y el mesero cobra el saldo con $5.000 de propina.
   */
  it('pago Wompi + productos + propina: el saldo reconoce solo lo que falta y la orden queda en $0', async () => {
    const check = await openCheck();
    const line = await db.order_items.findFirstOrThrow({ where: { order_id: check.orderId } });
    await db.order_items.update({
      where: { id: line.id },
      data: {
        unit_price: 50_000, total_price: 50_000, tax_amount_item: 9_500,
        order_item_taxes: {
          create: [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: 9_500, tax_type: 'iva' }],
        },
      },
    });
    await db.orders.update({
      where: { id: check.orderId },
      data: { subtotal_amount: 50_000, tax_amount: 9_500, grand_total: 59_500 },
    });
    const reference = `vendix_${storeId}_${check.orderId}_${run}`;
    const wompi = await db.payments.create({
      data: {
        order_id: check.orderId, amount: 59_500, state: 'pending',
        store_payment_method_id: wompiMethodId, gateway_reference: reference,
      },
    });

    await webhook.applyWompiTransaction({ id: `w-${run}`, status: 'APPROVED', reference }, storeId);

    const entries = webhookEvents.emit.mock.calls.filter(([name]) => name === 'payment.received');
    expect(entries).toHaveLength(1);
    expect(entries[0][1]).toMatchObject({
      payment_id: wompi.id, amount: 59_500, subtotal_amount: 50_000, tax_amount: 9_500, tip_amount: 0,
    });
    const paid = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([paid.state, Number(paid.total_paid), Number(paid.remaining_balance)]).toEqual(['draft', 59_500, 0]);

    await db.order_items.create({
      data: { order_id: check.orderId, product_name: 'Postre', quantity: 1, unit_price: 10_000, total_price: 10_000 },
    });
    await db.orders.update({
      where: { id: check.orderId },
      data: { subtotal_amount: 60_000, tip_amount: 5_000, grand_total: 74_500 },
    });
    const balance = await addPayment(check.orderId, 15_000, 'succeeded');
    const sale = await db.$transaction(async (tx) => {
      await syncOrderBalanceFromPayments(tx, check.orderId);
      return resolvePaymentReceivedSaleFields(tx, {
        order_id: check.orderId, payment_id: balance.id, amount: 15_000,
      });
    });
    expect(sale).toMatchObject({ subtotal_amount: 10_000, tax_amount: 0, tip_amount: 5_000 });
    const closed = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
    expect([Number(closed.total_paid), Number(closed.remaining_balance)]).toEqual([74_500, 0]);
  });

  /**
   * QUI-1440 — la cuenta de $100.000 tiene un abono de $60.000 y se cancela el producto
   * entregado de $40.000: queda pagada, pero la mesa sigue abierta y la venta también.
   */
  describe('la cuenta queda pagada al cancelar un producto entregado', () => {
    const saleEvents = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const commit = { commitOrderDelivery: jest.fn().mockResolvedValue({ totalCost: 0 }) };
    const none = {} as any;
    const orderFlow = new OrderFlowService(
      prisma, saleEvents as any, { getSettings: async () => ({}) } as any, none, none, none,
      { computeEta: () => ({ readyAt: null, deliveredAt: null }) } as any, commit as any,
      { logCustom: async () => undefined } as any,
    );
    const closer = new TableSessionsService(
      prisma, none, { getSettings: async () => ({}) } as any, notifications as any,
      { push: jest.fn() } as any, { emit: jest.fn() } as any, none, none,
      { emitOpenDeliveryTicketsOfOrder: async () => undefined } as any, none, orderFlow, none, none, none,
    );
    jest.spyOn(closer, 'findOne').mockResolvedValue({} as any);
    const close = (check: { sessionId: number }) => asStaff(() => closer.closeSession(check.sessionId));
    const invoices = () => saleEvents.emit.mock.calls.filter(([name]) => name === POS_SALE_COMPLETED_EVENT);

    async function paidByCancel() {
      const check = await openCheck();
      await db.orders.update({
        where: { id: check.orderId }, data: { channel: 'pos', delivery_type: 'direct_delivery' },
      });
      await db.order_items.updateMany({
        where: { order_id: check.orderId },
        data: { unit_price: 60_000, total_price: 60_000, delivered_at: new Date() },
      });
      const extra = await db.order_items.create({
        data: {
          order_id: check.orderId, product_name: 'Postre', quantity: 1,
          unit_price: 40_000, total_price: 40_000, delivered_at: new Date(),
        },
      });
      await addPayment(check.orderId, 60_000, 'succeeded');
      await asStaff(() =>
        orderFlow.cancelDeliveredOrderItem(check.orderId, extra.id, 'No le gustó', 'waste'),
      );
      const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
      expect([order.state, Number(order.grand_total), Number(order.remaining_balance), order.finish_pending_at])
        .toEqual(['draft', 60_000, 0, null]);
      saleEvents.emit.mockClear();
      commit.commitOrderDelivery.mockClear();
      return check;
    }

    it('dos equipos cierran la mesa a la vez: la venta se cierra una sola vez', async () => {
      for (let round = 0; round < 5; round++) {
        const check = await paidByCancel();
        await Promise.all([close(check), close(check)]);
        const order = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
        expect([order.state, Number(order.total_paid), order.finish_pending_at]).toEqual(['finished', 60_000, null]);
        expect(invoices()).toHaveLength(1);
        expect(commit.commitOrderDelivery).toHaveBeenCalledTimes(1);
      }
    });

    it('si el cierre falla, la mesa queda cerrada y la tarea de cierres pendientes lo termina', async () => {
      const check = await paidByCancel();
      commit.commitOrderDelivery.mockRejectedValueOnce(new Error('sin conexión'));
      await close(check);
      const session = await db.table_sessions.findUniqueOrThrow({ where: { id: check.sessionId } });
      expect(session.closed_at).toBeInstanceOf(Date);
      const left = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
      expect([left.state, left.finish_pending_at]).toEqual(['draft', expect.any(Date)]);
      expect(invoices()).toHaveLength(0);

      await asStaff(() => orderFlow.resumeFinishPendingAfterPayment(check.orderId));
      const done = await db.orders.findUniqueOrThrow({ where: { id: check.orderId } });
      expect([done.state, done.finish_pending_at]).toEqual(['finished', null]);
      expect(invoices()).toHaveLength(1);
    });
  });
});
