import { Prisma } from '@prisma/client';
import { PaymentType } from './dto';
import { OrderFlowService } from './order-flow.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';

describe('OrderFlowService.fastTrackOrder — quién cobró (ticket de venta)', () => {
  const build = (paid: boolean) => {
    let state = paid ? 'processing' : 'created';
    const service = new OrderFlowService(
      { orders: { findFirst: jest.fn(async () => ({ id: 1, state })) }, refunds: { findMany: jest.fn().mockResolvedValue([]) } } as any,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
      id: 1, store_id: 3, order_number: 'O-1', state, delivery_type: 'direct_delivery', shipping_method_id: null,
      grand_total: 100, remaining_balance: paid ? 0 : 100, total_paid: paid ? 100 : 0, payment_form: '1',
      payments: paid ? [{ id: 1, state: 'succeeded', amount: 100 }] : [], order_items: [],
    }));
    const pay = jest.spyOn(service, 'payOrder').mockImplementation(async () => {
      state = 'processing';
      return {} as any;
    });
    const ship = jest.spyOn(service, 'shipOrder').mockImplementation(async () => {
      state = 'shipped';
      return {} as any;
    });
    jest.spyOn(service as any, 'fastTrackIncludes').mockReturnValue({});
    return { service, pay, ship };
  };
  const dto = { payment: { store_payment_method_id: 1 }, confirm_delivery: false } as any;

  it('dice si esta llamada cobró o si la orden ya venía pagada', async () => {
    await expect(build(false).service.fastTrackOrder(1, dto)).resolves.toMatchObject({ payment_applied: true, shipped_now: true });
    const paid = build(true);
    await expect(paid.service.fastTrackOrder(1, dto)).resolves.toMatchObject({ payment_applied: false });
    expect(paid.pay).not.toHaveBeenCalled();
  });

  it('si falla el envío, el error dice que alcanzó a cobrar; sin cobro no lo dice', async () => {
    const detailsOf = async (paid: boolean) => {
      const { service, ship } = build(paid);
      ship.mockRejectedValue(new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_FOR_FLOW_001, undefined, { a: 1 }));
      const error: any = await service.fastTrackOrder(1, dto).catch((e) => e);
      return error.getResponse().details;
    };
    expect(await detailsOf(false)).toMatchObject({ a: 1, payment_applied: true });
    expect(await detailsOf(true)).not.toHaveProperty('payment_applied');
  });

  it('si falla la entrega después de despachar, el error dice que también la despachó', async () => {
    const failed = build(false);
    jest.spyOn(failed.service, 'deliverOrder').mockRejectedValue(new Error('sin conexión'));
    await expect(
      failed.service.fastTrackOrder(1, { ...dto, confirm_delivery: true }),
    ).rejects.toMatchObject({ payment_applied: true, payment_applied_shipped_now: true });
  });

  it('un error de Prisma después de cobrar queda marcado; si falla antes, no', async () => {
    const p2002 = () =>
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' });

    const after = build(false);
    after.ship.mockRejectedValue(p2002());
    await expect(after.service.fastTrackOrder(1, dto)).rejects.toMatchObject({ payment_applied: true });

    const before = build(false);
    before.pay.mockRejectedValue(p2002());
    const error = await before.service.fastTrackOrder(1, dto).catch((e) => e);
    expect(error).not.toHaveProperty('payment_applied');
  });
});

describe('OrderFlowService.fastTrackOrder — confirmación opcional de entrega', () => {
  it('cobra y despacha sin marcar entregada ni finalizar cuando confirm_delivery es false', async () => {
    let state = 'created';
    const payment = {
      store_payment_method_id: 1,
      payment_type: PaymentType.DIRECT,
      amount_received: 100,
    };
    const prisma: any = {
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      orders: {
        findFirst: jest.fn(async () => ({ id: 1, state })),
      },
    };
    const service = new OrderFlowService(
      prisma,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
      id: 1,
      store_id: 3,
      order_number: 'O-1',
      state,
      delivery_type: 'direct_delivery',
      shipping_method_id: null,
      grand_total: 100,
      remaining_balance: 100,
      payment_form: '1',
      payments: [],
      order_items: [],
    }));
    const pay = jest.spyOn(service, 'payOrder').mockImplementation(async () => {
      state = 'processing';
      return {} as any;
    });
    jest.spyOn(service, 'shipOrder').mockImplementation(async () => {
      state = 'shipped';
      return {} as any;
    });
    const deliver = jest.spyOn(service, 'deliverOrder');
    const finish = jest.spyOn(service, 'confirmDelivery');
    jest.spyOn(service as any, 'fastTrackIncludes').mockReturnValue({});

    await service.fastTrackOrder(1, {
      payment,
      confirm_delivery: false,
    } as any);

    expect(pay).toHaveBeenCalledWith(1, payment, {
      strictKitchenPending: true,
      deferFinish: true,
    });
    expect(state).toBe('shipped');
    expect(deliver).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });
});
