import { Prisma } from '@prisma/client';
import { OrderFlowService } from './order-flow.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  createPrismaMock,
  mockRequestContext,
  PrismaMock,
} from 'src/testing/prisma-mock';
import { buildOrder, buildPayment } from 'src/testing/money-fixtures';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1197 (módulo Pagos) — `confirmPayment` con `paymentId` +
 * `manualValidation` y `rejectManualPayment`. Spec: odd/tasks/qui-1197-pagos-validacion.md
 * (S7, S8, D1, D3).
 */
afterEach(() => {
  jest.restoreAllMocks();
});

const ORDER_ID = 9001;
const grandTotal = new Prisma.Decimal('59.50');

const manualPayment = (overrides: Record<string, unknown> = {}) =>
  buildPayment({
    id: 5001,
    state: 'pending',
    amount: grandTotal,
    store_payment_method: {
      system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' },
    },
    ...overrides,
  });

const pendingOrder = (payments: any[], overrides: Record<string, unknown> = {}) =>
  buildOrder({
    id: ORDER_ID,
    state: 'pending_payment',
    order_number: 'ORD-77',
    grand_total: grandTotal,
    total_paid: new Prisma.Decimal('0'),
    remaining_balance: grandTotal,
    stores: { organization_id: 1 },
    payments,
    ...overrides,
  });

describe('OrderFlowService.confirmPayment — manualValidation (QUI-1197)', () => {
  let prismaMock: PrismaMock;
  let sessionsService: { assertSessionForSales: jest.Mock };

  const buildHarness = () => {
    prismaMock = createPrismaMock({
      orders: ['update', 'updateMany', 'findFirst'],
      payments: ['update', 'updateMany'],
      order_events: ['findFirst'],
      refunds: ['findMany'],
    });
    prismaMock.refunds.findMany.mockResolvedValue([]);
    prismaMock.order_events.findFirst.mockResolvedValue(null);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'pending_payment' }]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, state: 'processing' });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, state: 'processing', payments: [] });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.updateMany.mockResolvedValue({ count: 1 });

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    sessionsService = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, sessionsService as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'commitCouponUseForOrder').mockResolvedValue(undefined);
    return { service, orderHistoryService };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('con paymentId + manualValidation confirma ese pago manual exacto', async () => {
    const { service, orderHistoryService } = buildHarness();
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(
        pendingOrder([
          manualPayment({ id: 5000, state: 'cancelled' }),
          manualPayment({ id: 5001 }),
        ]),
      );

    const result = await service.confirmPayment(ORDER_ID, {
      source: 'http',
      paymentId: 5001,
      manualValidation: true,
    });

    expect(prismaMock.payments.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5001, state: 'pending' },
        data: expect.objectContaining({ state: 'succeeded' }),
      }),
    );
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'payment_registered', paymentId: 5001, source: 'http' }),
    );
    expect(result).toMatchObject({ payment_confirmation_applied: true, payment_collected: true });
  });

  it('si el pago se confirma y falla la lectura de la mesa, el error dice que se cobró', async () => {
    const { service } = buildHarness();
    // `getOrder` simulado devuelve la orden ya cobrada después de guardar.
    jest.spyOn(service as any, 'getOrder')
      .mockResolvedValueOnce(pendingOrder([manualPayment({ id: 5001 })]))
      .mockResolvedValueOnce(pendingOrder([manualPayment({ id: 5001 })]))
      .mockResolvedValue(pendingOrder([manualPayment({ id: 5001, state: 'succeeded' })], { state: 'processing' }));
    jest.spyOn(service as any, 'isSalePaid').mockImplementation(() => {
      throw new Error('sin conexión');
    });
    const error: any = await service
      .confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true })
      .catch((failure: any) => failure);
    expect(error.getResponse().details).toMatchObject({ payment_applied: true });
  });

  it('sin un pago nuevo que confirmar, si falla la mesa el error no dice que se cobró', async () => {
    const { service } = buildHarness();
    const paid = { total_paid: grandTotal, remaining_balance: new Prisma.Decimal('0') };
    jest.spyOn(service as any, 'getOrder')
      .mockResolvedValue(pendingOrder([manualPayment({ id: 5001, state: 'succeeded' })], paid));
    jest.spyOn(service as any, 'resolveTableSessions').mockReturnValue({
      projectOrderPaymentToTableSession: jest.fn().mockRejectedValue(new Error('sin conexión')),
    });
    const error: any = await service.confirmPayment(ORDER_ID, { source: 'http' }).catch((failure: any) => failure);
    expect(error.errorCode).toBe('POS_TABLE_SESSION_PROJECTION_FAILED_001');
    expect(error.getResponse().details ?? {}).not.toHaveProperty('payment_applied');
  });

  it('pago reportado en la mesa: dice si esta validación lo cobró o el mesero ya lo había confirmado', async () => {
    const { service } = buildHarness();
    const gateway_response = { table_session_id: 4, reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' } };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ gateway_response })]));
    const confirmBankVerifiedPayment = jest.fn();
    jest.spyOn(service as any, 'resolveTableSessions').mockReturnValue({ confirmBankVerifiedPayment });
    const run = (extra: object) => {
      confirmBankVerifiedPayment.mockResolvedValue({ state: 'succeeded', payment_id: 5001, order_id: ORDER_ID, ...extra });
      return service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true });
    };
    expect(await run({})).toMatchObject({ payment_confirmation_applied: true, invoice: false });
    expect(await run({ payment_confirmation_applied: false })).toMatchObject({ payment_confirmation_applied: false });
  });

  it('QUI-1519: valida el aviso de una orden guardada sin mesa', async () => {
    const { service } = buildHarness();
    const gateway_response = { reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' } };
    jest.spyOn(service as any, 'getOrder')
      .mockResolvedValue(pendingOrder([manualPayment({ gateway_response })], { state: 'created' }));
    const result = await service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true });
    expect((result as any).payment_confirmation_applied).toBe(true);
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: ORDER_ID, state: 'created' }),
      data: expect.objectContaining({ state: 'processing' }),
    }));
  });

  it('QUI-1519: un domicilio guardado sin método de envío no se cobra validando su aviso', async () => {
    const { service } = buildHarness();
    const gateway_response = { reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' } };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ gateway_response })], {
      state: 'created', delivery_type: 'home_delivery', shipping_method_id: null,
      order_items: [{ products: { product_type: 'physical' } }],
    }));
    await expect(service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }))
      .rejects.toMatchObject({ errorCode: 'ORD_SHIP_CHARGE_001' });
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  describe('QUI-1449: validación automática', () => {
    const confirmAlone = (service: OrderFlowService, guard: jest.Mock) =>
      service.confirmPayment(ORDER_ID, { source: 'job', paymentId: 5001, manualValidation: true, automatic: { guard } });

    it('no pide la caja de una persona y comprueba todo dentro de la transacción, antes de cobrar', async () => {
      const { service } = buildHarness();
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ id: 5001 })]));
      const guard = jest.fn(async () => expect(prismaMock.payments.updateMany).not.toHaveBeenCalled());
      await confirmAlone(service, guard);
      expect(sessionsService.assertSessionForSales).not.toHaveBeenCalled();
      expect(guard).toHaveBeenCalledWith(prismaMock);
      expect(prismaMock.payments.updateMany).toHaveBeenCalledTimes(1);
    });

    it('si la comprobación falla no se cobra nada', async () => {
      const { service, orderHistoryService } = buildHarness();
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ id: 5001 })]));
      await expect(confirmAlone(service, jest.fn().mockRejectedValue(new Error('apagada')))).rejects.toThrow('apagada');
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
      expect(orderHistoryService.record).not.toHaveBeenCalled();
    });

    it('una orden que ya no está pendiente no llega a comprobarse', async () => {
      const { service } = buildHarness();
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ id: 5001 })], { state: 'cancelled' }));
      const guard = jest.fn();
      expect(await confirmAlone(service, guard)).toMatchObject({ payment_confirmation_applied: false });
      expect(guard).not.toHaveBeenCalled();
    });
  });

  it('ronda 3 P3-3: bajo el bloqueo, otro pago manual por confirmar o saldo sin cubrir → PAYVAL_PARTIAL_PAYMENT sin confirmar', async () => {
    const { service } = buildHarness();
    const getOrder = jest.spyOn(service as any, 'getOrder');
    getOrder.mockResolvedValue(pendingOrder([manualPayment({ id: 5000 }), manualPayment({ id: 5001 })]));
    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PARTIAL_PAYMENT' });
    getOrder.mockResolvedValue(pendingOrder([manualPayment({ id: 5001, amount: new Prisma.Decimal('20.00') })]));
    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PARTIAL_PAYMENT' });
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  describe('QUI-1360: venta a crédito con abonos hechos en Cuentas por cobrar', () => {
    const credit = (amount: number, paid: number, due: number) =>
      pendingOrder([manualPayment({ id: 5001, amount: new Prisma.Decimal(amount) })], {
        payment_form: '2',
        grand_total: new Prisma.Decimal(100000),
        total_paid: new Prisma.Decimal(paid),
        remaining_balance: new Prisma.Decimal(due),
      });
    const validate = (service: OrderFlowService) =>
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true });

    it.each([
      ['mayor que el saldo', 100000, 40000, 60000, 'Este pago es de $100.000 y a la venta a crédito solo le faltan $60.000'],
      ['de una venta ya saldada', 100000, 100000, 0, 'ya está pagada'],
    ])('rechaza una transferencia %s, sin confirmar nada', async (_case, amount, paid, due, text) => {
      const { service, orderHistoryService } = buildHarness();
      // El abono entró entre la primera lectura y el bloqueo de la orden.
      jest.spyOn(service as any, 'getOrder')
        .mockResolvedValueOnce(credit(amount, 0, 100000))
        .mockResolvedValue(credit(amount, paid, due));

      await expect(validate(service)).rejects.toMatchObject({
        errorCode: 'PAYVAL_EXCEEDS_CREDIT_BALANCE',
        message: expect.stringContaining(text),
        response: { details: { remaining_balance: due, payment_amount: amount } },
      });
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
      expect(orderHistoryService.record).not.toHaveBeenCalled();
    });

    it('la transferencia por el saldo exacto deja la orden en cero', async () => {
      const { service } = buildHarness();
      const order = credit(60000, 40000, 60000);
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
      prismaMock.orders.findUnique = jest.fn().mockResolvedValue({ ...order, store_id: 100 });
      prismaMock.payments.findMany = jest.fn().mockResolvedValue([{ state: 'succeeded', amount: 60000, withheld_amount: 0 }]);
      prismaMock.ar_payments = { findMany: jest.fn().mockResolvedValue([{ amount: 40000 }]) };
      prismaMock.order_installments = { findMany: jest.fn().mockResolvedValue([]) };

      await validate(service);

      expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ total_paid: 100000, remaining_balance: 0 }),
      }));
    });
  });

  it('ronda 3 P3-1: un rechazo concurrente (payment_rejected después del último comprobante) aborta la validación', async () => {
    const { service } = buildHarness();
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(pendingOrder([manualPayment({ id: 5001, receipt_uploaded_at: new Date('2027-01-01T10:00:00Z') })]));
    prismaMock.order_events.findFirst.mockResolvedValue({ created_at: new Date('2027-01-01T10:05:00Z') });
    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_PENDING' });
    expect(prismaMock.order_events.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { order_id: ORDER_ID, payment_id: 5001, event_type: 'payment_rejected' } }),
    );
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('ronda 3 P3-1: con un comprobante nuevo después del rechazo, sí confirma', async () => {
    const { service } = buildHarness();
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(pendingOrder([manualPayment({ id: 5001, receipt_uploaded_at: new Date('2027-01-01T11:00:00Z') })]));
    prismaMock.order_events.findFirst.mockResolvedValue({ created_at: new Date('2027-01-01T10:05:00Z') });
    await service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true });
    expect(prismaMock.payments.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5001, state: 'pending' } }),
    );
  });

  it('manualValidation aplica el gate único de caja antes de tocar nada (igual que Registrar pago)', async () => {
    const { service } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment({ id: 5001 })]));
    sessionsService.assertSessionForSales.mockRejectedValue(
      Object.assign(new Error('caja'), { errorCode: 'CASH_SESSION_REQUIRED_001' }),
    );

    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
    expect(sessionsService.assertSessionForSales).toHaveBeenCalledWith(7);
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('sin manualValidation no se consulta la caja (webhook y flujo previo intactos)', async () => {
    const { service } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment()]));
    await expect(service.confirmPayment(ORDER_ID)).rejects.toBeDefined();
    expect(sessionsService.assertSessionForSales).not.toHaveBeenCalled();
  });

  it('sin manualValidation sigue rechazando el pago manual pendiente (comportamiento previo)', async () => {
    const { service } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment()]));

    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001 }),
    ).rejects.toMatchObject({ errorCode: 'ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001' });
    await expect(service.confirmPayment(ORDER_ID)).rejects.toMatchObject({
      errorCode: 'ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001',
    });
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('paymentId que no está pendiente en la orden -> PAYVAL_PAYMENT_NOT_PENDING', async () => {
    const { service } = buildHarness();
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(pendingOrder([manualPayment({ id: 5001, state: 'succeeded' })]));

    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_PENDING' });
    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 999, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_PENDING' });
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('carrera perdida (updateMany count 0) -> PAYVAL_PAYMENT_NOT_PENDING', async () => {
    const { service, orderHistoryService } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder([manualPayment()]));
    prismaMock.payments.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.confirmPayment(ORDER_ID, { source: 'http', paymentId: 5001, manualValidation: true }),
    ).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_PENDING' });
    expect(orderHistoryService.record).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.rejectManualPayment (QUI-1197)', () => {
  let prismaMock: PrismaMock;
  let emit: jest.Mock;

  const buildHarness = (order: any) => {
    prismaMock = createPrismaMock({
      orders: ['update', 'updateMany', 'findFirst'],
      payments: ['update', 'updateMany'],
    });
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: order.state }]);
    prismaMock.order_events = { findFirst: jest.fn().mockResolvedValue(null) } as any;
    emit = jest.fn();
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    return { service, orderHistoryService };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('ronda 4 P2-2: un segundo rechazo del mismo comprobante (doble clic o dos personas) → PAYVAL_PAYMENT_NOT_PENDING sin otro aviso', async () => {
    const { service, orderHistoryService } = buildHarness(
      pendingOrder([manualPayment({ receipt_uploaded_at: new Date('2027-01-01T10:00:00Z') })]),
    );
    (prismaMock as any).order_events.findFirst.mockResolvedValue({ created_at: new Date('2027-01-01T10:05:00Z') });
    await expect(service.rejectManualPayment(ORDER_ID, 5001, 'No llegó')).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
    });
    expect(orderHistoryService.record).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('ronda 4 P2-2: con un comprobante nuevo después del rechazo, se puede volver a rechazar', async () => {
    const { service, orderHistoryService } = buildHarness(
      pendingOrder([manualPayment({ receipt_uploaded_at: new Date('2027-01-01T11:00:00Z') })]),
    );
    (prismaMock as any).order_events.findFirst.mockResolvedValue({ created_at: new Date('2027-01-01T10:05:00Z') });
    await service.rejectManualPayment(ORDER_ID, 5001, 'Otra vez no llegó');
    expect(orderHistoryService.record).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ type: 'payment_rejected' }));
  });

  it('registra payment_rejected, emite payment.rejected tras el commit y no toca pago ni orden', async () => {
    const { service, orderHistoryService } = buildHarness(pendingOrder([manualPayment()]));
    // El evento solo sale cuando la transacción ya terminó.
    prismaMock.$transaction.mockImplementationOnce(async (cb: any) => {
      const out = await cb(prismaMock);
      expect(emit).not.toHaveBeenCalled();
      return out;
    });

    const result = await service.rejectManualPayment(ORDER_ID, 5001, 'Monto no coincide');

    expect(result).toEqual({ order_id: ORDER_ID, payment_id: 5001, order_state: 'pending_payment' });
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'payment_rejected',
        paymentId: 5001,
        amount: '59.5',
        payload: { reason: 'Monto no coincide' },
        source: 'http',
      }),
    );
    expect(emit).toHaveBeenCalledWith('payment.rejected', {
      store_id: 100,
      organization_id: 1,
      order_id: ORDER_ID,
      order_number: 'ORD-77',
      payment_id: 5001,
      amount: 59.5,
      reason: 'Monto no coincide',
    });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('QUI-1488: rechazar la transferencia que esperaba al banco la marca, para poder volver a cobrar', async () => {
    const { service } = buildHarness(
      pendingOrder([manualPayment({ gateway_response: { change: 0, metadata: { awaiting_bank: true, register_id: 3 } } })]),
    );
    await service.rejectManualPayment(ORDER_ID, 5001, 'No llegó');
    expect(prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 5001 },
      data: {
        gateway_response: {
          change: 0, metadata: { awaiting_bank: true, register_id: 3, bank_rejected_at: expect.any(String) },
        },
      },
    });
  });

  it('QUI-1519: rechazar un aviso de pago lo marca, para que nadie lo registre como recibido', async () => {
    const reported_payment = { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' };
    const { service } = buildHarness(pendingOrder([manualPayment({ gateway_response: { reported_payment } })]));
    await service.rejectManualPayment(ORDER_ID, 5001, 'No llegó');
    expect(prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 5001 },
      data: { gateway_response: { reported_payment, metadata: { bank_rejected_at: expect.any(String) } } },
    });
  });

  it('orden fuera de pending_payment -> PAYVAL_ORDER_NOT_PENDING_PAYMENT, sin historial ni evento', async () => {
    const { service, orderHistoryService } = buildHarness(
      pendingOrder([manualPayment()], { state: 'processing' }),
    );

    await expect(service.rejectManualPayment(ORDER_ID, 5001, 'x motivo')).rejects.toMatchObject({
      errorCode: 'PAYVAL_ORDER_NOT_PENDING_PAYMENT',
    });
    expect(orderHistoryService.record).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('pago que no es de la orden, ya no está pendiente o no es manual -> PAYVAL_PAYMENT_NOT_PENDING', async () => {
    const cases: any[][] = [
      [manualPayment({ id: 5001 })], // otro id solicitado abajo
      [manualPayment({ state: 'succeeded' })],
      [
        manualPayment({
          store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'DIRECT' } },
        }),
      ],
      [
        manualPayment({
          store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'ON_DELIVERY' } },
        }),
      ],
    ];
    for (const [index, payments] of cases.entries()) {
      const { service, orderHistoryService } = buildHarness(pendingOrder(payments));
      const requested = index === 0 ? 777 : 5001;
      await expect(service.rejectManualPayment(ORDER_ID, requested, 'motivo valido')).rejects.toMatchObject({
        errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
      });
      expect(orderHistoryService.record).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    }
  });
});
