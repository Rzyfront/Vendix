import { Prisma } from '@prisma/client';
import { ErrorCodes } from '../../../../common/errors';
import { ResponseService } from '../../../../common/responses/response.service';
import { OrderFlowController } from './order-flow.controller';
import { OrderFlowService } from './order-flow.service';
import { ResolveRefundDto, RefundPayoutChannel, RefundResolvableState } from './dto/resolve-refund.dto';
import { validate } from 'class-validator';

describe('OrderFlowController.payOrder — fully-paid preflight', () => {
  const setup = (state: 'created' | 'shipped' | 'processing', paid: string) => {
    const service = {
      getAvailableActions: jest.fn().mockResolvedValue([]),
      getOrderForPayment: jest.fn().mockResolvedValue({
        id: 700,
        state,
        grand_total: new Prisma.Decimal('100.00'),
        payments: [{ state: 'succeeded', amount: new Prisma.Decimal(paid) }],
      }),
      payOrder: jest.fn(),
    };
    const audit = { logCustom: jest.fn() };
    const controller = new OrderFlowController(
      service as any,
      {} as any,
      {} as any,
      {} as any,
      new ResponseService(),
      audit as any,
      { orders: { findFirst: jest.fn() } } as any,
    );
    return { controller, service, audit };
  };

  for (const state of ['created', 'shipped', 'processing'] as const) {
    it(`returns ORD_PAY_ALREADY_PAID_001 for settled ${state} before audit/write`, async () => {
      const { controller, service, audit } = setup(state, '100.00');

      await expect(controller.payOrder(700, {} as any, { user: { id: 1 } } as any))
        .rejects.toMatchObject({
          errorCode: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code,
        });
      expect(service.payOrder).not.toHaveBeenCalled();
      expect(audit.logCustom).not.toHaveBeenCalled();
    });
  }

  it('ruta ya cerrada: dice que la orden está pagada, no que sigue pendiente', async () => {
    const { controller, service } = setup('created', '60.00');
    service.getOrderForPayment.mockResolvedValue({
      id: 700,
      state: 'finished',
      grand_total: new Prisma.Decimal('100.00'),
      remaining_balance: new Prisma.Decimal('0'),
      payments: [{ state: 'succeeded', amount: new Prisma.Decimal('60.00') }],
    });
    await expect(controller.payOrder(700, {} as any, { user: { id: 1 } } as any))
      .rejects.toMatchObject({ errorCode: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code });
    expect(service.payOrder).not.toHaveBeenCalled();
  });

  it('keeps unavailable-action rejection distinct for an unpaid order', async () => {
    const { controller, service } = setup('processing', '50.00');

    await expect(controller.payOrder(700, {} as any, { user: { id: 1 } } as any))
      .rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001.code,
      });
    expect(service.payOrder).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1360 — como cajero, quiero cobrar lo que falta de una orden con un cobro anulado
 * y productos devueltos antes de entregar, para no leer «ya está pagada».
 */
describe('OrderFlowController.payOrder — cobro anulado y devolución antes de entregar', () => {
  const pay = async (input: { total: number; payments: Array<[string, number]>; refunded: number }) => {
    const cancelled = { refund_amount: input.refunded, tax_amount: 0, order_items: { cancelled_at: new Date() } };
    const prisma = {
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: 700, state: 'created', grand_total: new Prisma.Decimal(input.total),
          payments: input.payments.map(([state, amount]) => ({ state, amount, withheld_amount: 0 })),
        }),
      },
      // Solo entrega los productos devueltos si se piden.
      refunds: {
        findMany: jest.fn(async ({ select }: any) => [{
          state: 'completed', amount: input.refunded, ...(select?.refund_items ? { refund_items: [cancelled] } : {}),
        }]),
      },
    };
    const service = Object.assign(Object.create(OrderFlowService.prototype), {
      prisma, payOrder: jest.fn().mockResolvedValue({ id: 700, state: 'processing' }),
    });
    const controller = new OrderFlowController(
      service, {} as any, {} as any, {} as any, new ResponseService(),
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any, prisma as any,
    );
    await controller.payOrder(700, {} as any, { user: { id: 1 } } as any);
    return service.payOrder;
  };

  it.each([50000, 40000, 10000])('100.000 con 60.000 + 40.000, devuelve %d y anula el de 40.000: deja cobrar', async (refunded) => {
    const payOrder = await pay({
      total: 100000 - refunded, refunded, payments: [['partially_refunded', 60000], ['cancelled', 40000]],
    });
    expect(payOrder).toHaveBeenCalledTimes(1);
  });

  it('con los dos cobros vigentes sigue pagada', async () => {
    await expect(pay({
      total: 50000, refunded: 50000, payments: [['partially_refunded', 60000], ['succeeded', 40000]],
    })).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code });
  });
});

describe('OrderFlowController.payOrder — constancia en la auditoría', () => {
  const pay = async (result: Record<string, unknown>) => {
    const service = {
      getAvailableActions: jest.fn().mockResolvedValue(['pay']),
      getOrderForPayment: jest.fn().mockResolvedValue({
        id: 700, state: 'created', grand_total: new Prisma.Decimal('100.00'), payments: [],
      }),
      payOrder: jest.fn().mockResolvedValue(result),
    };
    const audit = { logCustom: jest.fn().mockResolvedValue(undefined) };
    const controller = new OrderFlowController(
      service as any, {} as any, {} as any, {} as any, new ResponseService(), audit as any,
      { orders: { findFirst: jest.fn().mockResolvedValue({ grand_total: 100, customer_id: 1, state: 'created' }) } } as any,
    );
    const response = await controller.payOrder(700, {} as any, { user: { id: 1 } } as any);
    return { actions: audit.logCustom.mock.calls.map((call) => call[1]), message: response.message };
  };

  it('contra entrega queda por cobrar: no dice que el pago fue exitoso', async () => {
    const { actions, message } = await pay({ payment: { transaction_id: 'TXN-1' }, payment_recorded: false });
    expect(actions).toEqual(['payment.attempt', 'payment.pending']);
    expect(message).toBe('Order left pending collection');
  });

  it.each([{}, { payment_recorded: true }])('un cobro real sigue como pago exitoso (%j)', async (flags) => {
    const { actions, message } = await pay({ payment: { transaction_id: 'TXN-2' }, ...flags });
    expect(actions).toEqual(['payment.attempt', 'payment.succeeded']);
    expect(message).toBe('Order paid successfully');
  });
});

describe('OrderFlowController.resolveRefund — payout contract', () => {
  const refundFlow = { manuallyResolveRefund: jest.fn(), retryCancellationGatewayRefund: jest.fn() };
  const controller = new OrderFlowController(
    {} as any,
    refundFlow as any,
    {} as any,
    {} as any,
    new ResponseService(),
    {} as any,
    {} as any,
  );

  beforeEach(() => jest.clearAllMocks());

  it('forwards verified payout fields for completed resolution', async () => {
    refundFlow.manuallyResolveRefund.mockResolvedValue({ id: 999, state: 'completed' });
    const dto = Object.assign(new ResolveRefundDto(), {
      target_state: RefundResolvableState.COMPLETED,
      resolution_notes: 'Banco confirmó el egreso',
      payout_reference: 'BANK-999',
      payout_channel: RefundPayoutChannel.BANK_TRANSFER,
    });
    await controller.resolveRefund(3830, 999, dto, { user: { id: 7 } } as any);
    expect(refundFlow.manuallyResolveRefund).toHaveBeenCalledWith(
      3830, 999, 'completed', 'Banco confirmó el egreso', 7,
      'BANK-999', RefundPayoutChannel.BANK_TRANSFER,
    );
  });

  it('retry-gateway asks again on behalf of the signed-in user, with the same roles as resolve', async () => {
    refundFlow.retryCancellationGatewayRefund.mockResolvedValue({ id: 999, state: 'completed' });
    const answer = await controller.retryGatewayRefund(3830, 999, { user: { id: 7 } } as any);
    expect(refundFlow.retryCancellationGatewayRefund).toHaveBeenCalledWith(3830, 999, 7);
    expect(answer).toMatchObject({ data: { id: 999, state: 'completed' } });
    await expect(controller.retryGatewayRefund(3830, 999, {} as any)).rejects.toBeDefined();
    const metadata = (handler: unknown) =>
      Reflect.getMetadataKeys(handler as object).filter((key) => /roles|permissions/i.test(String(key)))
        .map((key) => [key, Reflect.getMetadata(key, handler as object)]);
    expect(metadata(controller.retryGatewayRefund)).toEqual(metadata(controller.resolveRefund));
    expect(metadata(controller.retryGatewayRefund)).toHaveLength(2);
  });

  it('requires reference and channel only for completed, not failed with notes', async () => {
    const completed = Object.assign(new ResolveRefundDto(), {
      target_state: RefundResolvableState.COMPLETED,
      resolution_notes: 'Egreso confirmado',
    });
    const failed = Object.assign(new ResolveRefundDto(), {
      target_state: RefundResolvableState.FAILED,
      resolution_notes: 'El procesador rechazó la reversión',
    });
    expect((await validate(completed)).map((error) => error.property)).toEqual(
      expect.arrayContaining(['payout_reference', 'payout_channel']),
    );
    expect(await validate(failed)).toEqual([]);
  });
});
