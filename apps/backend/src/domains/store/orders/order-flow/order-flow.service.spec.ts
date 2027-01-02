import { LEFT_TO_DISPATCH_NOTE_SELECT } from '../../dispatch-notes/utils/pending-order-lines.util';
import { AUTO_DELIVERY_EVENT } from '../../kitchen-fire/auto-delivery.util';
import { RequestContextService } from '@common/context/request-context.service';
import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  FINISH_PENDING_MAX_ATTEMPTS,
  OrderFlowService,
  isActualCodTender,
  isManualConfirmationPending,
  IN_STORE_NOTE_WHERE,
} from './order-flow.service';
import { OrderFlowController } from './order-flow.controller';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { PaymentError, PaymentErrorCodes } from '../../payments/utils/payment-errors';
import { PaymentType } from './dto';
import { isCreditSaleWithAbono } from './order-action-policy.util';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import {
  createPrismaMock,
  mockRequestContext,
  PrismaMock,
} from 'src/testing/prisma-mock';
import { buildOrder, buildPayment } from 'src/testing/money-fixtures';

describe('COD settlement tender', () => {
  it('accepts cash, bank transfer and seeded datáfono; rejects COD itself and Stripe card', () => {
    expect(isActualCodTender({ type: 'cash', processing_mode: 'DIRECT' })).toBe(true);
    expect(isActualCodTender({ type: 'bank_transfer', processing_mode: 'ONLINE' })).toBe(true);
    expect(isActualCodTender({ type: 'voucher', processing_mode: 'ONLINE' })).toBe(true);
    expect(isActualCodTender({ type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' })).toBe(false);
    expect(isActualCodTender({ type: 'card', processing_mode: 'ONLINE' })).toBe(false);
  });
});

describe('OrderFlowService.payOrder — reserva del draft tras el claim POS (E.2)', () => {
  const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };

  const harness = (
    consumedAtFire = false,
    initialState = 'draft',
    existingPayments: Array<{ state: string; amount: number }> = [],
  ) => {
    let state = initialState;
    const reservations: Array<{ product_id: number; status: string }> = [];
    const events: Array<string> = [];
    const stateUpdates: Array<{ state: string; metadata: Record<string, unknown> }> = [];
    // Compartido entre `tx` y `prismaMock`: `createLegPayments`/`cancelLegPayments`
    // ahora corren dentro de `this.prisma.$transaction(async (tx) => …)`, así
    // que `tx.payments` debe ser el MISMO mock que `prismaMock.payments` (el
    // que otras rutas no transaccionales y las aserciones de los tests leen).
    const paymentsMock: any = {
      create: jest.fn(async () => { events.push('payment'); return { id: 99, gateway_response: {} }; }),
      update: jest.fn(async () => ({ id: 99, state: 'cancelled' })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      // QUI-1519 — relee la fila confirmada en sitio.
      findFirst: jest.fn(async ({ where }: any) => ({ id: where.id, gateway_response: {} })),
      // B8/B4 — pre-chequeo de delivered/finished: pagos liquidados.
      count: jest.fn(async () => events.filter((e) => e === 'payment').length),
    };
    const tx: any = {
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn(async () => [{ id: 1, state }]),
      orders: {
        findFirst: jest.fn(async () => ({
          id: 1,
          store_id: 4,
          order_items: [{
            product_id: 701,
            product_variant_id: null,
            quantity: 2,
            inventory_consumed_at_fire: consumedAtFire,
            products: { id: 701, track_inventory: true, product_type: 'product' },
          }],
        })),
        update: jest.fn(async ({ data }: any) => { state = data.state; return { id: 1, state }; }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.state !== state || where.store_id !== 4) return { count: 0 };
          state = data.state;
          return { count: 1 };
        }),
      },
      stock_reservations: {
        findFirst: jest.fn(async () => reservations.find((row) => row.status === 'active') ?? null),
        // promoteDraftToCreated reads the order's own active rows once. This
        // fixture's single line always demands 2 (item.quantity); an existing
        // active row is treated as covering the full demand.
        findMany: jest.fn(async () =>
          reservations.some((row) => row.status === 'active')
            ? [{ product_id: 701, product_variant_id: null, quantity: 2 }]
            : [],
        ),
      },
      payments: paymentsMock,
    };
    const prismaMock: any = {
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (callback: any) => callback(tx)),
      orders: {
        findFirst: jest.fn(async ({ select }: any) => select?.state
          ? { state }
          : { active_financial_split_id: null, delivery_type: 'direct_delivery', shipping_method_id: null, order_items: [{ products: { product_type: 'product' } }] }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.state?.in && !where.state.in.includes(state)) return { count: 0 };
          if (where.state && typeof where.state === 'string' && where.state !== state) return { count: 0 };
          state = data.state;
          return { count: 1 };
        }),
      },
      stock_reservations: {
        count: jest.fn(async () => reservations.filter((row) => row.status === 'active').length),
      },
      store_payment_methods: { findFirst: jest.fn(async () => ({ id: 1, system_payment_method: { type: 'card' } })) },
      payments: paymentsMock,
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const stock: any = {
      getDefaultLocationForProduct: jest.fn(async () => 11),
      reserveStock: jest.fn(async (...args: any[]) => {
        events.push('reserve');
        reservations.push({ product_id: args[0], status: 'active' });
      }),
      releaseReservation: jest.fn(async (productId: number) => {
        const row = reservations.find((reservation) =>
          reservation.product_id === productId && reservation.status === 'active');
        if (row) row.status = 'consumed';
        events.push('release');
      }),
      // Step 4 — `compensateClaimedDraftPayment` now releases a bounded
      // quantity instead of the whole identity, so it never touches an
      // older reservation on the order.
      releaseReservationQuantity: jest.fn(async (
        _refType: string, _refId: number, productId: number,
        _variantId: number | undefined, _quantity: number, _status: string,
        _tx: any, options?: { newestFirst?: boolean },
      ) => {
        const matching = reservations.filter((reservation) =>
          reservation.product_id === productId && reservation.status === 'active');
        const row = options?.newestFirst ? matching.at(-1) : matching[0];
        if (row) row.status = 'consumed';
        events.push('release');
        return 1;
      }),
    };
    const audit: any = { logCustom: jest.fn(async () => undefined) };
    const service = new OrderFlowService(
      prismaMock, {} as any, {} as any,
      { assertSessionForSales: jest.fn() } as any, {} as any, stock,
      {} as any, {} as any, audit,
    );
    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
      id: 1, state, store_id: 4, customer_id: 44, delivery_type: 'direct_delivery',
      grand_total: 100, currency: 'COP', payments: existingPayments,
    }));
    jest.spyOn(service as any, 'appendFlowMetadata').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'updateOrderState').mockImplementation(async (_id: number, nextState: string, metadata: Record<string, unknown> = {}) => {
      stateUpdates.push({ state: nextState, metadata });
      state = nextState;
      return { id: 1, state, ...metadata };
    });
    jest.spyOn(service as any, 'commitCouponUseForOrder').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'generateTransactionId').mockResolvedValue('TXN-1');
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
    jest.spyOn(service as any, 'recordPayOrderCashMovement').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'computeAndPersistEta').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined);
    return { service, prismaMock, tx, stock, audit, reservations, events, stateUpdates, getState: () => state };
  };

  it('reserva antes del pago, mantiene processing durante el cobro y audita el conteo', async () => {
    const h = harness();
    await RequestContextService.runIsolated(
      { store_id: 1, organization_id: 1, user_id: 33, roles: ['cashier'] } as any,
      () => h.service.payOrder(1, DTO),
    );
    expect(h.reservations).toHaveLength(1);
    expect(h.events).toEqual(['reserve', 'payment']);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    // QUI-1284 — cobra quien está autenticado.
    expect((h.prismaMock.payments.create.mock.calls as any)[0][0].data.collected_by_user_id).toBe(33);
    const args = h.stock.reserveStock.mock.calls[0];
    expect(args.slice(0, 6)).toEqual([701, undefined, 11, 2, 'order', 1]);
    expect([args[7], args[8], args[10], args[12]]).toEqual([
      true, h.tx, false, false,
    ]);
    expect(h.audit.logCustom).toHaveBeenCalledWith(
      expect.any(Number), 'order.promoted_to_created', expect.anything(),
      expect.objectContaining({ order_id: 1, reservation_count: 1 }), 1,
    );
    expect(h.getState()).toBe('finished');
    expect(h.stock.releaseReservation).not.toHaveBeenCalled();
  });

  describe('QUI-1351: «Registrar pago» con un pago pendiente que pidió el comensal', () => {
    const arrange = (gateway_response: unknown) => {
      const h = harness(false, 'created');
      const find = h.prismaMock.orders.findFirst;
      const original = find.getMockImplementation();
      find.mockImplementation(async (args: any) => ({
        ...(await original(args)),
        payments: [
          {
            state: 'pending',
            gateway_response,
            store_payment_method: {
              system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' },
            },
          },
        ],
      }));
      return h;
    };
    const as = (h: ReturnType<typeof harness>, user: Record<string, unknown>) =>
      RequestContextService.runIsolated(
        { store_id: 4, organization_id: 1, user_id: 33, ...user } as any,
        () => h.service.payOrder(1, DTO).catch((error: any) => error),
      );
    const waiter = { roles: ['waiter'], permissions: ['store:orders:order_flow:create'] };

    it('el mesero no lo confirma por ese atajo y la orden no se toca', async () => {
      const h = arrange({ table_session_id: 77 });
      expect(await as(h, waiter)).toMatchObject({ errorCode: 'POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001' });
      expect(h.prismaMock.orders.updateMany).not.toHaveBeenCalled();
      expect(h.getState()).toBe('created');
    });

    it('quien maneja caja sí', async () => {
      const h = arrange({ table_session_id: 77 });
      const result = await as(h, { roles: ['cashier'], permissions: ['store:cash_registers:movements'] });
      expect(result).not.toHaveProperty('errorCode');
    });

    it('QUI-1519: lo que avisó un mesero tampoco: avisar no da permiso de cobro', async () => {
      const h = arrange({ reported_payment: { source: 'staff', by_user_id: 33, by_name: 'M', at: 'x' } });
      expect(await as(h, waiter)).toMatchObject({ errorCode: 'POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001' });
      expect(h.getState()).toBe('created');
    });

    it('un pago pendiente que no es de mesa sigue como hoy', async () => {
      const h = arrange({});
      expect(await as(h, waiter)).not.toHaveProperty('errorCode');
    });
  });

  describe('QUI-1519: caja registra lo que avisaron', () => {
    const report = (id: number, methodId: number, amount: number) => ({
      id, state: 'pending', amount, store_payment_method_id: methodId,
      receipt_s3_key: `r/${id}.png`, receipt_uploaded_at: new Date('2026-12-29T10:00:00Z'), gateway_reference: null,
      gateway_response: { reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' } },
      store_payment_method: { system_payment_method: { type: 'card', processing_mode: 'DIRECT' } },
    });
    const run = (h: ReturnType<typeof harness>, dto: Record<string, unknown>) =>
      RequestContextService.runIsolated(
        { store_id: 4, organization_id: 1, user_id: 33, roles: ['cashier'], permissions: ['store:cash_registers:movements'] } as any,
        () => h.service.payOrder(1, { ...DTO, ...dto } as any),
      );

    it('tal cual: confirma ese mismo pago, con su comprobante, sin crear otro', async () => {
      const h = harness(false, 'pending_payment', [report(61, 1, 100) as any]);
      await run(h, { store_payment_method_id: 1 });
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: 61, state: 'pending' }),
        data: expect.objectContaining({ state: 'succeeded' }),
      }));
    });

    it('si caja cambia el método, vale lo que caja confirmó y el aviso se anula', async () => {
      const h = harness(false, 'pending_payment', [report(61, 2, 100) as any]);
      const history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
      (h.service as any).orderHistoryService = history;
      await run(h, { store_payment_method_id: 1 });
      const [{ data }] = (h.prismaMock.payments.create.mock.calls as any)[0];
      expect(data).toMatchObject({ store_payment_method_id: 1, state: 'succeeded' });
      expect(data).not.toHaveProperty('receipt_s3_key');
      expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith({
        where: { id: 61, state: 'pending' },
        data: expect.objectContaining({
          state: 'cancelled',
          gateway_response: expect.objectContaining({ cancellation_reason: 'Caja registró la cuenta de otra forma' }),
        }),
      });
      expect(history.record).toHaveBeenCalledWith(h.prismaMock, expect.objectContaining({
        type: 'payment_cancelled', paymentId: 61, payload: { reported: true, registered_as_payment_id: null },
      }));
    });
  });

  it('COD creates a real cash payment, keeps the original COD origin and voids only its pending marker', async () => {
    const marker = {
      id: 51, state: 'pending', amount: 100,
      store_payment_method: {
        system_payment_method: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' },
      },
    };
    const h = harness(false, 'pending_payment', [marker as any]);
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 1, system_payment_method: { type: 'cash', processing_mode: 'DIRECT', display_name: 'Efectivo' },
    });
    const history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    (h.service as any).orderHistoryService = history;

    await h.service.payOrder(1, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        store_payment_method_id: 1,
        state: 'succeeded',
        gateway_response: expect.objectContaining({
          metadata: expect.objectContaining({
            payment_origin: 'cash_on_delivery',
            original_pending_payment_ids: [51],
          }),
        }),
      }),
    }));
    expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [51] }, state: 'pending' },
      data: expect.objectContaining({ state: 'cancelled' }),
    });
    expect(history.record).toHaveBeenCalledWith(h.tx, expect.objectContaining({
      type: 'payment_registered',
      payload: expect.objectContaining({
        payment_origin: 'cash_on_delivery',
        actual_store_payment_method_id: 1,
      }),
    }));
  });

  it('mesa draft con propina reserva Wompi una vez y expone el id sin duplicar en un segundo flow/pay', async () => {
    const h = harness();
    const order = {
      id: 1,
      store_id: 4,
      customer_id: 44,
      table_session_id: 55,
      delivery_type: 'dine_in',
      subtotal_amount: 100,
      tax_amount: 0,
      grand_total: 100,
      tip_amount: 0,
      currency: 'COP',
    };
    (h.service as any).settingsService = { getSettings: jest.fn().mockResolvedValue({}) };
    const payments: any[] = [];
    jest.spyOn(h.service as any, 'getOrder').mockImplementation(async () => ({
      ...order,
      stores: { industries: ['restaurant'] },
      state: h.getState(),
      payments,
    }));
    h.prismaMock.orders.update = jest.fn(async ({ data }: any) => {
      Object.assign(order, data);
      return { ...order };
    });
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 1,
      system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
    });
    h.prismaMock.payments.create.mockImplementation(async ({ data }: any) => {
      const payment = {
        id: 99,
        ...data,
        store_payment_method: {
          system_payment_method: { type: 'wompi' },
        },
      };
      payments.push(payment);
      h.events.push('payment');
      return payment;
    });
    const dto = {
      store_payment_method_id: 1,
      payment_type: PaymentType.ONLINE,
      payment_reference: 'untrusted-client-reference',
      tip_type: 'percentage' as const,
      tip_value: 10,
    };

    const reserved = await h.service.payOrder(1, dto);

    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ tip_amount: 10, grand_total: 110 }),
    });
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 110,
        state: 'pending',
        gateway_reference: null,
        gateway_response: { payment_type: 'online' },
      }),
    });
    expect(reserved.payment).toEqual({ id: 99, transaction_id: 'TXN-1' });
    expect(h.getState()).toBe('pending_payment');
    expect(h.reservations).toHaveLength(1);
    expect(h.events).toEqual(['reserve', 'payment']);

    const retryError = await h.service.payOrder(1, dto).catch((failure) => failure);
    expect(retryError).toBeInstanceOf(VendixHttpException);
    expect(retryError.errorCode).toBe(ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001.code);
    expect(h.getState()).toBe('pending_payment');
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.orders.update).toHaveBeenCalledTimes(1);
    expect(h.reservations).toHaveLength(1);
  });

  it.each([
    ['antes de escribir estado', false],
    ['después de escribir estado (historial)', true],
  ])('reserva digital: fallo %s anula sólo el pending nuevo y restaura el draft', async (_label, stateWritten) => {
    const h = harness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 1,
      system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
    });
    h.tx.payments.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const updateState = (h.service as any).updateOrderState as jest.Mock;
    updateState.mockImplementationOnce(async () => {
      if (stateWritten) {
        await h.prismaMock.orders.updateMany({
          where: { id: 1, state: 'processing' },
          data: { state: 'pending_payment' },
        });
      }
      throw new Error('state/history write failed');
    });

    await expect(h.service.payOrder(1, {
      store_payment_method_id: 1,
      payment_type: PaymentType.ONLINE,
    })).rejects.toThrow('state/history write failed');

    expect(h.tx.payments.updateMany).toHaveBeenCalledWith({
      where: { id: 99, order_id: 1, state: 'pending' },
      data: expect.objectContaining({ state: 'cancelled' }),
    });
    expect(h.getState()).toBe('draft');
    expect(h.reservations.filter((row) => row.status === 'active')).toHaveLength(0);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);

    await h.service.payOrder(1, {
      store_payment_method_id: 1,
      payment_type: PaymentType.ONLINE,
    });
    expect(h.getState()).toBe('pending_payment');
    expect(h.reservations.filter((row) => row.status === 'active')).toHaveLength(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(2);
  });

  it('si la compensación falla tras escribir pending_payment, el retry no crea otra reserva', async () => {
    const h = harness(false, 'created');
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 1,
      system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
    });
    let reserved: any;
    jest.spyOn(h.service as any, 'getOrder').mockImplementation(async () => ({
      id: 1,
      state: h.getState(),
      store_id: 4,
      customer_id: 44,
      delivery_type: 'direct_delivery',
      grand_total: 100,
      currency: 'COP',
      payments: reserved ? [reserved] : [],
    }));
    h.prismaMock.payments.create.mockImplementation(async ({ data }: any) => {
      reserved = {
        id: 99,
        ...data,
        store_payment_method: { system_payment_method: { type: 'wompi' } },
      };
      return reserved;
    });
    h.tx.payments.updateMany = jest.fn().mockRejectedValue(new Error('cannot cancel pending row'));
    ((h.service as any).updateOrderState as jest.Mock).mockImplementationOnce(async () => {
      await h.prismaMock.orders.updateMany({
        where: { id: 1, state: 'processing' },
        data: { state: 'pending_payment' },
      });
      throw new Error('history failed');
    });
    const dto = { store_payment_method_id: 1, payment_type: PaymentType.ONLINE };

    await expect(h.service.payOrder(1, dto)).rejects.toThrow('history failed');
    expect(h.getState()).toBe('pending_payment');
    expect(reserved.state).toBe('pending');

    const retryError = await h.service.payOrder(1, dto).catch((failure) => failure);
    expect(retryError).toBeInstanceOf(VendixHttpException);
    expect(retryError.errorCode).toBe(ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001.code);
    expect(h.getState()).toBe('pending_payment');
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
  });

  it('segundo submit no reserva ni cobra y conserva el 409 tipado', async () => {
    const h = harness();
    await h.service.payOrder(1, DTO);
    const order = await (h.service as any).getOrder(1);
    jest.spyOn(h.service as any, 'getOrder').mockResolvedValue({
      ...order, payments: [{ id: 99, state: 'succeeded', amount: order.grand_total, withheld_amount: 0 }],
    });
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(error.getStatus()).toBe(409);
    expect(h.stock.reserveStock).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
  });

  it('rechaza draft ya pagado después del claim sin reservar ni crear otro pago', async () => {
    const h = harness(false, 'draft', [{ state: 'succeeded', amount: 60 }, { state: 'captured', amount: 40 }]);
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_PAY_ALREADY_PAID_001');
    expect(error.getStatus()).toBe(409);
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: 'processing' }),
    }));
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.stock.reserveStock).not.toHaveBeenCalled();
    expect(h.stock.releaseReservation).not.toHaveBeenCalled();
    expect(h.getState()).toBe('draft');
  });

  it('rechaza orden created ya pagada y revierte el claim sin crear otro pago', async () => {
    const h = harness(false, 'created', [{ state: 'succeeded', amount: 100 }]);
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error.errorCode).toBe('ORD_PAY_ALREADY_PAID_001');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.getState()).toBe('created');
  });

  it.each(['created', 'shipped', 'pending_payment'] as const)(
    'método de pago inválido restaura %s tras el claim, sin pago ni finish',
    async (state) => {
      const h = harness(false, state);
      h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(null);

      await expect(h.service.payOrder(1, DTO)).rejects.toMatchObject({
        errorCode: 'ORD_FLOW_PAYMENT_FAILED_001',
        response: expect.objectContaining({
          details: expect.objectContaining({ stage: 'payment_method_not_found' }),
        }),
      });
      expect(h.getState()).toBe(state);
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
      expect(h.stateUpdates).toEqual([]);
    },
  );

  it('rechaza orden shipped ya saldada y conserva su estado logístico', async () => {
    const h = harness(false, 'shipped', [{ state: 'captured', amount: 40 }, { state: 'succeeded', amount: 60 }]);
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_PAY_ALREADY_PAID_001');
    expect(error.getStatus()).toBe(409);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.getState()).toBe('shipped');
  });

  it('no reclama processing ni cobra otra vez una orden saldada', async () => {
    const h = harness(false, 'processing', [{ state: 'succeeded', amount: 100 }]);
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.getState()).toBe('processing');
  });

  it('dos flow/pay concurrentes sobre created crean solo un pago', async () => {
    const h = harness(false, 'created');
    const results = await Promise.allSettled([
      h.service.payOrder(1, DTO),
      h.service.payOrder(1, DTO),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      reason: expect.objectContaining({ errorCode: 'ORD_FLOW_PAYMENT_FAILED_001' }),
    });
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.getState()).toBe('finished');
  });

  it('permite un abono parcial y cobra solo el saldo pendiente', async () => {
    const h = harness(false, 'created', [{ state: 'succeeded', amount: 40 }]);
    const result = await h.service.payOrder(1, DTO);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 60, state: 'succeeded' }),
    }));
    expect(h.stateUpdates).toContainEqual({
      state: 'finished',
      metadata: expect.objectContaining({ total_paid: 100, remaining_balance: 0 }),
    });
    expect(result.order).toEqual(expect.objectContaining({ total_paid: 100, remaining_balance: 0 }));
    expect(h.getState()).toBe('finished');
  });

  it('restaura shipped y proyecta el saldo al cobrar el remanente', async () => {
    const h = harness(false, 'shipped', [{ state: 'captured', amount: 40 }]);
    h.prismaMock.orders.findFirst.mockImplementation(async () => ({
      id: 1, state: h.getState(), total_paid: 100, remaining_balance: 0,
    }));
    const result = await h.service.payOrder(1, DTO);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 60, state: 'succeeded' }),
    }));
    expect(h.stateUpdates).toContainEqual({
      state: 'shipped',
      metadata: { total_paid: 100, remaining_balance: 0 },
    });
    expect(result.order).toEqual(expect.objectContaining({ total_paid: 100, remaining_balance: 0 }));
    expect(h.getState()).toBe('shipped');
  });

  it('B1b: cobra una orden delivered, la deja delivered saldada y NO emite la factura POS (se emite al finalizar)', async () => {
    const h = harness(false, 'delivered', [{ state: 'succeeded', amount: 40 }]);
    h.prismaMock.orders.findFirst.mockImplementation(async () => ({
      id: 1, state: h.getState(), total_paid: 100, remaining_balance: 0,
    }));

    const result = await h.service.payOrder(1, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 60, state: 'succeeded' }),
    }));
    // Settles money on `delivered` — never advances to `finished` (that is
    // `confirmDelivery`/`finishOrder`'s job, not `payOrder`'s).
    expect(h.stateUpdates).toContainEqual({
      state: 'delivered',
      metadata: expect.objectContaining({ total_paid: 100, remaining_balance: 0 }),
    });
    expect(h.stateUpdates.some((u) => u.state === 'finished')).toBe(false);
    expect((h.service as any).emitPosSaleCompletedIfFullyPaid).not.toHaveBeenCalled();
    expect(result.order).toEqual(expect.objectContaining({ total_paid: 100, remaining_balance: 0 }));
    expect(h.getState()).toBe('delivered');
  });

  it('consumo previo en cocina evita reservar el plato otra vez', async () => {
    const h = harness(true);
    await h.service.payOrder(1, DTO);
    expect(h.stock.reserveStock).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
  });

  it('suma dos líneas del mismo producto y reserva solo la diferencia pendiente', async () => {
    const h = harness();
    h.tx.orders.findFirst.mockResolvedValueOnce({
      id: 1,
      store_id: 4,
      order_items: [
        { product_id: 701, product_variant_id: null, quantity: 2,
          products: { id: 701, name: 'MODELO', track_inventory: true, product_type: 'physical' } },
        { product_id: 701, product_variant_id: null, quantity: 3,
          products: { id: 701, name: 'MODELO', track_inventory: true, product_type: 'physical' } },
      ],
    });
    h.tx.stock_reservations.findMany.mockResolvedValueOnce([{ product_id: 701, product_variant_id: null, quantity: 2 }]);
    const validator = {
      assertLinesAvailable: jest.fn().mockResolvedValue([]),
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — strict
      // default (allowOversell=false) preserves this assertion byte-for-byte.
      resolveInventoryPolicy: jest.fn().mockResolvedValue({
        allowOversell: false,
        allowIngredientOveruse: true,
      }),
    };
    (h.service as any).stockValidator = validator;

    await h.service.payOrder(1, DTO);

    expect(validator.assertLinesAvailable).toHaveBeenCalledWith(
      [expect.objectContaining({ product_id: 701, quantity: 5 })],
      { orderId: 1, tx: h.tx, allowOversell: false },
    );
    expect(h.stock.reserveStock).toHaveBeenCalledTimes(1);
    expect(h.stock.reserveStock.mock.calls[0][3]).toBe(3);
  });

  it('promoción del borrador reparte el top-up entre bodegas vendibles', async () => {
    const h = harness();
    (h.service as any).sellableStockAllocator = {
      allocateForLine: jest.fn().mockResolvedValue({
        slices: [{ location_id: 11, quantity: 1 }, { location_id: 12, quantity: 1 }],
        allocated: 2, available: 2, shortfall: 0,
      }),
    };

    await h.service.payOrder(1, DTO);

    expect(h.stock.reserveStock).toHaveBeenCalledTimes(2);
    expect(h.stock.reserveStock.mock.calls.map((args: any[]) => [args[2], args[3]]))
      .toEqual([[11, 1], [12, 1]]);
  });

  it('faltante al promover bloquea antes de reservar o crear el pago', async () => {
    const h = harness();
    (h.service as any).stockValidator = {
      assertLinesAvailable: jest.fn().mockRejectedValue(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
          'Stock insuficiente para MODELO', { items: [{ product_name: 'MODELO', requested: 2, available: 0 }] }),
      ),
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — strict
      // default (allowOversell=false): the guard above still throws.
      resolveInventoryPolicy: jest.fn().mockResolvedValue({
        allowOversell: false,
        allowIngredientOveruse: true,
      }),
    };

    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(error.getResponse()).toMatchObject({ details: {
      cause_code: 'INV_STOCK_INSUFFICIENT_LINES',
      items: [expect.objectContaining({ product_name: 'MODELO' })],
    } });
    expect(h.stock.reserveStock).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('si falla la infraestructura de reserva, no cobra y restaura el draft', async () => {
    const h = harness();
    h.stock.reserveStock.mockRejectedValueOnce(new Error('db unavailable'));
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.reservations).toHaveLength(0);
    expect(h.getState()).toBe('draft');
  });

  it('método de pago inexistente libera solo la reserva del draft y restaura claim', async () => {
    const h = harness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValueOnce(null);
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 1, 701, undefined, 2, 'cancelled', h.tx,
      { newestFirst: true },
    );
    expect(h.reservations[0].status).toBe('consumed');
    expect(h.getState()).toBe('draft');
  });

  it('efectivo corto libera y restaura sin crear pago', async () => {
    const h = harness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValueOnce({
      id: 1, system_payment_method: { type: 'cash' },
    });
    const error = await h.service.payOrder(1, { ...DTO, amount_received: 50 }).catch((failure) => failure);
    // PLAN-pago-multimetodo-pendientes paso 3 — el efectivo corto lo rechaza
    // el normalizador (`PAY_MULTI_TENDER_CASH_INSUFFICIENT`, rechazo de
    // VALIDACIÓN de payload) y se relanza SIN envolver: 400 de superficie,
    // ya NO el 409 `ORD_FLOW_PAYMENT_FAILED_001`. La restauración (liberar la
    // reserva del draft) es igual para cualquier error, sin depender del código.
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAY_MULTI_TENDER_CASH_INSUFFICIENT');
    expect(error.getStatus()).toBe(400);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(h.reservations[0].status).toBe('consumed');
    expect(h.getState()).toBe('draft');
  });

  it('fallo al crear el pago libera la reserva y mantiene el draft cobrable', async () => {
    const h = harness();
    h.prismaMock.payments.create.mockRejectedValueOnce(new Error('payment db unavailable'));
    await expect(h.service.payOrder(1, DTO)).rejects.toThrow('payment db unavailable');
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(h.reservations[0].status).toBe('consumed');
    expect(h.getState()).toBe('draft');
  });

  it('finish bloqueado compensa el pago y libera la reserva nueva', async () => {
    const h = harness();
    jest.spyOn(h.service as any, 'updateOrderState').mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.INV_STOCK_002),
    );
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(h.prismaMock.payments.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 99 }, data: expect.objectContaining({ state: 'cancelled' }),
    }));
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(h.reservations[0].status).toBe('consumed');
    expect(h.getState()).toBe('draft');
  });

  it('B13 — cocina pendiente en cobro directo: conserva el pago y deja la orden en processing', async () => {
    const h = harness();
    jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValueOnce(true);
    jest.spyOn(h.service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);
    await h.service.payOrder(1, DTO);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.update).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: 'cancelled' }),
    }));
    expect(h.getState()).toBe('processing');
    expect(h.stateUpdates.at(-1)?.metadata).toEqual(expect.objectContaining({ paid_at: expect.any(Date) }));
  });

  it('cocina pendiente en modo estricto (fastTrackOrder) cancela el pago y libera la reserva nueva', async () => {
    const h = harness();
    jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValueOnce(true);
    const error = await h.service
      .payOrder(1, DTO, { strictKitchenPending: true })
      .catch((failure) => failure);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(h.prismaMock.payments.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 99 }, data: expect.objectContaining({ state: 'cancelled' }),
    }));
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(h.reservations[0].status).toBe('consumed');
    expect(h.getState()).toBe('draft');
  });

  it('no libera una reserva activa que ya existía antes de promover el draft', async () => {
    const h = harness();
    h.reservations.push({ product_id: 701, status: 'active' });
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValueOnce(null);
    await h.service.payOrder(1, DTO).catch(() => undefined);
    expect(h.stock.reserveStock).not.toHaveBeenCalled();
    expect(h.stock.releaseReservation).not.toHaveBeenCalled();
    expect(h.reservations[0].status).toBe('active');
    expect(h.getState()).toBe('draft');
  });

  it('al compensar un top-up conserva la reserva anterior y libera sólo la nueva', async () => {
    const h = harness();
    h.reservations.push({ product_id: 701, status: 'active' });
    h.tx.orders.findFirst.mockResolvedValueOnce({
      id: 1, store_id: 4,
      order_items: [{ product_id: 701, product_variant_id: null, quantity: 5,
        products: { id: 701, name: 'MODELO', track_inventory: true, product_type: 'physical' } }],
    });
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValueOnce(null);

    await expect(h.service.payOrder(1, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_FLOW_PAYMENT_FAILED_001',
    });

    expect(h.stock.reserveStock.mock.calls[0][3]).toBe(3);
    expect(h.stock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 1, 701, undefined, 3, 'cancelled', h.tx, { newestFirst: true },
    );
    expect(h.reservations[0].status).toBe('active');
    expect(h.reservations[1].status).toBe('consumed');
  });

  it('ERR-33 postcommit conserva el pago succeeded y la reserva activa', async () => {
    const h = harness();
    jest.spyOn(h.service as any, 'projectPaidOrderToTable').mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001),
    );
    const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
    expect(error.errorCode).toBe('POS_TABLE_SESSION_PROJECTION_FAILED_001');
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.update).not.toHaveBeenCalled();
    expect(h.stock.releaseReservation).not.toHaveBeenCalled();
    expect(h.reservations[0].status).toBe('active');
    expect(h.getState()).toBe('finished');
  });

  it('la promoción independiente de mesa/split sigue dejando created', async () => {
    const h = harness();
    const promoted = await (h.service as any).promoteDraftToCreated(1, 4);
    expect(promoted).toBe(true);
    expect(h.getState()).toBe('created');
    expect(h.reservations).toHaveLength(1);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  // no-overselling-stock-guard-plan.md, BUG 1 (2026-09-26): la misma clase
  // de defecto que en `payments.service.ts` — el bucle de `groups` sólo
  // excluía `inventory_consumed_at_fire` (cocina) y los platos que van a
  // KDS, nunca una línea ya ENTREGADA (`inventory_committed=true`, stock ya
  // descontado por `commitOrderLines`, reserva ya consumida) ni una línea
  // CANCELADA (reserva ya liberada por `cancelOrderItem`). Una mesa con
  // ambas volvía a demandarlas al promover el draft a `created` (justo
  // antes de cobrar) y podía 409 con `INV_STOCK_INSUFFICIENT_LINES` aunque
  // el faltante real fuera cero — no queda nada que reclamar de ninguna de
  // las dos.
  it('BUG 1: una línea entregada o cancelada no se re-demanda ni se re-reserva al promover el draft', async () => {
    const tx: any = {
      $queryRaw: jest.fn(async () => [{ id: 1, state: 'draft' }]),
      orders: {
        findFirst: jest.fn(async () => ({
          id: 1,
          store_id: 4,
          order_items: [
            {
              product_id: 701, product_variant_id: null, quantity: 5,
              inventory_committed: true, cancelled_at: null,
              products: { id: 701, name: 'MODELO', track_inventory: true, product_type: 'physical' },
            },
            {
              product_id: 702, product_variant_id: null, quantity: 3,
              inventory_committed: false, cancelled_at: new Date(),
              products: { id: 702, name: 'OTRO', track_inventory: true, product_type: 'physical' },
            },
          ],
        })),
        update: jest.fn(async ({ data }: any) => ({ id: 1, state: data.state })),
      },
      stock_reservations: { findMany: jest.fn(async () => []) },
    };
    const prisma: any = { $transaction: jest.fn(async (cb: any) => cb(tx)) };
    const stockLevelManager: any = {
      reserveStock: jest.fn(),
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(11),
    };
    // Sonda: si el fix no excluyera las dos líneas ya asentadas, `groups`
    // llegaría con demanda > 0 y este mock rechazaría con el mismo 409 que
    // produciría un stock realmente en 0.
    const assertLinesAvailable = jest.fn().mockImplementation((lines: any[]) => {
      if (lines.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
          'Stock insuficiente',
          {
            items: lines.map((l: any) => ({
              product_name: l.product_name, requested: l.quantity, available: 0,
            })),
          },
        );
      }
      return Promise.resolve([]);
    });
    const stockValidator: any = {
      resolveInventoryPolicy: jest.fn().mockResolvedValue({
        allowOversell: false, allowIngredientOveruse: true,
      }),
      assertLinesAvailable,
    };
    const audit: any = { logCustom: jest.fn() };

    const service = new OrderFlowService(
      prisma, {} as any, {} as any, {} as any, {} as any,
      stockLevelManager, {} as any, {} as any, audit,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      stockValidator,
    );
    jest.spyOn(service as any, 'updateOrderState').mockResolvedValue(undefined);

    const promoted = await (service as any).promoteDraftToCreated(1, 4);

    expect(promoted).toBe(true);
    expect(assertLinesAvailable).not.toHaveBeenCalled();
    expect(stockLevelManager.reserveStock).not.toHaveBeenCalled();
  });

  describe('anticipo retenido de la estación (QUI-1169 r1)', () => {
    const sessionPay = (sessionId: number | null) => {
      const h = harness();
      let applied = 0;
      (h.service as any).getOrder.mockImplementation(async () => ({
        id: 1, state: h.getState(), store_id: 4, customer_id: 44, delivery_type: 'direct_delivery',
        grand_total: 500, currency: 'COP', service_session_id: sessionId,
        payments: applied ? [{ state: 'succeeded', amount: applied }] : [],
      }));
      h.prismaMock.service_budgets = { findFirst: jest.fn(async () => ({ amount: 500, currency: 'COP', is_system: true })) };
      const serviceSessions = {
        // r3: read-only preview first; the deposit is applied only after the charge validated.
        previewHeldDepositOnCharge: jest.fn(async () => ({ applicable: applied ? 0 : 200 })),
        applyHeldDepositOnCharge: jest.fn(async () => {
          applied = 200;
          return { applied: 200 };
        }),
      };
      // Lazy services resolved through ModuleRef: the station sessions (deposit) and the table projection (no-op).
      const tableSessions = { projectOrderPaymentToTableSession: jest.fn(async () => undefined) };
      (h.service as any).moduleRef = {
        get: jest.fn((token: { name?: string }) => (token?.name === 'ServiceSessionsService' ? serviceSessions : tableSessions)),
      };
      return { h, serviceSessions };
    };

    it('la cuenta de una sesión con anticipo cobrada por flow/pay (Órdenes/POS) cobra solo el saldo', async () => {
      const { h, serviceSessions } = sessionPay(77);
      await h.service.payOrder(1, DTO);
      expect(serviceSessions.applyHeldDepositOnCharge).toHaveBeenCalledWith(1);
      expect(serviceSessions.applyHeldDepositOnCharge).toHaveBeenCalledTimes(1);
      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(300);
    });

    it('r3: con la caja cerrada el cobro se rechaza y el anticipo NO queda aplicado', async () => {
      const { h, serviceSessions } = sessionPay(77);
      jest.spyOn(h.service as any, 'resolveCashSessionForSale').mockRejectedValue(
        new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      );
      const error = await h.service.payOrder(1, DTO).catch((failure) => failure);
      expect(error?.response?.error_code ?? error?.errorCode).toBe('CASH_SESSION_REQUIRED_001');
      expect(serviceSessions.previewHeldDepositOnCharge).toHaveBeenCalledWith(1);
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('r3: tramos que no suman el saldo rechazan el cobro sin aplicar el anticipo', async () => {
      const { h, serviceSessions } = sessionPay(77);
      h.prismaMock.store_payment_methods.findMany = jest.fn(async () => [{ id: 1, system_payment_method: { type: 'card' } }]);
      const error = await h.service
        .payOrder(1, { ...DTO, payments: [{ store_payment_method_id: 1, amount: 100 }] })
        .catch((failure) => failure);
      expect(String(error?.response?.error_code ?? error?.errorCode)).toMatch(/^PAY_/);
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('no regresión: una orden sin sesión cobra igual que antes y no toca el anticipo', async () => {
      const { h, serviceSessions } = sessionPay(null);
      await h.service.payOrder(1, DTO);
      expect(serviceSessions.previewHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(500);
    });
  });
});

describe('OrderFlowService.confirmDelivery — platos pendientes (E.4)', () => {
  // QUI-892: el bloqueo se calcula sobre la ÚLTIMA fila de cada línea no cancelada.
  const pendingLines = [
    { id: 11, product_name: 'Hamburguesa', kitchen_ticket_items: [{ status: 'ready', quantity: 2, variant_label: 'Grande' }] },
    { id: 12, product_name: 'Papas', kitchen_ticket_items: [{ status: 'in_preparation', quantity: 1, variant_label: null }] },
  ];

  const harness = (state: string, lines: any[]) => {
    const prisma: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: { findMany: jest.fn().mockResolvedValue(lines) },
    };
    const service = new OrderFlowService(
      prisma, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({ id: 1, state });
    const updateState = jest.spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });
    return { service, prisma, updateState };
  };

  it.each(['processing', 'delivered'])(
    'rechaza finalizar desde %s con lista de platos accionable',
    async (state) => {
      const { service, prisma, updateState } = harness(state, pendingLines);
      await expect(service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
        response: expect.objectContaining({
          details: {
            pending_items: [
              { order_item_id: 11, product_name: 'Hamburguesa', variant_label: 'Grande', quantity: 2, status: 'ready' },
              { order_item_id: 12, product_name: 'Papas', variant_label: null, quantity: 1, status: 'in_preparation' },
            ],
          },
        }),
      });
      expect(prisma.order_items.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ order_id: 1, cancelled_at: null }),
      }));
      expect(updateState).not.toHaveBeenCalled();
    },
  );

  it.each(['processing', 'delivered'])(
    'finaliza desde %s cuando no quedan platos pendientes',
    async (state) => {
      const { service, updateState } = harness(state, []);
      await expect(service.confirmDelivery(1)).resolves.toMatchObject({ state: 'finished' });
      expect(updateState).toHaveBeenCalledWith(1, 'finished', expect.objectContaining({ finished_at: expect.any(Date) }));
    },
  );

  it('QUI-892: línea con fila vieja pendiente y última delivered NO bloquea', async () => {
    // La query ya trae solo la última fila (orderBy id desc, take 1): la vieja no llega.
    const { service, updateState } = harness('processing', [
      { id: 11, product_name: 'Hamburguesa', kitchen_ticket_items: [{ status: 'delivered', quantity: 1, variant_label: null }] },
    ]);
    await expect(service.confirmDelivery(1)).resolves.toMatchObject({ state: 'finished' });
    expect(updateState).toHaveBeenCalled();
  });

  it('QUI-892: línea reenviada con última fila pending sí bloquea', async () => {
    const { service } = harness('processing', [
      { id: 11, product_name: 'Hamburguesa', kitchen_ticket_items: [{ status: 'pending', quantity: 1, variant_label: null }] },
    ]);
    await expect(service.confirmDelivery(1)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
  });

  it('no consulta cocina ni muta un estado no finalizable', async () => {
    const { service, prisma, updateState } = harness('refunded', pendingLines);
    await expect(service.confirmDelivery(1)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order_items.findMany).not.toHaveBeenCalled();
    expect(updateState).not.toHaveBeenCalled();
  });
});

/**
 * Regresión de la compensación de pago en {@link OrderFlowService.payOrder}
 * rama `direct → finished` (POS).
 *
 * El pago (`state:'succeeded'`) se crea ANTES del finish. Si el finish bloquea
 * por stock insuficiente (`INV_STOCK_002`) o seriales faltantes
 * (`SERIAL_REQUIRED_001`), la orden queda `created` y ese pago quedaría
 * HUÉRFANO. Regla de negocio (confirmada): mantener + compensar → anular el
 * pago (`state:'cancelled'` + razón, preservando auditoría) y propagar el 409.
 *
 * El guard de cocina (`ORDER_HAS_PENDING_KITCHEN_ITEMS`) NO compensa: ahí
 * retener el pago es intencional. La compensación es exclusiva del throw de
 * `updateOrderState('finished')`.
 */
describe('OrderFlowService — compensación de pago POS cuando el finish bloquea', () => {
  let service: OrderFlowService;
  let prismaMock: any;
  let projectTablePayment: jest.Mock;
  let emitSessionPaid: jest.Mock;

  const buildOrder = () => ({
    id: 1,
    state: 'created',
    delivery_type: 'direct_delivery', // → requiresFulfillment=false → intenta finished
    grand_total: 4000,
    currency: 'COP',
    store_id: 4,
  });

  const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };

  const CREATED_PAYMENT = {
    id: 999,
    gateway_response: { payment_type: 'direct' },
  };

  beforeEach(() => {
    projectTablePayment = jest.fn().mockResolvedValue(null);
    emitSessionPaid = jest.fn();
    prismaMock = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      store_payment_methods: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 1, system_payment_method: { type: 'card' } }),
      },
      payments: {
        create: jest.fn().mockResolvedValue(CREATED_PAYMENT),
        update: jest.fn().mockResolvedValue({}),
      },
      // Round 1 MAJOR #13: payOrder ahora llama commitCouponUseForOrder
      // después de cada pago creado. La orden mockeada (buildOrder) NO trae
      // `coupon_id`, así que el primer findFirst devuelve `null` y el método
      // retorna sin tocar cupones. Mock explícito para evitar TypeErrors.
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        // Fix v2 (race-claim FB-10): `payOrder` reclama la orden con
        // `orders.updateMany` ANTES de leerla. Sin este mock el describe
        // cae con `updateMany is not a function` (roto desde el PR que metió
        // el claim, sin relación con el seam cancelOrderItem). `count: 1`
        // = la orden era pagable y el flujo sigue a la rama que el test
        // espía (`updateOrderState`).
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // CP-POS-MODAL-SCOPE-001 / C.4: `payOrder` exige cliente salvo escape
      // hatch `pos.allow_anonymous_sales`. La orden mockeada no trae
      // `customer_id`; sin este mock el describe cae con
      // `store_settings.findFirst is not a function` (misma staleness que
      // el claim de arriba). Se permite anónimo para preservar la ruta que
      // el test ejercita desde su creación.
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { pos: { allow_anonymous_sales: true } },
        }),
      },
      coupon_uses: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      coupons: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    // `createLegPayments`/`cancelLegPayments` corren dentro de
    // `this.prisma.$transaction(async (tx) => …)`; el mock resuelve el
    // callback contra el mismo `prismaMock`, así que `tx.payments` es el
    // mock que estos tests ya assertan sobre `prismaMock.payments`.
    prismaMock.$transaction = jest.fn(async (callback: any) => callback(prismaMock));

    // 9 args del constructor (incluye AuditService — F.2). Sólo `prisma`
    // se ejercita directamente; el resto se espía o no se alcanza en la
    // rama de bloqueo.
    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      { assertSessionForSales: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined,
      undefined,
      { get: jest.fn(() => ({ projectOrderPaymentToTableSession: projectTablePayment, emitSessionPaid })) } as any,
    );

    // Aísla la rama: métodos privados/colaboradores reducidos a stubs.
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(buildOrder());
    jest
      .spyOn(service as any, 'generateTransactionId')
      .mockResolvedValue('TXN-1');
    jest
      .spyOn(service as any, 'hasPendingKitchenItems')
      .mockResolvedValue(false);
    jest.spyOn(service as any, 'validateTransition').mockReturnValue(undefined);
    jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'computeAndPersistEta')
      .mockResolvedValue(undefined);
  });

  it('finish → INV_STOCK_002: anula el pago succeeded y re-lanza el 409', async () => {
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockRejectedValue(new VendixHttpException(ErrorCodes.INV_STOCK_002));

    await expect(service.payOrder(1, DTO)).rejects.toBeInstanceOf(
      VendixHttpException,
    );

    // Pago creado y luego anulado con razón de auditoría → sin pago huérfano.
    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 999 },
      data: expect.objectContaining({
        state: 'cancelled',
        gateway_response: expect.objectContaining({
          cancellation_reason: 'finish_blocked_insufficient_stock',
        }),
      }),
    });
  });

  it('finish OK: NO anula el pago', async () => {
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });

    await service.payOrder(1, DTO);

    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(projectTablePayment).toHaveBeenCalledWith(1, 999);
    expect(emitSessionPaid).not.toHaveBeenCalled();
  });

  it.each([
    ['ya estaba marcada como pagada: avisa', true, 1],
    ['se marca ahora: el aviso lo da la proyección', false, 0],
  ])('QUI-1343: cobrar desde el detalle una mesa que %s', async (_case, alreadyPaid, emitted) => {
    jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: 1, state: 'finished' });
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(4);
    projectTablePayment.mockResolvedValue({ sessionId: 77, alreadyPaid, emitAfterCommit: jest.fn() });

    await service.payOrder(1, DTO);

    expect(emitSessionPaid).toHaveBeenCalledTimes(emitted);
    if (emitted) expect(emitSessionPaid).toHaveBeenCalledWith(4, 77, 1, 999);
  });

  it('anonymous order: a store without the key reads the default (allowed), like the rest of the panel', async () => {
    prismaMock.store_settings.findFirst.mockResolvedValue({ settings: { pos: {} } });
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });

    await service.payOrder(1, DTO);

    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
  });

  it('anonymous order: allow_anonymous_sales=false still rejects before charging', async () => {
    prismaMock.store_settings.findFirst.mockResolvedValue({
      settings: { pos: { allow_anonymous_sales: false } },
    });

    const error = await service.payOrder(1, DTO).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_EDIT_PAY_NOT_ALLOWED_001');
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('E.6 flow/pay: 10% usa productos brutos, suma propina al cargo sin gravarla', async () => {
    const orderRow = {
      ...buildOrder(), customer_id: 44, subtotal_amount: 100000,
      tax_amount: 19000, discount_amount: 2000, shipping_cost: 5000,
      grand_total: 122000, tip_amount: 0,
      payments: [], stores: { industries: ['restaurant'] },
    };
    (service as any).settingsService = { getSettings: jest.fn().mockResolvedValue({}) };

    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({ ...orderRow }));
    prismaMock.orders.update = jest.fn(async ({ data }: any) => {
      Object.assign(orderRow, data);
      return { ...orderRow };
    });
    jest.spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });

    await service.payOrder(1, {
      ...DTO, tip_type: 'percentage', tip_value: 10,
    });

    expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        tip_amount: 11900, tip_type: 'fixed', tip_value: 11900,
        grand_total: 133900,
      }),
    }));
    expect(orderRow.subtotal_amount).toBe(100000);
    expect(orderRow.tax_amount).toBe(19000);
    expect(prismaMock.payments.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: 133900, state: 'succeeded' }),
    }));
  });

  it('proyección falla post-commit: conserva el pago y responde ERR-33 tipado (409)', async () => {
    jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: 1, state: 'finished' });
    projectTablePayment.mockRejectedValue(new Error('mesa cerrada'));

    const error = await service.payOrder(1, DTO).catch((failure) => failure);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001.code);
    expect(error.getStatus()).toBe(409);
    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(projectTablePayment).toHaveBeenCalledWith(1, 999);
  });
});

/** D.1 — la reversa de cocina devuelve consumos reales del ítem, no el plato vendido. */
describe('OrderFlowService.cancelOrder — kitchenDisposition y reversa de hojas BOM', () => {
  const ORDER_ID = 8101;
  const ITEM_ID = 8102;
  const TICKET_ID = 8103;
  const reason = '  cliente canceló el plato  ';

  const firedItem = (status: 'pending' | 'in_preparation' | 'ready') => ({
    id: ITEM_ID,
    inventory_consumed_at_fire: true,
    cancelled_at: null,
    products: { product_type: 'prepared' },
    kitchen_ticket_items: [{
      kitchen_ticket_id: TICKET_ID,
      kitchen_ticket: { id: TICKET_ID, status },
    }],
  });

  const buildKitchenHarness = (
    status: 'pending' | 'in_preparation' | 'ready',
    consumptions: Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity_change: number;
    }> = [],
  ) => {
    const prismaMock = createPrismaMock({
      orders: ['updateMany', 'update'],
      order_items: ['findMany', 'update'],
      inventory_transactions: ['findMany'],
      kitchen_tickets: ['findFirst', 'updateMany'],
      kitchen_ticket_items: ['findFirst', 'findMany', 'updateMany'],
      invoices: ['findMany', 'findFirst'],
      accounts_receivable: ['findMany', 'update'],
      order_installments: ['updateMany'],
      audit_logs: ['findFirst', 'create'],
      inventory_cost_layers: ['create'],
    });
    prismaMock.invoices.findMany.mockResolvedValue([]);
    prismaMock.accounts_receivable.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, store_id: 100, state: 'cancelled' });
    prismaMock.order_items.findMany.mockResolvedValue([firedItem(status)]);
    prismaMock.order_items.update.mockResolvedValue({});
    prismaMock.inventory_transactions.findMany.mockResolvedValue(consumptions);
    prismaMock.audit_logs.findFirst.mockResolvedValue(null);
    prismaMock.audit_logs.create.mockResolvedValue({ id: 1 });
    prismaMock.inventory_cost_layers.create.mockResolvedValue({ id: 1 });
    prismaMock.kitchen_tickets.findFirst.mockResolvedValue({ status });
    prismaMock.kitchen_ticket_items.findFirst.mockResolvedValue(null);
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([]);

    const stock = {
      getDefaultLocationForProduct: jest.fn().mockImplementation(
        async (productId: number, variantId?: number) => {
          if (productId === 701 && variantId === undefined) return 11;
          if (productId === 702 && variantId === 91) return 22;
          if (productId === 703 && variantId === undefined) return 33;
          throw new Error(`Unexpected leaf/location lookup ${productId}/${variantId}`);
        },
      ),
      updateStock: jest.fn().mockResolvedValue({}),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    };
    const kds = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      {} as any,
      {} as any,
      stock as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kds as any,
    );
    jest.spyOn(service, 'getOrder').mockResolvedValue(buildOrder({
      id: ORDER_ID,
      state: 'processing',
      internal_notes: null,
      payments: [],
      order_items: [{ id: ITEM_ID, inventory_consumed_at_fire: true }],
    }) as any);
    return { service, prismaMock, stock, kds, emitter };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('kitchenDisposition reuse: devuelve exactamente las tres hojas consumidas, con signo absoluto y ubicación por variante', async () => {
    // Tres transacciones del ítem (una hoja variante) deliberadamente distintas
    // del producto preparado vendido; los valores esperados NO salen del mock.
    const { service, prismaMock, stock, kds, emitter } = buildKitchenHarness('in_preparation', [
      { product_id: 701, product_variant_id: null, quantity_change: -2.5 },
      { product_id: 702, product_variant_id: 91, quantity_change: -1.25 },
      { product_id: 703, product_variant_id: null, quantity_change: -4 },
    ]);

    await expect(service.cancelOrder(ORDER_ID, { reason, kitchenDisposition: 'reuse' }))
      .resolves.toMatchObject({ state: 'cancelled' });

    // Presupuesto explícito de la tx de la cancelación (el default de 5 s vencía).
    expect(prismaMock.$transaction).toHaveBeenCalledWith(
      expect.any(Function), { timeout: 20_000, maxWait: 5_000 },
    );
    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledWith({
      where: { order_item_id: ITEM_ID, quantity_change: { lt: 0 } },
      select: { id: true, product_id: true, product_variant_id: true, quantity_change: true, unit_cost: true, total_cost: true },
    });
    expect(stock.getDefaultLocationForProduct.mock.calls).toEqual([
      [701, undefined, prismaMock], [702, 91, prismaMock], [703, undefined, prismaMock],
    ]);
    expect(stock.updateStock).toHaveBeenCalledTimes(3);
    const expectedReturns = [
      { product_id: 701, variant_id: undefined, location_id: 11, quantity_change: 2.5 },
      { product_id: 702, variant_id: 91, location_id: 22, quantity_change: 1.25 },
      { product_id: 703, variant_id: undefined, location_id: 33, quantity_change: 4 },
    ];
    expectedReturns.forEach((leaf, index) => {
      const [movement, tx] = stock.updateStock.mock.calls[index];
      expect(movement).toMatchObject({
        ...leaf,
        movement_type: 'return',
        source_module: 'order_item_cancellation',
        create_movement: true,
        validate_availability: false,
        allow_negative: true,
      });
      expect(movement.reason).toContain(`orden #${ORDER_ID} ítem #${ITEM_ID}`);
      expect(movement).not.toHaveProperty('order_item_id');
      expect(tx).toBe(prismaMock);
    });
    expect(prismaMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({
        cancellation_type: 'after_fire_reused',
        cancellation_reason: 'cliente canceló el plato',
      }),
    });
    expect(prismaMock.order_items.update.mock.calls[0][0].data)
      .not.toHaveProperty('inventory_consumed_at_fire');
    expect(kds.cancelTicketItemInTx).not.toHaveBeenCalled();
    expect(emitter.emit).toHaveBeenCalledWith('order.status_changed', expect.objectContaining({
      order_id: ORDER_ID, new_state: 'cancelled',
    }));
  });

  describe('QUI-1440 — cancelar completa una orden con algo ya entregado', () => {
    const CANCEL = 'store:orders:order_flow:create';
    const CANCEL_DELIVERED = 'store:orders:order_flow:cancel_delivered';
    const arrange = (line: Record<string, unknown>, permissions?: string[]) => {
      const h = buildKitchenHarness('ready', [
        { product_id: 701, product_variant_id: null, quantity_change: -2.5 },
      ]);
      (h.service.getOrder as unknown as jest.Mock).mockResolvedValue(buildOrder({
        id: ORDER_ID, state: 'processing', internal_notes: null, payments: [],
        order_items: [{ id: ITEM_ID, quantity: 1, inventory_consumed_at_fire: true, ...line }],
      }));
      mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7, ...(permissions ? { permissions } : {}) } as any);
      return { ...h, cancel: () => h.service.cancelOrder(ORDER_ID, { reason, kitchenDisposition: 'waste' }) };
    };

    it('un plato entregado: sin el permiso no se cancela y no se toca nada', async () => {
      const h = arrange({ delivered_at: new Date() }, [CANCEL]);
      await expect(h.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001' });
      expect(h.prismaMock.$transaction).not.toHaveBeenCalled();
      expect(h.prismaMock.orders.updateMany).not.toHaveBeenCalled();
      expect(h.prismaMock.order_items.update).not.toHaveBeenCalled();
    });

    it('se entrega mientras se cancela: tampoco', async () => {
      const h = arrange({ delivered_at: null }, [CANCEL]);
      const before = await h.service.getOrder(ORDER_ID);
      (h.service.getOrder as unknown as jest.Mock)
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce({
          ...before, order_items: before.order_items.map((line) => ({ ...line, delivered_at: new Date() })),
        });
      await expect(h.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001' });
      expect(h.prismaMock.orders.updateMany).not.toHaveBeenCalled();
    });

    it.each<[string, Record<string, unknown>, string[] | undefined]>([
      ['un plato entregado, con el permiso', { delivered_at: new Date() }, [CANCEL, CANCEL_DELIVERED]],
      ['un plato entregado, sin una persona (tarea o pasarela)', { delivered_at: new Date() }, undefined],
      ['nada entregado, sin el permiso', { delivered_at: null }, [CANCEL]],
    ])('%s: se cancela como hoy', async (_label, line, permissions) => {
      const h = arrange(line, permissions);
      await expect(h.cancel()).resolves.toMatchObject({ state: 'cancelled' });
      expect(h.prismaMock.orders.updateMany).toHaveBeenCalledTimes(1);
    });

    it('lo entregado que ya se canceló no cuenta', async () => {
      const h = arrange({ delivered_at: null }, [CANCEL]);
      const order = await h.service.getOrder(ORDER_ID);
      (h.service.getOrder as unknown as jest.Mock).mockResolvedValue({
        ...order,
        order_items: [
          ...order.order_items,
          { id: ITEM_ID + 1, quantity: 1, delivered_at: new Date(), cancelled_at: new Date(), inventory_consumed_at_fire: true },
        ],
      });
      await expect(h.cancel()).resolves.toMatchObject({ state: 'cancelled' });
    });
  });

  it('kitchenDisposition waste: registra el costo consumido para reclasificar sin devolver stock', async () => {
    const { service, prismaMock, stock, kds } = buildKitchenHarness('ready', [
      { product_id: 701, product_variant_id: null, quantity_change: -2.5 },
      { product_id: 702, product_variant_id: 91, quantity_change: -1.25 },
    ]);

    await expect(service.cancelOrder(ORDER_ID, { reason, kitchenDisposition: 'waste' }))
      .resolves.toMatchObject({ state: 'cancelled' });

    expect(prismaMock.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_waste' }),
    });
    expect(prismaMock.order_items.update.mock.calls[0][0].data)
      .not.toHaveProperty('inventory_consumed_at_fire');
    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledTimes(1);
    expect(stock.getDefaultLocationForProduct).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(kds.cancelTicketItemInTx).not.toHaveBeenCalled();
  });

  it('QUI-995: cancelar emite production.sale_cancelled con la decisión y ANTES de liberar las reservas', async () => {
    const { service, stock, emitter } = buildKitchenHarness('pending');
    const order: string[] = [];
    emitter.emitAsync.mockImplementation(async (event: string) => {
      order.push(event);
      return [];
    });
    stock.releaseReservationsByReference.mockImplementation(async () => {
      order.push('release');
    });

    await service.cancelOrder(ORDER_ID, { reason, productionDisposition: 'waste' } as any);

    expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_cancelled', {
      order_id: ORDER_ID,
      store_id: 100,
      disposition: 'waste',
      reason,
    });
    expect(order).toEqual(['production.sale_cancelled', 'release']);
  });

  it.each([
    ['sin pagar: el cliente recupera su cupón', 'pending', null, true],
    ['ya pagado: el cupón se queda gastado', 'cancelled', new Date(), false],
  ])('QUI-1406: cancelar un pedido de Addi %s', async (_case, state, paid_at, released) => {
    const { service, prismaMock } = buildKitchenHarness('pending');
    const order = await service.getOrder(ORDER_ID);
    (order as any).payments = [{
      id: 8, state, paid_at, amount: 100, store_payment_method: { system_payment_method: { type: 'addi' } },
    }];
    Object.assign(prismaMock, {
      payments: { update: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
      coupon_uses: { findMany: jest.fn().mockResolvedValue([{ coupon_id: 5 }]), updateMany: jest.fn() },
      coupons: { updateMany: jest.fn() },
    });

    await service.cancelOrder(ORDER_ID, { reason });

    expect((prismaMock as any).coupons.updateMany).toHaveBeenCalledTimes(released ? 1 : 0);
    const notes = prismaMock.orders.update.mock.calls
      .map(([{ data }]: any) => data.internal_notes)
      .find(Boolean);
    expect(JSON.parse(notes)._flow_metadata.coupon_use_released).toBe(released || undefined);
  });

  it('QUI-1406: si con la orden bloqueada ya no se debe cancelar, no cambia nada', async () => {
    const { service, prismaMock, stock } = buildKitchenHarness('pending');
    const assertStillCancelable = jest.fn(() => {
      throw new Error('it has another payment now');
    });

    await expect(service.cancelOrder(ORDER_ID, { reason }, false, { assertStillCancelable })).rejects.toThrow(
      'it has another payment now',
    );

    expect(assertStillCancelable).toHaveBeenCalledWith(expect.objectContaining({ id: ORDER_ID }));
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
  });

  it('QUI-1089 (P1-1): cancelar la orden cancela sus reservas activas en la misma transacción', async () => {
    const { service, prismaMock } = buildKitchenHarness('pending');
    const lineBookings = {
      cancelOrderBookings: jest.fn().mockResolvedValue({ cancelled: [31, 32], keptWithDeposit: [] }),
      announceCancelledTables: jest.fn().mockResolvedValue(undefined),
    };
    (service as any).orderLineBookings = lineBookings;

    const result = await service.cancelOrder(ORDER_ID, { reason });
    expect(result).toMatchObject({ state: 'cancelled' });
    // QUI-1396 — las mesas se avisan después de cancelar las reservas, fuera de la transacción.
    expect(lineBookings.announceCancelledTables).toHaveBeenCalledWith([31, 32], prismaMock);
    expect(lineBookings.announceCancelledTables.mock.invocationCallOrder[0]).toBeGreaterThan(
      lineBookings.cancelOrderBookings.mock.invocationCallOrder[0],
    );
    // Nothing kept: the response shape is the previous one.
    expect(result).not.toHaveProperty('warnings');
    expect(result).not.toHaveProperty('kept_booking_ids');

    // QUI-1151: the bookings are cancelled with the order's own reason.
    expect(lineBookings.cancelOrderBookings).toHaveBeenCalledWith(prismaMock, {
      storeId: 100,
      orderId: ORDER_ID,
      skipWithDeposit: true,
      cancelReason: reason,
      orderNumber: 'POS-1',
    });
    // After the claim, inside the transaction that cancels the order.
    expect(lineBookings.cancelOrderBookings.mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.orders.updateMany.mock.invocationCallOrder[0],
    );
  });

  describe('#1512 r1 P1-1: reservas liberadas por una cancelación automática', () => {
    function harness() {
      const h = buildKitchenHarness('pending');
      (h.service as any).orderLineBookings = {
        cancelOrderBookings: jest.fn().mockResolvedValue({ cancelled: [31, 32], keptWithDeposit: [] }),
        announceCancelledTables: jest.fn().mockResolvedValue(undefined),
      };
      const history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
      (h.service as any).orderHistoryService = history;
      return { ...h, history };
    }

    it('la cancelación automática (pago rechazado) anota las reservas liberadas en el historial, en la misma transacción', async () => {
      const { service, prismaMock, history } = harness();

      await service.cancelOrder(ORDER_ID, { reason }, false, { autoReleaseReason: 'payment_failed' });

      expect(history.record).toHaveBeenCalledWith(prismaMock, expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        type: 'bookings_auto_released',
        payload: { booking_ids: [31, 32], reason: 'payment_failed' },
      }));
    });

    it('una cancelación pedida por una persona no anota reservas liberadas (no vuelven con un pago tardío)', async () => {
      const { service, history } = harness();

      await service.cancelOrder(ORDER_ID, { reason });

      expect(history.record).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'bookings_auto_released' }));
    });
  });

  it('QUI-1089 r2 (P2-4): la reserva con anticipo conservada vuelve en la respuesta con su aviso', async () => {
    const { service } = buildKitchenHarness('pending');
    (service as any).orderLineBookings = {
      cancelOrderBookings: jest.fn().mockResolvedValue({
        cancelled: [32],
        keptWithDeposit: [{ id: 31, booking_number: 'BKG-20300110-0001' }],
      }),
      announceCancelledTables: jest.fn().mockResolvedValue(undefined),
    };

    const result = await service.cancelOrder(ORDER_ID, { reason });

    expect(result).toMatchObject({
      state: 'cancelled',
      kept_booking_ids: [31],
      warnings: ['La reserva BKG-20300110-0001 tiene anticipo; cancélala desde Reservas.'],
    });
  });

  it('QUI-1089 (P1-1): si liberar las reservas falla, la cancelación de la orden falla completa', async () => {
    const { service } = buildKitchenHarness('pending');
    (service as any).orderLineBookings = {
      cancelOrderBookings: jest.fn().mockRejectedValue(new Error('db down')),
    };
    await expect(service.cancelOrder(ORDER_ID, { reason })).rejects.toThrow('db down');
  });

  it('QUI-995: sin productionDisposition la cancelación no se bloquea (la sugerencia la calcula el listener)', async () => {
    const { service, emitter } = buildKitchenHarness('pending');
    await expect(service.cancelOrder(ORDER_ID, { reason })).resolves.toMatchObject({ state: 'cancelled' });
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'production.sale_cancelled',
      expect.objectContaining({ disposition: undefined }),
    );
  });

  it('S6: las elecciones por orden de producción viajan en el evento de cancelación', async () => {
    const { service, emitter } = buildKitchenHarness('pending');
    const productionDispositions = [
      { production_order_id: 100, disposition: 'release' },
      { production_order_id: 101, disposition: 'waste' },
    ];
    await service.cancelOrder(ORDER_ID, { reason, productionDispositions } as any);
    expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_cancelled', {
      order_id: ORDER_ID,
      store_id: 100,
      disposition: undefined,
      dispositions: productionDispositions,
      reason,
    });
  });

  it('S1: si la merma de una orden falla, la venta se cancela, lo producido sigue reservado y la respuesta trae el aviso', async () => {
    const { service, prismaMock, stock, emitter } = buildKitchenHarness('pending');
    emitter.emitAsync.mockImplementation(async (event: string) =>
      event === 'production.sale_cancelled'
        ? [{
            unadjusted: [
              { production_order_id: 101, order_number: 'OP-2', product_id: 51, product_variant_id: null, reserved_qty: 2 },
            ],
          }]
        : [],
    );
    // Reservas vivas de la venta: 4 de la línea de stock (50) y 2+3 del producto 51
    // (2 producidos que se protegen, 3 de una línea de stock del mismo producto).
    prismaMock.stock_reservations = {
      findMany: jest.fn().mockResolvedValue([
        { product_id: 50, product_variant_id: null, quantity: 4 },
        { product_id: 51, product_variant_id: null, quantity: 2 },
        { product_id: 51, product_variant_id: null, quantity: 3 },
      ]),
    };

    const result: any = await service.cancelOrder(ORDER_ID, { reason, productionDispositions: [{ production_order_id: 101, disposition: 'waste' }] } as any);

    expect(result.state).toBe('cancelled');
    expect(result.warnings).toEqual([
      'La venta se canceló, pero lo producido no se pudo ajustar. Ajústalo desde la orden de producción OP-2.',
    ]);
    expect(prismaMock.stock_reservations.findMany).toHaveBeenCalledWith({
      where: { reserved_for_type: 'order', reserved_for_id: ORDER_ID, status: 'active' },
      select: { product_id: true, product_variant_id: true, quantity: true },
    });
    expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
    expect(stock.releaseReservationQuantity.mock.calls).toEqual([
      ['order', ORDER_ID, 50, null, 4, 'cancelled'],
      ['order', ORDER_ID, 51, null, 3, 'cancelled'],
    ]);
  });

  it('S1: sin ajustes fallidos la cancelación libera todo por referencia y no agrega avisos (igual que antes)', async () => {
    const { service, stock } = buildKitchenHarness('pending');
    const result: any = await service.cancelOrder(ORDER_ID, { reason } as any);
    expect(stock.releaseReservationsByReference).toHaveBeenCalledWith('order', ORDER_ID, 'cancelled');
    expect(result).not.toHaveProperty('warnings');
  });

  it('sin kitchenDisposition y ticket avanzado: error tipado antes del claim, sin efectos', async () => {
    const { service, prismaMock, stock } = buildKitchenHarness('in_preparation');

    await expect(service.cancelOrder(ORDER_ID, { reason })).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.order_items.update).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
  });

  it('ticket pending: cancela sin kitchenDisposition y reintegra automáticamente', async () => {
    const { service, prismaMock, stock, kds, emitter } = buildKitchenHarness('pending');

    await expect(service.cancelOrder(ORDER_ID, { reason }))
      .resolves.toMatchObject({ state: 'cancelled' });

    expect(prismaMock.kitchen_tickets.findFirst).toHaveBeenCalledWith({
      where: { id: TICKET_ID }, select: { status: true },
    });
    expect(kds.cancelTicketItemInTx).toHaveBeenCalledWith(prismaMock, TICKET_ID, ITEM_ID);
    expect(kds.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
    expect(prismaMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_reused' }),
    });
    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledTimes(1);
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(emitter.emit).toHaveBeenCalledWith('order.status_changed', expect.anything());
  });

  it('R2: filas KDS vivas (incluso delivered) de la orden quedan cancelled y su ticket se emite post-commit', async () => {
    const { service, prismaMock, kds } = buildKitchenHarness('ready', []);
    // Barrido final: quedan filas no canceladas (p. ej. una `delivered` que
    // la rama avanzada no cubre) en el ticket TICKET_ID.
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([
      { kitchen_ticket_id: TICKET_ID },
      { kitchen_ticket_id: TICKET_ID },
    ]);
    prismaMock.kitchen_tickets.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.kitchen_ticket_items.updateMany.mockResolvedValue({ count: 2 });

    await service.cancelOrder(ORDER_ID, { reason, kitchenDisposition: 'reuse' });

    expect(prismaMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
      where: { kitchen_ticket_id: { in: [TICKET_ID] }, status: { not: 'cancelled' } },
      data: expect.objectContaining({ status: 'cancelled' }),
    });
    expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [TICKET_ID] }, status: { not: 'cancelled' } },
      data: expect.objectContaining({ status: 'cancelled' }),
    });
    expect(kds.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
  });

  it('kitchenDisposition reuse sin consumo registrado: cancela la línea sin devoluciones ni excepción', async () => {
    const { service, prismaMock, stock } = buildKitchenHarness('ready', []);

    await expect(service.cancelOrder(ORDER_ID, { reason, kitchenDisposition: 'reuse' }))
      .resolves.toMatchObject({ state: 'cancelled' });

    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledWith({
      where: { order_item_id: ITEM_ID, quantity_change: { lt: 0 } },
      select: { id: true, product_id: true, product_variant_id: true, quantity_change: true, unit_cost: true, total_cost: true },
    });
    expect(prismaMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_reused' }),
    });
    expect(stock.getDefaultLocationForProduct).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
  });
});

/**
 * Tabla de derivación de {@link OrderFlowService.reconcileOrderFromDispatch}
 * (fuente única de verdad orden ↔ remisión). Se mockea prisma (orden, notas,
 * ruta abierta, modo) y se espía `updateOrderState` para capturar la escalera
 * caminada. `validateTransition` corre REAL (todas las aristas de la escalera
 * pending_payment→processing→shipped→delivered→finished existen en
 * VALID_TRANSITIONS).
 */
describe('OrderFlowService.reconcileOrderFromDispatch — tabla de derivación', () => {
  const STORE_ID = 10;
  const ORDER_ID = 55;

  type Note = { id: number; status: string; dispatch_note_items?: unknown[] };

  const buildService = (opts: {
    order: {
      state: string;
      delivery_type: string;
      remaining_balance: number;
      order_items?: unknown[];
    } | null;
    notes?: Note[];
    openRouteStop?: { id: number } | null;
    /** Remisiones que siguen en la tienda (`IN_STORE_NOTE_WHERE`). */
    inStore?: number;
    mode?: 'live' | 'on_close';
  }) => {
    const prismaMock: any = {
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(
          opts.order
            ? { id: ORDER_ID, ...opts.order }
            : null,
        ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dispatch_notes: {
        findMany: jest.fn().mockResolvedValue(opts.notes ?? []),
        count: jest.fn().mockResolvedValue(opts.inStore ?? 0),
      },
      dispatch_route_stops: {
        findFirst: jest.fn().mockResolvedValue(opts.openRouteStop ?? null),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {
            dispatch: { order_state_update_mode: opts.mode ?? 'on_close' },
          },
        }),
      },
    };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );

    const updateSpy = jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({});

    return { service, prismaMock, updateSpy };
  };

  const targets = (updateSpy: jest.SpyInstance) =>
    updateSpy.mock.calls.map((c) => c[1] as string);

  it('prepago (balance 0) + allFulfilled → finished', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped', 'delivered', 'finished']);
  });

  it('QUI-1127 fase 2 — una reposición a $0 anexada a la orden no cuenta: la consulta la excluye', async () => {
    const { service, prismaMock } = buildService({
      order: {
        state: 'delivered',
        delivery_type: 'home_delivery',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(prismaMock.dispatch_notes.findMany).toHaveBeenCalledWith({
      where: {
        order_id: ORDER_ID,
        store_id: STORE_ID,
        status: { not: 'voided' },
        OR: [
          { reason: null },
          {
            NOT: {
              subtype: 'customer_delivery',
              reason: 'replacement_shipment',
              related_dispatch: { is: { subtype: 'customer_return' } },
              dispatch_note_items: { none: { sales_order_item_id: { not: null } } },
            },
          },
        ],
      },
      select: LEFT_TO_DISPATCH_NOTE_SELECT,
    });
  });

  // Despacho rápido: la gaseosa sale y el plato sigue en cocina.
  describe('con unidades por remitir', () => {
    const SODA = 11;
    const DISH = 12;
    const line = (id: number, over: object = {}) => ({
      id,
      product_id: id * 10,
      product_variant_id: null,
      quantity: 1,
      refunded_qty: null,
      cancelled_at: null,
      delivered_at: null,
      ...over,
    });
    const noteWith = (id: number, status: string, item: number, over: object = {}) => ({
      id,
      status,
      dispatch_note_items: [
        {
          sales_order_item_id: item,
          product_id: item * 10,
          product_variant_id: null,
          dispatched_quantity: 1,
          ...over,
        },
      ],
    });
    const run = async (
      notes: Note[],
      order_items: unknown[] = [line(SODA), line(DISH)],
      order: object = {},
      inStore = 0,
      options?: { note_voided?: boolean },
    ) => {
      const { service, updateSpy, prismaMock } = buildService({
        inStore,
        order: {
          state: 'processing',
          delivery_type: 'home_delivery',
          remaining_balance: 0,
          order_items,
          ...order,
        },
        notes,
      });
      await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID, options);
      if (inStore > 0) {
        expect(prismaMock.dispatch_notes.count).toHaveBeenCalledWith({
          where: { order_id: ORDER_ID, store_id: STORE_ID, ...IN_STORE_NOTE_WHERE },
        });
      }
      return targets(updateSpy);
    };

    it('la planilla sale solo con la gaseosa: la orden no queda enviada', async () => {
      expect(await run([noteWith(1, 'confirmed', SODA)])).toEqual([]);
    });

    it('la gaseosa ya se entregó: la orden no queda entregada ni finalizada', async () => {
      expect(await run([noteWith(1, 'delivered', SODA)])).toEqual([]);
    });

    it('el plato solo está en un borrador: tampoco avanza', async () => {
      expect(await run([noteWith(1, 'delivered', SODA), noteWith(2, 'draft', DISH)])).toEqual([]);
    });

    it('contra entrega ya cobrada: pasa a preparación y espera el plato', async () => {
      expect(
        await run([noteWith(1, 'delivered', SODA)], undefined, { state: 'pending_payment' }),
      ).toEqual(['processing']);
    });

    it('al entregar el resto se finaliza', async () => {
      expect(
        await run([noteWith(1, 'delivered', SODA), noteWith(2, 'delivered', DISH)]),
      ).toEqual(['shipped', 'delivered', 'finished']);
    });

    it('si el plato se cancela o se devuelve, lo entregado cierra la orden', async () => {
      const full = ['shipped', 'delivered', 'finished'];
      const soda = [noteWith(1, 'delivered', SODA)];
      expect(await run(soda, [line(SODA), line(DISH, { cancelled_at: new Date() })])).toEqual(full);
      expect(await run(soda, [line(SODA), line(DISH, { refunded_qty: 1 })])).toEqual(full);
    });

    it('a domicilio, un plato entregado en cocina pero sin remisión sigue faltando', async () => {
      const items = [line(SODA), line(DISH, { delivered_at: new Date() })];
      const soda = [noteWith(1, 'delivered', SODA)];
      expect(await run(soda, items)).toEqual([]);
      // Fuera de domicilio, entregado a mano es entregado al cliente.
      expect(await run(soda, items, { delivery_type: 'other' })).toEqual([
        'shipped', 'delivered', 'finished',
      ]);
    });

    it('una remisión antigua sin vínculo cuenta por producto', async () => {
      expect(
        await run([noteWith(1, 'delivered', SODA, { sales_order_item_id: null })], [line(SODA)]),
      ).toEqual(['shipped', 'delivered', 'finished']);
      // Un renglón repetido no se cubre dos veces con la misma unidad.
      expect(
        await run(
          [noteWith(1, 'delivered', SODA, { sales_order_item_id: null })],
          [line(SODA), line(DISH, { product_id: SODA * 10 })],
        ),
      ).toEqual([]);
    });

    it('0,3 kg en remisiones de 0,1 y 0,2: el residuo decimal no frena la orden', async () => {
      const part = (id: number, dispatched_quantity: number) =>
        noteWith(id, 'delivered', SODA, { dispatched_quantity });
      expect(await run([part(1, 0.1)], [line(SODA, { quantity: 0.3 })])).toEqual([]);
      expect(
        await run([part(1, 0.1), part(2, 0.2)], [line(SODA, { quantity: 0.3 })]),
      ).toEqual(['shipped', 'delivered', 'finished']);
    });

    it('el plato está confirmado en otra planilla sin despachar: la orden no avanza ni se cierra', async () => {
      const waiting = noteWith(2, 'confirmed', DISH);
      // Sale la planilla de la gaseosa; luego se entrega.
      expect(await run([noteWith(1, 'confirmed', SODA), waiting], undefined, {}, 1)).toEqual([]);
      expect(await run([noteWith(1, 'delivered', SODA), waiting], undefined, {}, 1)).toEqual([]);
      // Se anula la del plato: sigue faltando y admite otra remisión.
      expect(await run([noteWith(1, 'delivered', SODA)])).toEqual([]);
      // Sale su planilla: ahora sí.
      expect(await run([noteWith(1, 'delivered', SODA), waiting])).toEqual(['shipped']);
    });

    it('la orden ya enviada no se cierra sola con algo por salir; sin nada pendiente, sí', async () => {
      const soda = [noteWith(1, 'delivered', SODA)];
      expect(await run(soda, undefined, { state: 'shipped' })).toEqual([]);
      expect(await run(soda, [line(SODA)], { state: 'shipped' })).toEqual(['delivered', 'finished']);
    });

    it('anular una de dos remisiones devuelve la orden enviada a preparación', async () => {
      const voided = { note_voided: true };
      const shipped = { state: 'shipped' };
      for (const status of ['confirmed', 'delivered', 'draft']) {
        const left = [noteWith(1, status, SODA)];
        expect(await run(left, undefined, shipped, 0, voided)).toEqual(['processing']);
      }
      expect(
        await run(
          [noteWith(1, 'confirmed', SODA)], undefined,
          { ...shipped, remaining_balance: 5000 }, 0, voided,
        ),
      ).toEqual(['pending_payment']);
      // Lo anulado ya va en otra remisión: sigue enviada.
      expect(
        await run(
          [noteWith(1, 'confirmed', SODA), noteWith(2, 'confirmed', DISH)], undefined, shipped, 0, voided,
        ),
      ).toEqual([]);
    });
  });

  it('COD (balance > 0) + allFulfilled → delivered', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 5000,
      },
      notes: [
        { id: 1, status: 'delivered' },
        { id: 2, status: 'invoiced' },
      ],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped', 'delivered']);
  });

  it('parcial (anyFulfilled, !allFulfilled) → shipped', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 5000,
      },
      notes: [
        { id: 1, status: 'delivered' },
        { id: 2, status: 'confirmed' },
      ],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped']);
  });

  it('!anyFulfilled + anyDispatched (confirmed) → shipped', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 5000,
      },
      notes: [{ id: 1, status: 'confirmed' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped']);
  });

  it('cap on_close con ruta abierta: finished derivado → tope shipped', async () => {
    const { service, updateSpy, prismaMock } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 0, // sin tope derivaría a finished
      },
      notes: [{ id: 1, status: 'delivered' }],
      openRouteStop: { id: 99 },
      mode: 'on_close',
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped']);
    expect(prismaMock.store_settings.findFirst).toHaveBeenCalled();
  });

  it('cap live con ruta abierta: finished derivado → tope delivered', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
      openRouteStop: { id: 99 },
      mode: 'live',
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(targets(updateSpy)).toEqual(['shipped', 'delivered']);
  });

  it('NO-OP: delivery_type direct_delivery', async () => {
    const { service, updateSpy, prismaMock } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'direct_delivery',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(prismaMock.dispatch_notes.findMany).not.toHaveBeenCalled();
  });

  it('NO-OP: delivery_type dine_in', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'dine_in',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('NO-OP: sin remisiones (|N| = 0)', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 0,
      },
      notes: [],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('NO-OP: estado no-escalera (created)', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'created',
        delivery_type: 'home_delivery',
        remaining_balance: 0,
      },
      notes: [{ id: 1, status: 'delivered' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('solo drafts (nada despachado) → NO-OP', async () => {
    const { service, updateSpy } = buildService({
      order: {
        state: 'processing',
        delivery_type: 'home_delivery',
        remaining_balance: 5000,
      },
      notes: [{ id: 1, status: 'draft' }],
    });

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(updateSpy).not.toHaveBeenCalled();
  });
});

/**
 * QUI-777 — Cobertura dedicada del puente de cocina del
 * {@link OrderFlowService.markKitchenOrderDelivered} (y su reversa
 * {@link OrderFlowService.revertKitchenOrderDelivery}). El listener que
 * traduce `kitchen.order_all_delivered` a `OrderSseService.pushOrderEvent`
 * depende de la DECISIÓN que toma este método: ¿la orden estaba en
 * `processing`?, ¿se transicionó a `delivered`? El método reporta
 * `{ order, transitioned, previousState }`: si devuelve la fila sin
 * transicionar (`transitioned: false`), el listener NO emite SSE — y esa
 * decisión se prueba aquí, no en el listener.
 *
 * Patrón: factory `buildService()` análogo al de `reconcileOrderFromDispatch`.
 * La orden y sus ítems salen de `orders.findFirst` / `order_items.findMany`
 * (regla única `syncOrderDeliveryFromItems`) y `updateOrderState` se espía
 * para capturar argumentos exactos (incluido `source: 'kitchen_bridge'` T9).
 */
describe('OrderFlowService.markKitchenOrderDelivered — restaurant bridge', () => {
  const ORDER_ID = 77;
  const DELIVERED = new Date('2026-11-30T12:00:00.000Z');

  const buildService = (
    order: { state: string; delivery_type?: string } | null,
    items: Array<{ delivered_at: Date | null; cancelled_at: Date | null }> = [
      { delivered_at: DELIVERED, cancelled_at: null },
    ],
  ) => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest
          .fn()
          .mockResolvedValue(order ? { id: ORDER_ID, ...order } : null),
      },
      order_items: { findMany: jest.fn().mockResolvedValue(items) },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    const updateSpy = jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: ORDER_ID, state: 'delivered' });

    return { service, prismaMock, updateSpy };
  };

  it('happy path: orden en processing con todo entregado transiciona a delivered con source kitchen_bridge', async () => {
    const { service, updateSpy } = buildService({ state: 'processing' });

    const result = await service.markKitchenOrderDelivered(ORDER_ID);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    // T9: el source marca este flujo como "puente de cocina" para que el
    // listener de notificaciones silencie el evento (entregado NO alerta;
    // el LISTO ya sonó por `kitchen.ticket_ready`).
    expect(updateSpy).toHaveBeenCalledWith(
      ORDER_ID,
      'delivered',
      expect.objectContaining({
        delivered_at: expect.any(Date),
        kitchen_all_delivered: true,
        all_items_delivered: true,
      }),
      { source: 'kitchen_bridge' },
    );
    expect(result.transitioned).toBe(true);
    expect(result.previousState).toBe('processing');
    expect(result.order?.state).toBe('delivered');
  });

  it('cocina terminada pero una bebida sin cocina pendiente → la orden NO pasa a delivered', async () => {
    const { service, updateSpy } = buildService({ state: 'processing' }, [
      { delivered_at: DELIVERED, cancelled_at: null },
      { delivered_at: null, cancelled_at: null },
    ]);

    const result = await service.markKitchenOrderDelivered(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('processing');
  });

  it('domicilio: cocina terminada NO entrega la orden — queda en processing para despacho', async () => {
    const { service, updateSpy } = buildService({
      state: 'processing',
      delivery_type: 'home_delivery',
    });

    const result = await service.markKitchenOrderDelivered(ORDER_ID);

    // Entregar los platos es entregarlos al domiciliario, no al cliente. Si
    // el puente moviera la orden a `delivered`, el detalle perdería el botón
    // "Despachar Orden" y `createFromOrder` rechazaría la remisión (exige
    // `processing`/`pending_payment`).
    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('processing');
    expect(result.order?.state).toBe('processing');
  });

  it('idempotencia: orden ya en delivered devuelve la fila sin transicionar', async () => {
    const { service, updateSpy } = buildService({ state: 'delivered' });

    const result = await service.markKitchenOrderDelivered(ORDER_ID);

    // Re-trigger desde KDS o reconexión SSE: no-op real. El listener decide
    // por `transitioned === true`, así que este no-op NO emite SSE.
    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('delivered');
    expect(result.order?.state).toBe('delivered');
  });

  it('idempotencia: orden en finished (auto-finalizada por job 4h) NO transiciona', async () => {
    const { service, updateSpy } = buildService({ state: 'finished' });

    const result = await service.markKitchenOrderDelivered(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('finished');
    expect(result.order?.state).toBe('finished');
  });

  it('validateTransition lanza: el error se propaga al listener', async () => {
    // Defensa en profundidad: el service NO silencia el error; el listener
    // captura con try/catch (log + swallow).
    const { service } = buildService({ state: 'processing' });
    jest
      .spyOn(service as any, 'validateTransition')
      .mockImplementation(() => {
        throw new BadRequestException('Invalid state transition');
      });

    await expect(
      service.markKitchenOrderDelivered(ORDER_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

/**
 * QUI-777 — Hermano reverso del describe anterior. Cubre
 * {@link OrderFlowService.revertKitchenOrderDelivery} (delivered → processing
 * cuando el KDS revierte un ticket terminal). Delega en la misma regla única
 * con dirección `reopen`: solo reabre si la reversa dejó algún ítem activo
 * sin entregar.
 */
describe('OrderFlowService.revertKitchenOrderDelivery — kitchen bridge reverse', () => {
  const ORDER_ID = 99;
  const DELIVERED = new Date('2026-11-30T12:00:00.000Z');

  const buildService = (
    order: { id: number; state: string; delivery_type?: string } | null,
    items: Array<{ delivered_at: Date | null; cancelled_at: Date | null }> = [
      { delivered_at: DELIVERED, cancelled_at: null },
      { delivered_at: null, cancelled_at: null },
    ],
  ) => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      order_items: { findMany: jest.fn().mockResolvedValue(items) },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    const updateSpy = jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: ORDER_ID, state: 'processing' });

    return { service, prismaMock, updateSpy };
  };

  it('happy path: orden en delivered con un ítem revertido transiciona a processing', async () => {
    const { service, updateSpy, prismaMock } = buildService({
      id: ORDER_ID,
      state: 'delivered',
    });

    const result = await service.revertKitchenOrderDelivery(ORDER_ID);

    expect(prismaMock.orders.findFirst).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      select: expect.objectContaining({ id: true, state: true, delivery_type: true }),
    });
    expect(prismaMock.order_items.findMany).toHaveBeenCalledWith({
      where: { order_id: ORDER_ID },
      select: { delivered_at: true, cancelled_at: true },
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(
      ORDER_ID,
      'processing',
      expect.objectContaining({ kitchen_delivery_reverted: true }),
      { source: 'kitchen_bridge' },
    );
    expect(result.transitioned).toBe(true);
    expect(result.previousState).toBe('delivered');
    expect(result.order?.state).toBe('processing');
  });

  it('todos los ítems siguen entregados → no reabre (nada pendiente)', async () => {
    const { service, updateSpy } = buildService(
      { id: ORDER_ID, state: 'delivered' },
      [{ delivered_at: DELIVERED, cancelled_at: null }],
    );

    const result = await service.revertKitchenOrderDelivery(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
  });

  it('idempotencia: orden inexistente (findFirst retorna null) NO transiciona', async () => {
    const { service, updateSpy } = buildService(null);

    const result = await service.revertKitchenOrderDelivery(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.order).toBeNull();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBeNull();
  });

  it('idempotencia: orden en processing (ya estaba) NO transiciona', async () => {
    const { service, updateSpy } = buildService({
      id: ORDER_ID,
      state: 'processing',
    });

    const result = await service.revertKitchenOrderDelivery(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('processing');
    expect(result.order?.state).toBe('processing');
  });

  it('idempotencia: orden en finished (pago confirmado antes de la reversa) NO transiciona', async () => {
    const { service, updateSpy } = buildService({
      id: ORDER_ID,
      state: 'finished',
    });

    const result = await service.revertKitchenOrderDelivery(ORDER_ID);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(result.transitioned).toBe(false);
    expect(result.previousState).toBe('finished');
    expect(result.order?.state).toBe('finished');
  });

  it('validateTransition lanza: el error se propaga al listener', async () => {
    const { service } = buildService({ id: ORDER_ID, state: 'delivered' });
    jest
      .spyOn(service as any, 'validateTransition')
      .mockImplementation(() => {
        throw new BadRequestException('Invalid state transition');
      });

    await expect(
      service.revertKitchenOrderDelivery(ORDER_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

/**
 * PLAN-order-detail-cancel-item (paso 1) — contrato del seam compartido
 * {@link OrderFlowService.cancelOrderItem} (mudado de mesa).
 *
 * Cubre: 404 orden / 404 ítem ajeno, guards paid/terminal (409), motivo
 * obligatorio (422 en llamada directa), idempotencia, derivación del tipo
 * contable, soft cancel + recálculo con `cancelled_at IS NULL`, cancel KDS
 * `pending` in-tx + SSE post-commit, TOCTOU (ticket avanzado → merma sin
 * tocar cocina) y fail-loud si el KDS no está cableado.
 */
describe('OrderFlowService.cancelOrderItem — seam compartido', () => {
  const ORDER_ID = 1017;
  const ITEM_ID = 501;
  const TICKET_ID = 77;

  const unfiredItem = (overrides: Record<string, unknown> = {}) => ({
    id: ITEM_ID,
    product_name: 'Bandeja paisa',
    inventory_consumed_at_fire: false,
    cancelled_at: null,
    kitchen_ticket_items: [],
    ...overrides,
  });

  const firedItemPending = () => ({
    ...unfiredItem({ inventory_consumed_at_fire: true }),
    kitchen_ticket_items: [
      {
        id: 900,
        status: 'pending',
        kitchen_ticket_id: TICKET_ID,
        kitchen_ticket: { id: TICKET_ID, status: 'pending' },
      },
    ],
  });

  const buildService = (opts: {
    order?: Record<string, unknown>;
    orderError?: unknown;
    // `undefined` → ítem base sin disparar; `null` → ítem inexistente (404).
    item?: Record<string, unknown> | null;
    freshTicketStatus?: string | null;
    // C.8/F-082 — `order_item_taxes` (fila autoritativa persistida por
    // línea), no `tax_amount_item` (ambiguo en unidad, F-003): el `select`
    // real de `cancelOrderItem` pide la relación, no el campo suelto.
    activeItems?: Array<{
      total_price: number;
      order_item_taxes?: Array<{ tax_amount: number | null }>;
    }>;
    withKds?: boolean;
    // Factura de venta vigente de la orden (bloqueo ORD_INVOICED_LOCKED_001).
    lockingInvoice?: { id: number; status: string } | null;
  }) => {
    const txMock: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      // Sincronía cancelado orden↔cocina: sin fila KDS viva por defecto.
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      kitchen_tickets: {
        findFirst: jest.fn().mockResolvedValue(
          opts.freshTicketStatus == null
            ? null
            : { status: opts.freshTicketStatus },
        ),
      },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      audit_logs: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 1 }) },
      inventory_cost_layers: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      payments: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(
          opts.activeItems ?? [{ total_price: 50000, order_item_taxes: [] }],
        ),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      order_items: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.item === undefined ? unfiredItem() : opts.item,
          ),
      },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(opts.lockingInvoice ?? null),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
    };
    const kitchenFireService = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      stockLevelManager as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      (opts.withKds === false ? undefined : kitchenFireService) as any,
    );

    if (opts.orderError !== undefined) {
      jest
        .spyOn(service as any, 'getOrder')
        .mockRejectedValue(opts.orderError);
    } else {
      jest
        .spyOn(service as any, 'getOrder')
        .mockResolvedValue(opts.order ?? { id: ORDER_ID, state: 'created' });
    }

    return { service, prismaMock, txMock, stockLevelManager, kitchenFireService };
  };

  it('404 si la orden no existe en la tienda', async () => {
    const { service, prismaMock } = buildService({
      orderError: new NotFoundException(`Order #${ORDER_ID} not found`),
    });

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prismaMock.order_items.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('no cancela una línea cuando la orden ya tiene cuentas financieras activas', async () => {
    const { service, prismaMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'draft', active_financial_split_id: 3 },
    });

    await expect(service.cancelOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió',
    )).rejects.toMatchObject({ errorCode: 'SPLIT_ACCOUNT_LOCKED' });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('no cancela una línea de una orden con factura electrónica vigente', async () => {
    const { service, prismaMock } = buildService({
      lockingInvoice: { id: 195, status: 'accepted' },
    });

    await expect(service.cancelOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió',
    )).rejects.toMatchObject({ errorCode: 'ORD_INVOICED_LOCKED_001' });
    expect(prismaMock.invoices.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          order_id: ORDER_ID,
          financial_account_id: null,
          status: { in: ['validated', 'sent', 'accepted', 'rejected'] },
        }),
      }),
    );
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('cancela la línea cuando la orden no tiene factura vigente', async () => {
    const { service, txMock, prismaMock } = buildService({ lockingInvoice: null });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');
    expect(txMock.order_items.update).toHaveBeenCalled();
    // Presupuesto explícito de la tx: el default de Prisma (5 s) vencía en
    // hora pico con 7-11 s reales.
    expect(prismaMock.$transaction).toHaveBeenCalledWith(
      expect.any(Function), { timeout: 20_000, maxWait: 5_000 },
    );
  });

  it('QUI-995 F3: cancelar una línea pide UNA vez el sync de producción con el id de la orden, después del commit', async () => {
    const { service, txMock, prismaMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'created' },
    });
    const emitAsync = jest.fn().mockResolvedValue([]);
    (service as any).eventEmitter = { emitAsync, emit: jest.fn() };
    let committed = false;
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      const out = await cb(txMock);
      committed = true;
      return out;
    });
    emitAsync.mockImplementation(async () => {
      expect(committed).toBe(true);
      return [];
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');

    expect(emitAsync).toHaveBeenCalledTimes(1);
    expect(emitAsync).toHaveBeenCalledWith('production.sale_sync', {
      order_id: ORDER_ID,
      store_id: 4,
    });
  });

  it('QUI-995 F3: una línea ya cancelada no pide el sync (idempotente, sin cambios)', async () => {
    const { service } = buildService({
      item: { id: ITEM_ID, product_name: 'Bandeja paisa', cancelled_at: new Date(), kitchen_ticket_items: [] },
    });
    const emitAsync = jest.fn().mockResolvedValue([]);
    (service as any).eventEmitter = { emitAsync, emit: jest.fn() };
    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');
    expect(emitAsync).not.toHaveBeenCalled();
  });

  it('si el split aparece tras la prelectura, el lock lo detecta antes del soft cancel', async () => {
    const { service, txMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'draft', active_financial_split_id: null },
    });
    txMock.orders.findFirst.mockResolvedValueOnce({ active_financial_split_id: 3 });

    await expect(service.cancelOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió',
    )).rejects.toMatchObject({ errorCode: 'SPLIT_ACCOUNT_LOCKED' });
    expect(txMock.order_items.update).not.toHaveBeenCalled();
    expect(txMock.orders.update).not.toHaveBeenCalled();
  });

  it('404 si el ítem no pertenece a la orden (sin filtrar)', async () => {
    const { service, prismaMock } = buildService({ item: null });

    await expect(
      service.cancelOrderItem(ORDER_ID, 999999, 'cliente se arrepintió'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prismaMock.order_items.findFirst).toHaveBeenCalledWith({
      where: { id: 999999, order_id: ORDER_ID },
      select: expect.anything(),
    });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('idempotencia: ítem ya cancelado devuelve la vista sin reescribir', async () => {
    const CANCELLED_AT = new Date('2026-09-01T12:00:00.000Z');
    const { service, prismaMock, kitchenFireService } = buildService({
      item: unfiredItem({ cancelled_at: CANCELLED_AT }),
    });

    const result = await service.cancelOrderItem(
      ORDER_ID,
      ITEM_ID,
      'segundo intento con otro motivo',
    );

    expect((result as any).id).toBe(ORDER_ID);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
    expect(kitchenFireService.emitTicketCancelledEvent).not.toHaveBeenCalled();
  });

  it('saldo tras cancelación: COD pendiente de 156000 queda en 38000 en la misma tx', async () => {
    const { service, txMock } = buildService({
      order: {
        id: ORDER_ID, store_id: 4, state: 'pending_payment', payment_form: '1',
        grand_total: new Prisma.Decimal(156000), remaining_balance: new Prisma.Decimal(156000),
        payments: [{
          id: 8556, state: 'pending', amount: new Prisma.Decimal(156000),
          store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
        }],
      },
      activeItems: [{ total_price: 38000, order_item_taxes: [] }],
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');

    expect(txMock.orders.update).toHaveBeenCalledTimes(1);
    expect(txMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({
        grand_total: new Prisma.Decimal(38000),
        remaining_balance: new Prisma.Decimal(38000),
      }),
    });
    expect(txMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [8556] }, order_id: ORDER_ID, state: 'pending' },
      data: expect.objectContaining({ amount: new Prisma.Decimal(38000) }),
    });
  });

  it('saldo tras cancelación: no sobrescribe el saldo de una orden crédito', async () => {
    const { service, txMock } = buildService({
      order: {
        id: ORDER_ID, store_id: 4, state: 'created', payment_form: '2',
        remaining_balance: new Prisma.Decimal(156000), payments: [],
      },
      activeItems: [{ total_price: 38000, order_item_taxes: [] }],
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');

    expect(txMock.orders.update).toHaveBeenCalledTimes(1);
    expect(txMock.orders.update.mock.calls[0][0].data).not.toHaveProperty('remaining_balance');
    expect(txMock.orders.update.mock.calls[0][0].data.grand_total).toEqual(new Prisma.Decimal(38000));
  });

  it('saldo tras cancelación: el recálculo aislado descuenta abonos con precisión Decimal', async () => {
    const { service, txMock } = buildService({
      activeItems: [{ total_price: 38000.01, order_item_taxes: [] }],
    });

    // El seam público rechaza cualquier pago liquidado; probar su aritmética
    // por separado no habilita la cancelación de una orden ya cobrada.
    await service['recalcOrderTotalsAfterItemCancelInTx'](txMock, {
      payment_form: '1',
      payments: [
        { state: 'succeeded', amount: new Prisma.Decimal(10000.02) },
        { state: 'pending', amount: new Prisma.Decimal(156000) },
      ],
    }, ORDER_ID, { orderItemIds: [ITEM_ID] });

    expect(txMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({ remaining_balance: new Prisma.Decimal(27999.99) }),
    });
  });

  it('saldo tras cancelación: el recálculo aislado nunca persiste saldo negativo', async () => {
    const { service, txMock } = buildService({
      activeItems: [{ total_price: 38000, order_item_taxes: [] }],
    });

    await service['recalcOrderTotalsAfterItemCancelInTx'](txMock, {
      payments: [{ state: 'captured', amount: new Prisma.Decimal(40000) }],
    }, ORDER_ID, { orderItemIds: [ITEM_ID] });

    expect(txMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({ remaining_balance: new Prisma.Decimal(0) }),
    });
  });

  it('409 si la orden tiene pago real succeeded, no un payment_status inexistente', async () => {
    const { service } = buildService({
      order: { id: ORDER_ID, state: 'created', payments: [{ state: 'succeeded' }] },
    });

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió'),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    });
  });

  describe('QUI-1210 S4 — reembolso antes de entrega con descuento de orden', () => {
    const lineRow = {
      id: 11,
      total_price: new Prisma.Decimal(600),
      tax_amount_item: 0,
      quantity: 1,
      weight: null,
      price_unit_quantity: null,
      order_item_taxes: [],
    };

    it('baja del descuento de cabecera la parte que se fue con el reembolso', async () => {
      const { service, txMock } = buildService({
        order: { id: ORDER_ID, store_id: 4, state: 'processing', payments: [] },
      });
      txMock.orders.findFirst.mockResolvedValue({ discount_amount: new Prisma.Decimal(100) });
      txMock.order_items.findMany.mockResolvedValue([lineRow]);
      jest
        .spyOn(service as any, 'cancelOrderItemInTx')
        .mockResolvedValue({ orderItemId: 11, alreadyCancelled: false });
      const recalc = jest
        .spyOn(service as any, 'recalcOrderTotalsFromActiveLinesInTx')
        .mockResolvedValue(undefined);
      // Line gross 600, its share of the discount 60: the refund returned 540.
      await service.cancelRefundedUndeliveredLinesInTx(
        txMock as any,
        { id: ORDER_ID, store_id: 4 },
        [{ orderItemId: 11, refundAmount: 540 }],
        'cliente no lo quiso',
      );
      expect(recalc).toHaveBeenCalledWith(txMock, expect.anything(), ORDER_ID, {
        discountOverride: 40,
        keepTip: true,
      });
    });

    it('sin descuento de orden recalcula como antes', async () => {
      const { service, txMock } = buildService({
        order: { id: ORDER_ID, store_id: 4, state: 'processing', payments: [] },
      });
      txMock.orders.findFirst.mockResolvedValue({ discount_amount: new Prisma.Decimal(0) });
      jest
        .spyOn(service as any, 'cancelOrderItemInTx')
        .mockResolvedValue({ orderItemId: 11, alreadyCancelled: false });
      const recalc = jest
        .spyOn(service as any, 'recalcOrderTotalsFromActiveLinesInTx')
        .mockResolvedValue(undefined);
      await service.cancelRefundedUndeliveredLinesInTx(
        txMock as any,
        { id: ORDER_ID, store_id: 4 },
        [{ orderItemId: 11, refundAmount: 600 }],
        'cliente no lo quiso',
      );
      // QUI-1293 — la propina cobrada se conserva (también la porcentual).
      expect(recalc).toHaveBeenCalledWith(txMock, expect.anything(), ORDER_ID, {
        keepTip: true,
      });
    });
  });

  describe('QUI-1210 S3.3 — detalle de la orden con abono (allowPartialPayment)', () => {
    const freshOrderAfterRecalc = (txMock: any, fresh: Record<string, unknown>) => {
      txMock.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.grand_total ? fresh : { active_financial_split_id: null },
        ),
      );
    };

    it('cancela la línea cuando el abono cabe en el total que queda', async () => {
      const { service, txMock } = buildService({
        order: { id: ORDER_ID, store_id: 4, state: 'processing', payments: [{ state: 'succeeded' }] },
      });
      txMock.payments.findFirst.mockResolvedValue({ id: 81 });
      freshOrderAfterRecalc(txMock, {
        grand_total: new Prisma.Decimal(70000),
        payments: [{ state: 'succeeded', amount: new Prisma.Decimal(30000), withheld_amount: 0 }],
        refunds: [],
      });

      await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
        allowPartialPayment: true,
      });

      expect(txMock.order_items.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ITEM_ID },
          data: expect.objectContaining({ cancelled_at: expect.any(Date) }),
        }),
      );
    });

    it('rechaza (y revierte) si lo pagado supera el total que quedaría: la salida es el reembolso', async () => {
      const { service, txMock } = buildService({
        order: { id: ORDER_ID, store_id: 4, state: 'processing', payments: [{ state: 'succeeded' }] },
      });
      freshOrderAfterRecalc(txMock, {
        grand_total: new Prisma.Decimal(60000),
        payments: [{ state: 'succeeded', amount: new Prisma.Decimal(100000), withheld_amount: 0 }],
        refunds: [],
      });

      await expect(
        service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
          allowPartialPayment: true,
        }),
      ).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_PAID_001',
        message: expect.stringContaining('reembólsalo desde el detalle de la orden'),
      });
    });

    it('una orden finalizada sigue bloqueada aunque venga del detalle', async () => {
      const { service, prismaMock } = buildService({
        order: { id: ORDER_ID, state: 'finished', payments: [{ state: 'succeeded' }] },
      });

      await expect(
        service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
          allowPartialPayment: true,
        }),
      ).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1210 — venta a crédito (payment_form 2)', () => {
    const creditOrder = (overrides: Record<string, unknown> = {}) => ({
      id: ORDER_ID, store_id: 4, state: 'processing', payment_form: '2',
      grand_total: new Prisma.Decimal(100000), remaining_balance: new Prisma.Decimal(100000),
      total_paid: new Prisma.Decimal(0), payments: [], ...overrides,
    });
    const cancelFromDetail = (service: OrderFlowService) =>
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
        allowPartialPayment: true,
      });
    const expectNothingWritten = (
      txMock: any,
      stockLevelManager: { releaseReservationQuantity?: jest.Mock; updateStock: jest.Mock },
    ) => {
      expect(txMock.order_items.update).not.toHaveBeenCalled();
      expect(txMock.orders.update).not.toHaveBeenCalled();
      expect(txMock.payments.updateMany).not.toHaveBeenCalled();
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    };

    it.each([
      [
        'cobrado en caja',
        { total_paid: new Prisma.Decimal(20000), payments: [{ state: 'succeeded', amount: new Prisma.Decimal(20000) }] },
      ],
      ['recibido en Cuentas por Cobrar (sin fila de pago)', { total_paid: new Prisma.Decimal(20000) }],
    ])('con abono %s: rechaza con la salida y no cambia nada', async (_label, abono) => {
      const { service, prismaMock, txMock, stockLevelManager } = buildService({
        order: creditOrder({ remaining_balance: new Prisma.Decimal(80000), ...abono }),
      });

      await expect(cancelFromDetail(service)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
        message: expect.stringContaining(
          'No se puede cancelar un ítem de una venta a crédito que ya tiene abonos',
        ),
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expectNothingWritten(txMock, stockLevelManager);
    });

    it('un abono que entra después de la prelectura se detecta bajo el candado y no cambia nada', async () => {
      const { service, txMock, stockLevelManager } = buildService({ order: creditOrder() });
      txMock.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.payment_form
            ? { payment_form: '2', total_paid: new Prisma.Decimal(20000), payments: [{ state: 'succeeded' }] }
            : { active_financial_split_id: null },
        ),
      );

      await expect(cancelFromDetail(service)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
      });
      expectNothingWritten(txMock, stockLevelManager);
    });

    it('sin abono: cancela y recalcula el total como antes', async () => {
      const { service, txMock } = buildService({
        order: creditOrder(),
        activeItems: [{ total_price: 70000, order_item_taxes: [] }],
      });
      txMock.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.payment_form
            ? { payment_form: '2', total_paid: new Prisma.Decimal(0), payments: [] }
            : args?.select?.grand_total
              ? { grand_total: new Prisma.Decimal(70000), payments: [], refunds: [] }
              : { active_financial_split_id: null },
        ),
      );

      await cancelFromDetail(service);

      expect(txMock.order_items.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ITEM_ID },
          data: expect.objectContaining({ cancelled_at: expect.any(Date) }),
        }),
      );
      expect(txMock.orders.update.mock.calls[0][0].data.grand_total).toEqual(new Prisma.Decimal(70000));
      expect(txMock.orders.update.mock.calls[0][0].data).not.toHaveProperty('remaining_balance');
    });

    it('contado con un pago que cabe en lo que queda: cancela y ajusta el saldo, sin cambios', async () => {
      const paid = { state: 'succeeded', amount: new Prisma.Decimal(20000), withheld_amount: 0 };
      const { service, txMock } = buildService({
        order: creditOrder({ payment_form: '1', total_paid: new Prisma.Decimal(20000), payments: [paid] }),
        activeItems: [{ total_price: 70000, order_item_taxes: [] }],
      });
      txMock.orders.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.select?.payment_form
            ? { payment_form: '1', total_paid: new Prisma.Decimal(20000), payments: [paid] }
            : args?.select?.grand_total
              ? { grand_total: new Prisma.Decimal(70000), payments: [paid], refunds: [] }
              : { active_financial_split_id: null },
        ),
      );

      await cancelFromDetail(service);

      expect(txMock.orders.update.mock.calls[0][0].data).toMatchObject({
        grand_total: new Prisma.Decimal(70000),
        remaining_balance: new Prisma.Decimal(50000),
      });
    });
  });

  it('QUI-1210 S2.4: con rejectSentOrDeliveredMessage (mesa), una línea disparada bajo el lock se rechaza y no se escribe', async () => {
    const { service, txMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'created', payments: [] },
    });
    txMock.order_items.findFirst = jest.fn().mockResolvedValue({
      delivered_at: null,
      inventory_consumed_at_fire: true,
      kitchen_ticket_items: [{ status: 'pending' }],
    });

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
        rejectSentOrDeliveredMessage: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden',
      }),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
      message: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden',
    });
    expect(txMock.order_items.update).not.toHaveBeenCalled();
  });

  it('QUI-1210 S2.4: con la línea aún sin enviar bajo el lock, la mesa cancela como antes', async () => {
    const { service, txMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'created', payments: [] },
    });
    txMock.order_items.findFirst = jest.fn().mockResolvedValue({
      delivered_at: null,
      inventory_consumed_at_fire: false,
      kitchen_ticket_items: [],
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', undefined, {
      rejectSentOrDeliveredMessage: 'x',
    });
    expect(txMock.order_items.update).toHaveBeenCalled();
  });

  describe('QUI-1278 — línea «Por entregar» en el KDS (producto que no se prepara)', () => {
    const deliveryRow = {
      id: 900,
      status: 'ready',
      is_delivery_only: true,
      kitchen_ticket_id: TICKET_ID,
      kitchen_ticket: { id: TICKET_ID, status: 'ready' },
    };
    const build = () => {
      const h = buildService({
        order: { id: ORDER_ID, store_id: 4, state: 'processing', payments: [] },
        item: unfiredItem({
          product_name: 'Agua',
          product_id: 55,
          product_variant_id: null,
          quantity: 2,
          products: { product_type: 'physical' },
          kitchen_ticket_items: [deliveryRow],
        }),
      });
      (h.stockLevelManager as any).releaseReservationQuantity = jest.fn().mockResolvedValue(2);
      (h.kitchenFireService as any).emitTicketUpdatedEvent = jest.fn().mockResolvedValue(undefined);
      h.txMock.order_items.findFirst = jest.fn().mockResolvedValue({
        delivered_at: null,
        inventory_consumed_at_fire: false,
        kitchen_ticket_items: [{ status: 'ready', is_delivery_only: true }],
      });
      h.txMock.kitchen_ticket_items.findFirst.mockResolvedValue({
        id: 900,
        status: 'ready',
        kitchen_ticket_id: TICKET_ID,
      });
      h.txMock.kitchen_ticket_items.update = jest.fn().mockResolvedValue({});
      h.txMock.kitchen_ticket_items.findMany.mockResolvedValue([{ status: 'cancelled' }]);
      h.txMock.kitchen_tickets.update = jest.fn().mockResolvedValue({});
      return h;
    };

    it.each([
      ['desde la orden', {}],
      ['desde la mesa (verificación bajo el lock)', { rejectSentOrDeliveredMessage: 'x' }],
    ])('cancelarla %s quita la fila del KDS y libera la reserva', async (_label, opts) => {
      const { service, txMock, stockLevelManager, kitchenFireService } = build();

      await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'se pidió por error', undefined, opts);

      expect(txMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect(txMock.kitchen_tickets.update).toHaveBeenCalledWith({
        where: { id: TICKET_ID },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect((stockLevelManager as any).releaseReservationQuantity).toHaveBeenCalledWith(
        'order', ORDER_ID, 55, undefined, 2, 'cancelled', txMock,
      );
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(kitchenFireService.emitTicketCancelledEvent).toHaveBeenCalledWith(TICKET_ID);
      expect(txMock.order_items.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ITEM_ID },
          data: expect.objectContaining({ cancelled_at: expect.any(Date) }),
        }),
      );
    });

    it('si el ticket tiene otras líneas vivas, la cancelación emite ticket.updated', async () => {
      const { service, txMock, kitchenFireService } = build();
      txMock.kitchen_ticket_items.findMany.mockResolvedValue([{ status: 'cancelled' }, { status: 'pending' }]);

      await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'se pidió por error', undefined, {
        rejectSentOrDeliveredMessage: 'x',
      });

      expect(txMock.kitchen_tickets.update).not.toHaveBeenCalled();
      expect((kitchenFireService as any).emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    });

    it('la mesa sigue rechazando una fila de entrega ya entregada', async () => {
      const { service, txMock } = build();
      txMock.order_items.findFirst.mockResolvedValue({
        delivered_at: new Date(),
        inventory_consumed_at_fire: false,
        kitchen_ticket_items: [{ status: 'delivered', is_delivery_only: true }],
      });

      await expect(
        service.cancelOrderItem(ORDER_ID, ITEM_ID, 'se pidió por error', undefined, { rejectSentOrDeliveredMessage: 'bloqueada' }),
      ).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
      expect(txMock.order_items.update).not.toHaveBeenCalled();
    });
  });

  it('si el pago entra después de la prelectura, el lock impide cancelar la línea', async () => {
    const { service, txMock } = buildService({
      order: { id: ORDER_ID, store_id: 4, state: 'created', payments: [] },
    });
    txMock.payments.findFirst.mockResolvedValueOnce({ id: 81 });

    await expect(service.cancelOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió',
    )).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
    expect(txMock.order_items.update).not.toHaveBeenCalled();
    expect(txMock.orders.update).not.toHaveBeenCalled();
  });

  it('409 si la orden está finished aunque no traiga el campo legado completed', async () => {
    const { service } = buildService({
      order: { id: ORDER_ID, state: 'finished', payments: [] },
    });

    await expect(service.cancelOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió',
    )).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' });
  });

  it('409 si la orden está en estado terminal', async () => {
    const { service, prismaMock } = buildService({
      order: { id: ORDER_ID, state: 'cancelled' },
    });

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió'),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('422 si el motivo tiene menos de 3 caracteres (defensa en profundidad)', async () => {
    const { service, prismaMock } = buildService({});

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'x'),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('happy before_fire: soft cancel + recálculo excluyendo cancelados', async () => {
    const { service, txMock, kitchenFireService } = buildService({
      activeItems: [
        { total_price: 50000, order_item_taxes: [{ tax_amount: 8000 }] },
        { total_price: 20000, order_item_taxes: [{ tax_amount: 0 }] },
      ],
    });

    await service.cancelOrderItem(
      ORDER_ID,
      ITEM_ID,
      '  cliente se arrepintió  ',
    );

    expect(txMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({
        cancellation_reason: 'cliente se arrepintió',
        cancellation_type: 'before_fire',
        updated_at: expect.any(Date),
      }),
    });
    const updateData = txMock.orders.update.mock.calls[0][0].data;
    expect(Number(updateData.subtotal_amount)).toBe(70000);
    expect(Number(updateData.tax_amount)).toBe(8000);
    expect(Number(updateData.grand_total)).toBe(78000);
    expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
    expect(kitchenFireService.emitTicketCancelledEvent).not.toHaveBeenCalled();
  });

  it('ajusta el marcador COD pendiente al nuevo total tras cancelar un ítem', async () => {
    const { service, txMock } = buildService({
      order: {
        id: ORDER_ID, store_id: 4, state: 'pending_payment',
        shipping_cost: 5000,
        payments: [{
          id: 88, state: 'pending', amount: 71000,
          store_payment_method: {
            system_payment_method: { processing_mode: 'ON_DELIVERY' },
          },
        }],
      },
      activeItems: [{ total_price: 38000, order_item_taxes: [] }],
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'plato cancelado');

    const orderData = txMock.orders.update.mock.calls[0][0].data;
    expect(Number(orderData.subtotal_amount)).toBe(38000);
    expect(Number(orderData.grand_total)).toBe(43000);
    expect(txMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [88] }, order_id: ORDER_ID, state: 'pending' },
      data: { amount: expect.anything(), updated_at: expect.any(Date) },
    });
    expect(Number(txMock.payments.updateMany.mock.calls[0][0].data.amount)).toBe(43000);
  });

  it('no ajusta un pago pendiente de pasarela al cancelar un ítem', async () => {
    const { service, txMock } = buildService({
      order: {
        id: ORDER_ID, store_id: 4, state: 'pending_payment',
        payments: [{
          id: 89, state: 'pending', amount: 71000,
          store_payment_method: {
            system_payment_method: { processing_mode: 'ONLINE' },
          },
        }],
      },
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'plato cancelado');
    expect(txMock.payments.updateMany).not.toHaveBeenCalled();
  });

  // C.8/F-082 (blocker) — antes el recálculo escribía `grand_total` como
  // `subtotal + tax` a secas: envío, propina y descuento vivos en la orden
  // se perdían apenas se cancelaba UN ítem, aunque la orden siguiera
  // teniendo ambos cargos. Ahora los conserva (`shipping_cost + tip_amount
  // - discount_amount`), clampado a 0.
  it('F-082: conserva envío, propina y descuento al recalcular grand_total', async () => {
    const { service, txMock } = buildService({
      order: {
        id: ORDER_ID,
        state: 'created',
        shipping_cost: 12000,
        tip_amount: 20000,
        discount_amount: 5000,
      },
      activeItems: [
        { total_price: 50000, order_item_taxes: [{ tax_amount: 9500 }] },
        { total_price: 50000, order_item_taxes: [{ tax_amount: 9500 }] },
      ],
    });

    await service.cancelOrderItem(
      ORDER_ID,
      ITEM_ID,
      'cliente pidió una línea de menos',
    );

    const updateData = txMock.orders.update.mock.calls[0][0].data;
    expect(Number(updateData.subtotal_amount)).toBe(100000);
    expect(Number(updateData.tax_amount)).toBe(19000);
    // 100000 + 19000 + 12000 (envío) + 20000 (propina) - 5000 (descuento)
    expect(Number(updateData.grand_total)).toBe(146000);
  });

  it('happy after_fire pending: cancela el ticket in-tx + SSE post-commit', async () => {
    const { service, txMock, kitchenFireService } = buildService({
      item: firedItemPending(),
      freshTicketStatus: 'pending',
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'se quemó el plato');

    expect(kitchenFireService.cancelTicketItemInTx).toHaveBeenCalledTimes(1);
    expect(kitchenFireService.cancelTicketItemInTx.mock.calls[0][1]).toBe(
      TICKET_ID,
    );
    expect(kitchenFireService.emitTicketCancelledEvent).toHaveBeenCalledWith(
      TICKET_ID,
    );
    expect(txMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_waste' }),
    });
  });

  it('TOCTOU: ticket avanzado en cocina → rechaza antes de mover stock o KDS', async () => {
    const { service, txMock, kitchenFireService } = buildService({
      item: firedItemPending(),
      freshTicketStatus: 'in_preparation',
    });

    await expect(service.cancelOrderItem(ORDER_ID, ITEM_ID, 'el cliente se fue')).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });

    expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
    expect(kitchenFireService.emitTicketCancelledEvent).not.toHaveBeenCalled();
    expect(txMock.order_items.update).not.toHaveBeenCalled();
  });

  it('cancellation_type explícito se respeta aunque sea inconsistente', async () => {
    const { service, txMock, stockLevelManager } = buildService({});

    await service.cancelOrderItem(
      ORDER_ID,
      ITEM_ID,
      'merma pactada con el dueño',
      'after_fire_waste',
    );

    expect(txMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_waste' }),
    });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('falla fuerte si KitchenFireService no está cableado', async () => {
    const { service } = buildService({ withKds: false });

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('OrderFlowService — charge-time shipping gate (A.2 CP-facturacion-fixes)', () => {
  const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };

  const buildService = (probe: any) => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(probe),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      { assertSessionForSales: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, prismaMock };
  };

  const physicalProbe = (over: any = {}) => ({
    id: 1,
    state: 'created',
    customer_id: 5,
    store_id: 4,
    delivery_type: 'other',
    shipping_method_id: null,
    order_items: [
      { products: { product_type: 'physical' } },
    ],
    ...over,
  });

  it.each(['home_delivery', 'other'])(
    'blocks charging a %s order without shipping BEFORE the state claim',
    async (delivery_type) => {
      const { service, prismaMock } = buildService(
        physicalProbe({ delivery_type }),
      );

      await expect(service.payOrder(1, DTO)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_SHIP_CHARGE_001.code,
      });
      // Read-only gate: the race claim was never taken.
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    },
  );

  it('lets the charge through once a method is assigned', async () => {
    const { service, prismaMock } = buildService(
      physicalProbe({ shipping_method_id: 9 }),
    );

    try {
      await service.payOrder(1, DTO);
    } catch (e: any) {
      // Fails LATER (payment-method lookup unmocked here), never on the gate.
      expect(e?.errorCode).not.toBe(ErrorCodes.ORD_SHIP_CHARGE_001.code);
    }
    expect(prismaMock.orders.updateMany).toHaveBeenCalled();
  });

  it.each(['pickup', 'direct_delivery', 'dine_in'])(
    'does not block a %s order without shipping',
    async (delivery_type) => {
      const { service, prismaMock } = buildService(
        physicalProbe({ delivery_type }),
      );
      try {
        await service.payOrder(1, DTO);
      } catch (e: any) {
        // A later, unmocked payment step may reject; the shipping gate may not.
        expect(e?.errorCode).not.toBe(ErrorCodes.ORD_SHIP_CHARGE_001.code);
      }
      expect(prismaMock.orders.updateMany).toHaveBeenCalled();
    },
  );

  it('exempts services-only carts', async () => {
    const servicesOnly = buildService(
      physicalProbe({
        order_items: [{ products: { product_type: 'service' } }],
      }),
    );
    try {
      await servicesOnly.service.payOrder(1, DTO);
    } catch (e: any) {
      expect(e?.errorCode).not.toBe(ErrorCodes.ORD_SHIP_CHARGE_001.code);
    }
    expect(servicesOnly.prismaMock.orders.updateMany).toHaveBeenCalled();
  });
});

/**
 * Paso 2 sync cocina↔orden — propagación orden→cocina en
 * {@link OrderFlowService.deliverOrderItem} (DESPUÉS del stamp de
 * `delivered_at`, incluido el caso idempotente).
 *
 * Cubre: (a) ticket ready mono-ítem no-takeaway → deliver estampa el ítem,
 * cierra el ticket y evalúa la regla única `syncOrderDeliveryFromItems`
 * (la orden pasa a `delivered` si todos sus ítems activos están entregados);
 * (b) ticket con hermano pendiente → solo la
 * fila del ítem cambia, ticket sigue abierto, sin evento; (c) ítem ya
 * delivered + fila ready (caso 6229) → reconcilia sin re-estampar;
 * (d) re-disparo en cocina (pending) → no toca; (e) sin filas → nada.
 *
 * Guards intactos: 404, idempotencia del stamp y ORDER_ITEM_NOT_DELIVERABLE
 * no se tocan — el sync es best-effort post-commit.
 */
describe('OrderFlowService.deliverOrderItem — sync orden→cocina (paso 2)', () => {
  const ORDER_ID = 2001;
  const ITEM_ID = 701;
  const STORE_ID = 4;
  const TICKET_ID = 55;

  const readyItem = (overrides: Record<string, unknown> = {}) => ({
    id: ITEM_ID,
    order_id: ORDER_ID,
    product_name: 'Pollo asado',
    item_type: 'prepared',
    delivered_at: null,
    kitchen_ticket_items: [{ id: 900, status: 'ready' }],
    ...overrides,
  });

  const buildService = (opts: {
    order?: Record<string, unknown>;
    // `undefined` → ítem base ready; `null` → ítem inexistente (404).
    item?: Record<string, unknown> | null;
    latestRow?: { id: number; status: string; kitchen_ticket_id: number } | null;
    // Filas del ticket VISTAS tras marcar la nuestra (el mock no muta solo).
    ticketRows?: Array<{ status: string }>;
    orderTickets?: Array<{ status: string }>;
  }) => {
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const kitchenFireService = {
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
    };
    const commitOrderLines = jest.fn().mockResolvedValue({ committedItemCount: 1, totalCost: 0 });
    const orderView = {
      id: ORDER_ID,
      store_id: STORE_ID,
      state: 'processing',
      delivery_type: 'direct_delivery',
      ...(opts.order ?? {}),
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn().mockResolvedValue(orderView) },
      $transaction: jest.fn(async (callback: any) => callback(prismaMock)),
      // QUI-1192 r8: the delivery takes the order lifecycle lock (order row + payments).
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: orderView.state }]),
      // kitchen_mode (modo cocina fisica): sin ajustes => 'virtual'.
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      order_items: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.item === undefined ? readyItem() : opts.item,
          ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      kitchen_ticket_items: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.latestRow === undefined ? null : opts.latestRow,
          ),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(opts.ticketRows ?? []),
      },
      kitchen_tickets: {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(opts.orderTickets ?? []),
      },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitter as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { commitOrderLines } as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(orderView);
    // La decisión de estado de la orden es de la regla única (cubierta en su
    // propio describe); aquí solo se verifica que `deliverOrderItem` la pide.
    const syncSpy = jest
      .spyOn(service, 'syncOrderDeliveryFromItems')
      .mockResolvedValue({ order: orderView, transitioned: false, previousState: 'processing' as any });
    return { service, prismaMock, eventEmitter, kitchenFireService, orderView, commitOrderLines, syncSpy };
  };

  // QUI-1505 — por cada tipo que la tienda apague en cocina queda esta salida:
  // caja o mesero lo entregan desde la orden o la mesa, y se sabe desde dónde.
  it.each([
    ['Mesa', { delivery_type: 'dine_in' }, 'table'],
    ['Mostrador', { delivery_type: 'direct_delivery' }, 'order'],
    ['Para llevar', { delivery_type: 'pickup' }, 'order'],
    ['Domicilio', { delivery_type: 'home_delivery' }, 'order'],
    ['Otro', { delivery_type: 'other' }, 'order'],
    ['Programados', { fulfillment_schedule: { status: 'scheduled' } }, 'order'],
  ] as const)('QUI-1505: «%s» apagado en cocina se entrega desde la orden o la mesa', async (_l, order, from) => {
    const { service, prismaMock } = buildService({ order });
    const record = jest.fn().mockResolvedValue(null);
    (service as any).orderHistoryService = { record };

    await service.deliverOrderItem(ORDER_ID, ITEM_ID, { from });

    expect(prismaMock.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: ITEM_ID, order_id: ORDER_ID },
      data: expect.objectContaining({ delivered_at: expect.any(Date) }),
    });
    expect(record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'item_delivered',
        orderItemId: ITEM_ID,
        payload: expect.objectContaining({ from }),
      }),
    );
  });

  it('QUI-1458: si cocina deshace el «Listo» mientras se entrega, no se entrega ni mueve stock', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({});
    prismaMock.order_items.findFirst
      .mockResolvedValueOnce(readyItem())
      .mockResolvedValueOnce(readyItem({ kitchen_ticket_items: [{ status: 'in_preparation' }] }));
    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      errorCode: 'ORDER_ITEM_NOT_DELIVERABLE',
    });
    expect(commitOrderLines).not.toHaveBeenCalled();
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('rechaza entrega de plato physical aún pendiente en cocina sin mover stock ni sello', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({
      item: readyItem({
        item_type: 'physical',
        products: { product_type: 'prepared' },
        skip_kds: false,
        kitchen_ticket_items: [{ id: 900, status: 'pending' }],
      }),
    });

    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      errorCode: ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE.code,
    });
    expect(commitOrderLines).not.toHaveBeenCalled();
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('QUI-1396: entregar algo que no pasó por cocina avisa a las otras pantallas; repetirlo no', async () => {
    const soda = readyItem({ item_type: 'physical', product_name: 'Gaseosa', kitchen_ticket_items: [] });
    const first = buildService({ item: soda });
    await first.service.deliverOrderItem(ORDER_ID, ITEM_ID);
    expect(first.eventEmitter.emit).toHaveBeenCalledWith('order.items_changed', {
      store_id: STORE_ID,
      order_id: ORDER_ID,
    });

    const again = buildService({ item: { ...soda, delivered_at: new Date() } });
    await again.service.deliverOrderItem(ORDER_ID, ITEM_ID);
    expect(again.eventEmitter.emit).not.toHaveBeenCalledWith('order.items_changed', expect.anything());
  });

  it('QUI-761 P2-1 (opción B): plato con última fila expired se entrega desde la orden; la fila KDS queda expired', async () => {
    // Antes (r2, opción A) este caso exigía el bloqueo ORDER_ITEM_EXPIRED.
    // Decisión de Rafael (1-dic): el mesero SÍ puede entregar un vencido.
    const { service, prismaMock, commitOrderLines, syncSpy } = buildService({
      item: readyItem({ kitchen_ticket_items: [{ id: 900, status: 'expired' }] }),
      latestRow: { id: 900, status: 'expired', kitchen_ticket_id: TICKET_ID },
    });

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(commitOrderLines).toHaveBeenCalledWith(ORDER_ID, [ITEM_ID],
      expect.objectContaining({ blockOnInsufficient: true }));
    expect(prismaMock.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: ITEM_ID, order_id: ORDER_ID },
      data: expect.objectContaining({ delivered_at: expect.any(Date) }),
    });
    // La fila KDS vencida no se reescribe (historia del día cerrado).
    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_tickets.update).not.toHaveBeenCalled();
    expect(syncSpy).toHaveBeenCalledWith(ORDER_ID, 'advance');
  });

  it('faltante al entregar no estampa delivered_at ni actualiza cocina', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({});
    commitOrderLines.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.INV_STOCK_002));

    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      errorCode: 'INV_STOCK_002',
    });
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
  });

  it('entregar un ítem hace commit solo de esa línea antes de estamparla', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({});

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(commitOrderLines).toHaveBeenCalledWith(ORDER_ID, [ITEM_ID],
      expect.objectContaining({ blockOnInsufficient: true }));
    expect(commitOrderLines.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.order_items.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('QUI-1192 r8: bajo el lock de la orden, si otra operación la anuló entre la lectura y la entrega, no se estampa ni se consume stock', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({});
    prismaMock.$queryRaw.mockResolvedValue([{ id: ORDER_ID, state: 'cancelled' }]);

    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      message: "No se puede marcar como entregado un ítem de una orden en estado 'cancelled'.",
    });
    expect(commitOrderLines).not.toHaveBeenCalled();
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('QUI-1192 r8: bajo el lock, una línea cancelada entre la lectura y la entrega no se entrega', async () => {
    const { service, prismaMock, commitOrderLines } = buildService({});
    // First read (outside): live; re-read under the lock: cancelled meanwhile.
    prismaMock.order_items.findFirst
      .mockResolvedValueOnce(readyItem())
      .mockResolvedValueOnce({ cancelled_at: new Date() });

    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      message: '"Pollo asado" se canceló; ya no se puede entregar.',
    });
    expect(commitOrderLines).not.toHaveBeenCalled();
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('(a) ticket ready mono-ítem no-takeaway → estampa, cierra ticket y evalúa la regla única de entrega', async () => {
    const { service, prismaMock, eventEmitter, kitchenFireService, orderView, syncSpy } = buildService({
      latestRow: { id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID },
      ticketRows: [{ status: 'delivered' }],
      orderTickets: [{ status: 'delivered' }],
    });

    const result = await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    // Stamp del ítem (el hecho de servicio).
    expect(prismaMock.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: ITEM_ID, order_id: ORDER_ID },
      data: expect.objectContaining({ delivered_at: expect.any(Date) }),
    });
    // Solo LA fila del ítem pasa a delivered.
    expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    // Ticket todo-terminal + ≥1 delivered → se cierra en delivered.
    expect(prismaMock.kitchen_tickets.update).toHaveBeenCalledWith({
      where: { id: TICKET_ID },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    // El estado de la orden lo decide la regla única, en línea (sin el
    // evento de cocina, que duplicaría la evaluación de la misma orden).
    expect(syncSpy).toHaveBeenCalledWith(ORDER_ID, 'advance');
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'kitchen.order_all_delivered',
      expect.anything(),
    );
    // Contrato intacto: devuelve la vista de la orden.
    expect(result).toEqual(orderView);
  });

  it('(b) ticket con hermano pendiente → solo la fila del ítem cambia, sin evento', async () => {
    const { service, prismaMock, eventEmitter, kitchenFireService } = buildService({
      latestRow: { id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID },
      ticketRows: [{ status: 'delivered' }, { status: 'pending' }],
      orderTickets: [{ status: 'ready' }],
    });

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    // El ticket sigue abierto (hermano pendiente) → no se cierra ni se emite.
    expect(prismaMock.kitchen_tickets.update).not.toHaveBeenCalled();
    expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('(c) ítem ya delivered + fila ready (caso 6229) → reconcilia sin re-estampar', async () => {
    const STAMP = new Date('2026-09-10T12:00:00.000Z');
    const { service, prismaMock, eventEmitter, syncSpy } = buildService({
      item: readyItem({ delivered_at: STAMP }),
      latestRow: { id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID },
      ticketRows: [{ status: 'delivered' }],
      orderTickets: [{ status: 'delivered' }],
    });

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    // Idempotencia del stamp: la primera entrega es la que ocurrió.
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    // Pero sí sincroniza: fila → delivered, ticket cierra, y la orden se
    // reevalúa con la regla única (re-entrega idempotente también cuenta).
    expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    expect(prismaMock.kitchen_tickets.update).toHaveBeenCalledWith({
      where: { id: TICKET_ID },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    expect(syncSpy).toHaveBeenCalledWith(ORDER_ID, 'advance');
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('(d) re-disparo en cocina (fila pending) → no toca cocina ni emite', async () => {
    const STAMP = new Date('2026-09-10T12:00:00.000Z');
    const { service, prismaMock, eventEmitter, orderView } = buildService({
      item: readyItem({ delivered_at: STAMP }),
      latestRow: { id: 901, status: 'pending', kitchen_ticket_id: TICKET_ID },
      ticketRows: [{ status: 'pending' }],
      orderTickets: [{ status: 'pending' }],
    });

    const result = await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_tickets.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(result).toEqual(orderView);
  });

  it('(dispatch) reconciles a pending kitchen row after physical delivery without a KDS order-state bridge', async () => {
    const { service, prismaMock, eventEmitter } = buildService({
      latestRow: { id: 901, status: 'pending', kitchen_ticket_id: TICKET_ID },
      ticketRows: [{ status: 'delivered' }],
      orderTickets: [{ status: 'delivered' }],
    });
    prismaMock.orders = {
      findFirst: jest.fn().mockResolvedValue({ id: ORDER_ID }),
    };
    prismaMock.order_items.findMany = jest.fn().mockResolvedValue([{ id: ITEM_ID }]);

    await (service as any).reconcileKitchenAfterDispatch(ORDER_ID, STORE_ID);

    expect(prismaMock.orders.findFirst).toHaveBeenCalledWith({
      where: { id: ORDER_ID, store_id: STORE_ID },
      select: { id: true },
    });
    expect(prismaMock.order_items.findMany).toHaveBeenCalledWith({
      where: {
        order_id: ORDER_ID,
        delivered_at: { not: null },
        cancelled_at: null,
        kitchen_ticket_items: { some: {} },
      },
      select: { id: true },
    });
    expect(prismaMock.kitchen_ticket_items.update).toHaveBeenCalledWith({
      where: { id: 901 },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    expect(prismaMock.kitchen_tickets.update).toHaveBeenCalledWith({
      where: { id: TICKET_ID },
      data: expect.objectContaining({ status: 'delivered' }),
    });
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'kitchen.order_all_delivered',
      expect.anything(),
    );
  });

  it('(dispatch) does not project kitchen for an order outside the explicit store', async () => {
    const { service, prismaMock } = buildService({});
    prismaMock.orders = { findFirst: jest.fn().mockResolvedValue(null) };
    prismaMock.order_items.findMany = jest.fn();

    await service.reconcileKitchenAfterDispatch(ORDER_ID, STORE_ID);

    expect(prismaMock.order_items.findMany).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
  });

  it('(e) sin filas de cocina → nada que hacer, contrato intacto', async () => {
    const { service, prismaMock, eventEmitter, orderView } = buildService({
      item: {
        ...readyItem(),
        item_type: 'physical',
        kitchen_ticket_items: [],
      },
      latestRow: null,
    });

    const result = await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_tickets.update).not.toHaveBeenCalled();
    // Sin ticket que avise, el único evento es el de la orden (QUI-1396).
    expect(eventEmitter.emit.mock.calls).toEqual([
      ['order.items_changed', { store_id: STORE_ID, order_id: ORDER_ID }],
    ]);
    expect(result).toEqual(orderView);
  });

  it('un plato pendiente rechaza sin escribir y dirige al operador al KDS', async () => {
    const { service, prismaMock } = buildService({
      item: readyItem({ kitchen_ticket_items: [{ id: 901, status: 'pending' }] }),
    });

    await expect(service.deliverOrderItem(ORDER_ID, ITEM_ID)).rejects.toMatchObject({
      errorCode: ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE.code,
      message: expect.stringMatching(/KDS/),
    });
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.kitchen_ticket_items.update).not.toHaveBeenCalled();
  });
});

/**
 * 1060 paso 1 — guarda de entregado en {@link OrderFlowService.cancelOrderItem}.
 *
 * Un ítem con `delivered_at != null` es un hecho de servicio consumado: la
 * cancelación normal lo rechaza con `ITEM_ALREADY_DELIVERED` (409) SIN mutar
 * nada (sin tx, sin KDS, sin stock, sin soft cancel). Cubre mesa, legacy y
 * detalle porque las tres rutas pasan por este seam.
 */
describe('OrderFlowService.cancelOrderItem — guarda delivered (1060 paso 1)', () => {
  const ORDER_ID = 3017;
  const ITEM_ID = 701;

  const deliveredItem = (overrides: Record<string, unknown> = {}) => ({
    id: ITEM_ID,
    product_name: 'Pollo asado',
    inventory_consumed_at_fire: false,
    cancelled_at: null,
    delivered_at: new Date('2026-09-10T12:00:00.000Z'),
    kitchen_ticket_items: [],
    ...overrides,
  });

  const buildService = (item: Record<string, unknown>) => {
    const txMock: any = {
      kitchen_tickets: { findFirst: jest.fn() },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orders: { update: jest.fn().mockResolvedValue({}) },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: { findFirst: jest.fn().mockResolvedValue(item) },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const kitchenFireService = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any,
    );
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue({ id: ORDER_ID, state: 'created' });
    return { service, prismaMock, txMock, kitchenFireService };
  };

  it('409 ITEM_ALREADY_DELIVERED sin mutación (ruta por defecto)', async () => {
    const { service, prismaMock, txMock, kitchenFireService } = buildService(
      deliveredItem(),
    );

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió'),
    ).rejects.toMatchObject({ errorCode: 'ITEM_ALREADY_DELIVERED' });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(txMock.order_items.update).not.toHaveBeenCalled();
    expect(txMock.orders.update).not.toHaveBeenCalled();
    expect(kitchenFireService.cancelTicketItemInTx).not.toHaveBeenCalled();
    expect(kitchenFireService.emitTicketCancelledEvent).not.toHaveBeenCalled();
  });

  it('409 ITEM_ALREADY_DELIVERED sin mutación (ruta con cancellation_type explícito)', async () => {
    const { service, prismaMock, txMock } = buildService(deliveredItem());

    await expect(
      service.cancelOrderItem(
        ORDER_ID,
        ITEM_ID,
        'merma pactada con el dueño',
        'after_fire_waste',
      ),
    ).rejects.toMatchObject({ errorCode: 'ITEM_ALREADY_DELIVERED' });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(txMock.order_items.update).not.toHaveBeenCalled();
  });

  it('el conflicto de estado domina: entregado + motivo corto sigue siendo 409', async () => {
    const { service, prismaMock } = buildService(deliveredItem());

    await expect(
      service.cancelOrderItem(ORDER_ID, ITEM_ID, 'x'),
    ).rejects.toMatchObject({ errorCode: 'ITEM_ALREADY_DELIVERED' });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

/**
 * 1060 paso 2 — reversa de entrega {@link OrderFlowService.cancelDeliveredOrderItem}.
 *
 * Único camino para cancelar un ítem ya entregado: exige motivo (mín 3) y
 * destino (`restock` | `waste`). `restock` devuelve las unidades al stock vía
 * `StockLevelManager`; `waste` no toca stock (la merma queda auditada). Ambas
 * escriben `audit_logs` (`order_item.cancel_delivered` con usuario, motivo y
 * destino) y devuelven la vista de la orden.
 */
describe('OrderFlowService.cancelDeliveredOrderItem — reversa (1060 paso 2)', () => {
  const ORDER_ID = 4017;
  const ITEM_ID = 801;

  const deliveredItem = (overrides: Record<string, unknown> = {}) => ({
    id: ITEM_ID,
    order_id: ORDER_ID,
    product_id: 11,
    product_variant_id: null,
    product_name: 'Pollo asado',
    quantity: 2,
    stock_units_consumed: 2,
    inventory_committed: true,
    delivered_at: new Date('2026-09-10T12:00:00.000Z'),
    cancelled_at: null,
    // H2/H4 — `cancelDeliveredOrderItem` now selects this to resolve the
    // ticket the item was fired under; default to "no ticket resolvable"
    // (legacy/untracked row) unless a test overrides it.
    kitchen_ticket_items: [],
    ...overrides,
  });

  const buildService = (opts: {
    order?: Record<string, unknown>;
    item?: Record<string, unknown> | null;
    activeItems?: Array<{
      total_price: number;
      order_item_taxes?: Array<{ tax_amount: number | null }>;
    }>;
    lockingInvoice?: { id: number; status: string } | null;
  }) => {
    const txMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      // Sincronía cancelado orden↔cocina: sin fila KDS viva por defecto.
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payments: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        // Línea sin adiciones descontadas, salvo que la prueba diga otra cosa.
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(
          opts.activeItems ?? [{ total_price: 30000, order_item_taxes: [] }],
        ),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        // Relectura del saldo bajo bloqueo: aquí se comprueba el recálculo anterior.
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      order_items: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.item === undefined ? deliveredItem() : opts.item,
          ),
      },
      invoices: {
        findFirst: jest.fn().mockResolvedValue(opts.lockingInvoice ?? null),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    };
    const auditService = { logCustom: jest.fn().mockResolvedValue(undefined) };
    const eventEmitter = { emit: jest.fn() };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitter as any,
      {} as any,
      {} as any,
      {} as any,
      stockLevelManager as any,
      {} as any,
      {} as any,
      auditService as any,
    );
    const orderView = {
      id: ORDER_ID,
      state: 'created',
      store_id: 4,
      ...(opts.order ?? {}),
    };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(orderView);
    return { service, prismaMock, txMock, stockLevelManager, auditService, eventEmitter };
  };

  it.each(['succeeded', 'captured', 'partially_refunded', 'refunded'])(
    '409 tipado si hay pago %s, sin tocar totales, stock ni auditoría',
    async (state) => {
      const { service, prismaMock, stockLevelManager, auditService } = buildService({
        order: { state: 'finished', payments: [{ state }] },
      });

      await expect(service.cancelDeliveredOrderItem(
        ORDER_ID, ITEM_ID, 'mosca en el plato', 'waste',
      )).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(auditService.logCustom).not.toHaveBeenCalled();
    },
  );

  describe('QUI-1210 — venta a crédito (payment_form 2)', () => {
    const credit = (overrides: Record<string, unknown> = {}) => ({
      state: 'processing', payment_form: '2', total_paid: new Prisma.Decimal(0), payments: [], ...overrides,
    });
    const reverse = (service: OrderFlowService) =>
      service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió', 'restock');

    it.each([
      ['recibido en Cuentas por Cobrar (sin fila de pago)', { total_paid: new Prisma.Decimal(20) }],
      ['cobrado en la orden', { total_paid: new Prisma.Decimal(20), payments: [{ state: 'succeeded' }] }],
    ])('con abono %s: rechaza antes de escribir', async (_label, abono) => {
      const { service, prismaMock, stockLevelManager } = buildService({ order: credit(abono) });

      await expect(reverse(service)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
        message: expect.stringContaining('Si el ítem ya se entregó, termina la entrega de la orden y usa Reembolso'),
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    });

    it('un abono que entra tras la prelectura se detecta bajo el candado y no cambia nada', async () => {
      const { service, txMock, stockLevelManager } = buildService({ order: credit() });
      txMock.orders.findFirst.mockImplementation(async (args: any) =>
        args?.select?.payment_form
          ? { payment_form: '2', total_paid: new Prisma.Decimal(20), payments: [] }
          : { active_financial_split_id: null },
      );

      await expect(reverse(service)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
      });
      expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.orders.findFirst.mock.invocationCallOrder[0],
      );
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(txMock.order_items.update).not.toHaveBeenCalled();
      expect(txMock.orders.update).not.toHaveBeenCalled();
    });

    it('sin abono: reversa y recalcula el total como antes', async () => {
      const { service, txMock, stockLevelManager } = buildService({
        order: credit(),
        activeItems: [{ total_price: 70, order_item_taxes: [] }],
      });
      txMock.orders.findFirst.mockResolvedValue({
        active_financial_split_id: null, payment_form: '2', total_paid: new Prisma.Decimal(0), payments: [],
      });

      await reverse(service);

      expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
      expect(txMock.orders.update.mock.calls[0][0].data.grand_total).toEqual(new Prisma.Decimal(70));
    });
  });

  it('no reversa una línea entregada de una orden con factura electrónica vigente', async () => {
    const { service, prismaMock, stockLevelManager } = buildService({
      order: { state: 'created', payments: [] },
      lockingInvoice: { id: 195, status: 'sent' },
    });

    await expect(service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió', 'waste',
    )).rejects.toMatchObject({ errorCode: 'ORD_INVOICED_LOCKED_001' });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('no reversa una línea entregada mientras exista split financiero activo', async () => {
    const { service, prismaMock, stockLevelManager } = buildService({
      order: { state: 'created', active_financial_split_id: 3, payments: [] },
    });

    await expect(service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió', 'waste',
    )).rejects.toMatchObject({ errorCode: 'SPLIT_ACCOUNT_LOCKED' });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('relee el split bajo lock antes de reversar una entrega', async () => {
    const { service, txMock, stockLevelManager } = buildService({
      order: { state: 'created', active_financial_split_id: null, payments: [] },
    });
    txMock.orders.findFirst.mockResolvedValueOnce({ active_financial_split_id: 3 });

    await expect(service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió', 'restock',
    )).rejects.toMatchObject({ errorCode: 'SPLIT_ACCOUNT_LOCKED' });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(txMock.order_items.update).not.toHaveBeenCalled();
  });

  it('si el cobro entra tras la prelectura, no reversa entrega ni stock', async () => {
    const { service, txMock, stockLevelManager } = buildService({
      order: { state: 'created', payments: [] },
    });
    txMock.payments.findFirst.mockResolvedValueOnce({ id: 81 });

    await expect(service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'cliente se arrepintió', 'restock',
    )).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(txMock.order_items.update).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'refunded', 'finished'])(
    '409 tipado para estado terminal %s sin pago',
    async (state) => {
      const { service, prismaMock } = buildService({ order: { state, payments: [] } });
      const error = await service.cancelDeliveredOrderItem(
        ORDER_ID, ITEM_ID, 'mosca en el plato', 'waste',
      ).catch((caught) => caught);

      expect(error.errorCode).toBe('ORD_ITEM_CANCEL_STATE_001');
      expect(error.getResponse()).toMatchObject({ details: { state } });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    },
  );

  it('prioriza el estado refunded aunque conserve un pago reembolsado', async () => {
    const { service, prismaMock, stockLevelManager } = buildService({
      order: { state: 'refunded', payments: [{ state: 'refunded' }] },
    });
    const error = await service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'reversa sobre reembolso', 'waste',
    ).catch((caught) => caught);

    expect(error.errorCode).toBe('ORD_ITEM_CANCEL_STATE_001');
    expect(error.getResponse()).toMatchObject({ details: { state: 'refunded' } });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('pago pendiente no impide cancelar un plato de cuenta abierta', async () => {
    const { service, prismaMock } = buildService({
      order: { state: 'processing', payments: [{ state: 'pending' }] },
    });
    await service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'mosca en el plato', 'waste',
    );
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    // Presupuesto explícito de la tx de la reversa (el default de 5 s vencía).
    expect(prismaMock.$transaction).toHaveBeenCalledWith(
      expect.any(Function), { timeout: 20_000, maxWait: 5_000 },
    );
  });

  it('reprecio COD pendiente al reversar una línea entregada sin cobrar', async () => {
    const { service, txMock } = buildService({
      order: {
        state: 'delivered', shipping_cost: 5000,
        payments: [{
          id: 92, state: 'pending', amount: 71000,
          store_payment_method: {
            system_payment_method: { processing_mode: 'ON_DELIVERY' },
          },
        }],
      },
      activeItems: [{ total_price: 38000, order_item_taxes: [] }],
    });

    await service.cancelDeliveredOrderItem(
      ORDER_ID, ITEM_ID, 'plato devuelto sin cobro', 'waste',
    );

    expect(Number(txMock.orders.update.mock.calls[0][0].data.grand_total)).toBe(43000);
    expect(txMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [92] }, order_id: ORDER_ID, state: 'pending' },
      data: { amount: expect.anything(), updated_at: expect.any(Date) },
    });
    expect(Number(txMock.payments.updateMany.mock.calls[0][0].data.amount)).toBe(43000);
  });

  it('restock: devuelve stock, cancela suave y audita con destino', async () => {
    const { service, txMock, stockLevelManager, auditService } = buildService(
      {},
    );

    const result = await service.cancelDeliveredOrderItem(
      ORDER_ID,
      ITEM_ID,
      'el cliente devolvió el plato intacto',
      'restock',
    );

    // Destino aplicado: las 2 unidades vuelven al stock como `return`.
    expect(
      stockLevelManager.getDefaultLocationForProduct,
      // Dentro de la tx de la reversa: sin `tx` cada consulta pide otra
      // conexión del pool y la reversa se queda colgada bajo carga.
    ).toHaveBeenCalledWith(11, undefined, txMock);
    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        product_id: 11,
        quantity_change: 2,
        movement_type: 'return',
        source_module: 'order_item_cancel_delivered',
        create_movement: true,
        validate_availability: false,
      }),
    );
    // Soft cancel con el tipo contable de la reversa. D.2+D.3: vocabulario
    // canónico — la reversa de entrega escribe after_fire_* (el remake lo
    // exige); 'before_fire' era el contrato pre-D.2 de 1060 paso 2.
    expect(txMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({
        cancellation_reason: 'el cliente devolvió el plato intacto',
        cancellation_type: 'after_fire_reused',
        updated_at: expect.any(Date),
      }),
    });
    // Auditoría con usuario, motivo y destino.
    expect(auditService.logCustom).toHaveBeenCalledTimes(1);
    expect(auditService.logCustom.mock.calls[0][1]).toBe(
      'order_item.cancel_delivered',
    );
    expect(auditService.logCustom.mock.calls[0][3]).toEqual(
      expect.objectContaining({
        order_id: ORDER_ID,
        order_item_id: ITEM_ID,
        reason: 'el cliente devolvió el plato intacto',
        destination: 'restock',
      }),
    );
    expect((result as any).id).toBe(ORDER_ID);
  });

  describe('QUI-1419 — el costo de lo que vuelve a la bodega', () => {
    // La venta sacó 2 unidades a $3.000; hoy el producto cuesta $5.000.
    const sold = [{ quantity_change: -2, total_cost: 6000 }];
    const build = () => {
      const ctx = buildService({ order: { order_number: 'V-8', stores: { organization_id: 9 } } });
      ctx.txMock.inventory_transactions.findMany.mockResolvedValue(sold);
      ctx.stockLevelManager.updateStock.mockResolvedValue({ cost_snapshot: { unit_cost: 5000, total_cost: 10000 } });
      const announced = () =>
        ctx.eventEmitter.emit.mock.calls.filter(([name]) => name === 'order_item.accounting.restocked');
      const reverse = (destination: 'restock' | 'waste' = 'restock') =>
        ctx.service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'lo devolvió', destination);
      return { ...ctx, announced, reverse };
    };

    it('vuelve al costo con el que salió, repone su capa y avisa a Contabilidad', async () => {
      const { stockLevelManager, announced, reverse } = build();
      await reverse();
      expect(stockLevelManager.updateStock.mock.calls[0][0]).toMatchObject({
        restores_cost: true, movement_unit_cost: 3000, quantity_change: 2,
      });
      expect(announced()).toEqual([[
        'order_item.accounting.restocked',
        expect.objectContaining({
          order_item_id: ITEM_ID, order_id: ORDER_ID, order_number: 'V-8', organization_id: 9,
          store_id: 4, total_cost: 6000, restocked_at: expect.any(Date),
          cost_exits: [{ order_item_id: ITEM_ID, cost: 6000 }],
        }),
      ]]);
    });

    it('como merma no mueve el costo', async () => {
      const { announced, reverse } = build();
      await reverse('waste');
      expect(announced()).toEqual([]);
    });

    it('entregado ítem por ítem salió sin asiento de costo: vuelve a la bodega sin restar uno', async () => {
      const { txMock, stockLevelManager, announced, reverse } = build();
      txMock.inventory_transactions.findMany.mockResolvedValue([
        { ...sold[0], notes: 'Entrega de item de orden' },
      ]);
      await reverse();
      expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
      expect(announced()).toEqual([]);
    });

    it('doble clic: el segundo no repone ni contabiliza otra vez', async () => {
      const { txMock, stockLevelManager, announced, reverse } = build();
      txMock.order_items.findFirst.mockResolvedValue({ cancelled_at: new Date() });
      await reverse();
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(announced()).toEqual([]);
    });
  });

  describe('QUI-1277 — adiciones de una línea de mostrador', () => {
    // Línea de mostrador cuyas adiciones ya salieron con la venta: es la
    // única que la reversa devuelve al inventario con sus adiciones.
    const withAddon = (item: Record<string, unknown> = {}) => {
      const ctx = buildService({
        item: deliveredItem({
          fulfillment_destination: 'stock',
          addons_consumed_at: new Date('2026-09-10T11:00:00.000Z'),
          ...item,
        }),
      });
      ctx.txMock.order_items.findFirst.mockResolvedValue({
        id: ITEM_ID, product_id: 11, product_variant_id: null, quantity: 2,
        order_item_options: [
          {
            option_id: 5, option_name: 'Salsa', scope: 'per_unit', component_type: 'ingredient',
            component_product_id: 500, component_variant_id: null, quantity: 3, uom: null,
          },
        ],
      });
      return ctx;
    };
    const moves = (stock: { updateStock: jest.Mock }) =>
      stock.updateStock.mock.calls.map(([m]) => [m.product_id, m.quantity_change]);

    it('vuelven al inventario con el producto', async () => {
      const { service, stockLevelManager } = withAddon();
      await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'devolución', 'restock');
      expect(moves(stockLevelManager)).toEqual([[11, 2], [500, 6]]);
    });

    it('como merma no vuelve nada', async () => {
      const { service, stockLevelManager } = withAddon();
      await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'se dañó', 'waste');
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    });

    it('si las adiciones aún no se descontaron, solo vuelve el producto', async () => {
      const { service, stockLevelManager } = withAddon({ addons_consumed_at: null });
      await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'devolución', 'restock');
      expect(moves(stockLevelManager)).toEqual([[11, 2]]);
    });

    it('una línea de cocina (KDS) no devuelve adiciones por esta vía', async () => {
      const { service, stockLevelManager } = withAddon({ fulfillment_destination: 'kds' });
      await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'devolución', 'restock');
      expect(moves(stockLevelManager)).toEqual([[11, 2]]);
    });
  });

  it('entrega no comprometida libera reserva sin inventar stock', async () => {
    const { service, stockLevelManager, txMock } = buildService({
      item: deliveredItem({ inventory_committed: false, stock_units_consumed: 3 }),
    });

    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'sin stock físico', 'restock');

    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(stockLevelManager.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', ORDER_ID, 11, undefined, 3, 'cancelled', txMock,
    );
  });

  it('restock comprometido devuelve stock_units_consumed y no la cantidad lógica', async () => {
    const { service, stockLevelManager } = buildService({
      item: deliveredItem({ inventory_committed: true, stock_units_consumed: 6 }),
    });

    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'devolución', 'restock');

    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ quantity_change: 6 }),
      expect.anything(),
    );
    expect(stockLevelManager.releaseReservationQuantity).not.toHaveBeenCalled();
  });

  it('waste: NO toca stock, deja merma auditada', async () => {
    const { service, txMock, stockLevelManager, auditService } = buildService(
      {},
    );

    await service.cancelDeliveredOrderItem(
      ORDER_ID,
      ITEM_ID,
      'se cayó el plato al llevarlo',
      'waste',
    );

    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(
      stockLevelManager.getDefaultLocationForProduct,
    ).not.toHaveBeenCalled();
    expect(txMock.order_items.update).toHaveBeenCalledWith({
      where: { id: ITEM_ID },
      data: expect.objectContaining({ cancellation_type: 'after_fire_waste' }),
    });
    expect(auditService.logCustom).toHaveBeenCalledTimes(1);
    expect(auditService.logCustom.mock.calls[0][3]).toEqual(
      expect.objectContaining({ destination: 'waste' }),
    );
  });

  it('422 si el motivo tiene menos de 3 caracteres (sin mutación)', async () => {
    const { service, prismaMock, stockLevelManager, auditService } =
      buildService({});

    await expect(
      service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'x', 'restock'),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(auditService.logCustom).not.toHaveBeenCalled();
  });

  it('422 si el destino no es restock|waste (sin mutación)', async () => {
    const { service, prismaMock, stockLevelManager, auditService } =
      buildService({});

    await expect(
      service.cancelDeliveredOrderItem(
        ORDER_ID,
        ITEM_ID,
        'motivo válido pero destino no',
        'invalid' as any,
      ),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(auditService.logCustom).not.toHaveBeenCalled();
  });

  it('409 si el ítem no está entregado (sin mutación)', async () => {
    const { service, prismaMock, stockLevelManager, auditService } =
      buildService({ item: deliveredItem({ delivered_at: null }) });

    await expect(
      service.cancelDeliveredOrderItem(
        ORDER_ID,
        ITEM_ID,
        'no hay entrega que reversar',
        'waste',
      ),
    ).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ITEM_NOT_REMOVABLE',
    });

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(auditService.logCustom).not.toHaveBeenCalled();
  });

  it('404 si el ítem no pertenece a la orden', async () => {
    const { service, prismaMock } = buildService({ item: null });

    await expect(
      service.cancelDeliveredOrderItem(ORDER_ID, 999999, 'motivo válido', 'waste'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('idempotencia: ítem ya cancelado devuelve la vista sin reescribir ni auditar', async () => {
    const { service, prismaMock, stockLevelManager, auditService } =
      buildService({
        item: deliveredItem({
          cancelled_at: new Date('2026-09-01T12:00:00.000Z'),
        }),
      });

    const result = await service.cancelDeliveredOrderItem(
      ORDER_ID,
      ITEM_ID,
      'segundo intento',
      'restock',
    );

    expect((result as any).id).toBe(ORDER_ID);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(auditService.logCustom).not.toHaveBeenCalled();
  });
});

describe('D.2 — cancelación de una línea prepared ya consumida', () => {
  const orderId = 5017;
  const itemId = 901;
  const leaves = [
    { id: 31, product_id: 701, product_variant_id: null, quantity_change: -2, unit_cost: 7, total_cost: 14 },
    { id: 32, product_id: 702, product_variant_id: 91, quantity_change: -3, unit_cost: 5, total_cost: 15 },
    { id: 33, product_id: 703, product_variant_id: null, quantity_change: -1, unit_cost: null, total_cost: null },
  ];
  const harness = (delivered: boolean, destination: 'restock' | 'waste', options: {
    accountingFailure?: boolean;
    accountingDisabled?: boolean;
    alreadyCancelledInTx?: boolean;
    zeroCost?: boolean;
    paid?: boolean;
    missingOrganization?: boolean;
    unfired?: boolean;
  } = {}) => {
    const item = {
      id: itemId, product_id: 333, product_variant_id: null,
      product_name: 'Plato', quantity: 1, cancelled_at: null,
      delivered_at: delivered ? new Date() : null,
      inventory_consumed_at_fire: !options.unfired,
      products: { product_type: 'prepared' },
      kitchen_ticket_items: [],
    };
    const tx: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: orderId, state: 'created' }]),
      // Sincronía cancelado orden↔cocina: sin fila KDS viva por defecto.
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orders: { findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }), update: jest.fn() },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: options.alreadyCancelledInTx ? new Date() : null }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ total_price: 10000, order_item_taxes: [{ tax_amount: 1900 }] }]),
      },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue(
        options.unfired ? [] : options.zeroCost
          ? leaves.map((leaf) => ({ ...leaf, unit_cost: null, total_cost: null })) : leaves,
      ) },
      inventory_cost_layers: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      audit_logs: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 99 }) },
    };
    const prisma: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: { findFirst: jest.fn().mockResolvedValue(item) },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const stock = {
      getDefaultLocationForProduct: jest.fn()
        .mockImplementation(async (productId: number, variantId?: number) => {
          if (destination === 'waste') throw new Error('No default location');
          return productId === 702 && variantId === 91 ? 82 : 81;
        }),
      updateStock: jest.fn().mockResolvedValue({}),
    };
    const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const accounting = {
      onPreparedDishDisposition: jest.fn().mockImplementation(async () => {
        if (options.accountingFailure) throw new Error('Ledger unavailable');
        if (options.accountingDisabled) return null;
        return { id: 991 };
      }),
    };
    const audit = { logCustom: jest.fn().mockResolvedValue(undefined) };
    const service = new OrderFlowService(
      prisma, events as any, {} as any, {} as any, {} as any,
      stock as any, {} as any, {} as any, audit as any,
      { cancelTicketItemInTx: jest.fn(), emitTicketCancelledEvent: jest.fn() } as any,
      undefined, undefined, undefined, accounting as any,
    );
    jest.spyOn(service, 'getOrder').mockResolvedValue({
      id: orderId, store_id: 4,
      stores: { organization_id: options.missingOrganization ? null : 2 },
      state: 'created', payments: options.paid ? [{ state: 'succeeded' }] : [],
      shipping_cost: 500, tip_amount: 100, discount_amount: 50,
    } as any);
    const cancel = () => delivered
      ? service.cancelDeliveredOrderItem(orderId, itemId, 'motivo válido', destination)
      : service.cancelOrderItem(orderId, itemId, 'motivo válido',
          destination === 'restock' ? 'after_fire_reused' : 'after_fire_waste');
    return { cancel, tx, stock, events, audit, accounting, item, service };
  };

  it.each([false, true])('reuse delivered=%s devuelve SOLO hojas reales y excluye el plato del total', async (delivered) => {
    const { cancel, tx, stock, events, accounting } = harness(delivered, 'restock');
    await cancel();
    expect(tx.inventory_transactions.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { order_item_id: itemId, quantity_change: { lt: 0 } },
    }));
    expect(stock.updateStock).toHaveBeenCalledTimes(3);
    // QUI-1419: lo que salió con costo repone su capa y su promedio en `updateStock`; lo que
    // salió sin costo guardado deja una capa a $0 (costo desconocido).
    expect(stock.updateStock.mock.calls.map(([p]) => [p.product_id, p.movement_unit_cost, p.restores_cost]))
      .toEqual([[701, 7, true], [702, 5, true], [703, undefined, undefined]]);
    expect(tx.inventory_cost_layers.create).toHaveBeenCalledTimes(1);
    expect(tx.inventory_cost_layers.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      organization_id: 2, product_id: 703, product_variant_id: null,
      location_id: 81, quantity_remaining: 1, unit_cost: new Prisma.Decimal(0),
    }) });
    expect(stock.updateStock.mock.calls.map(([p]) => [p.product_id, p.variant_id, p.location_id, p.quantity_change]))
      .toEqual([[701, undefined, 81, 2], [702, 91, 82, 3], [703, undefined, 81, 1]]);
    expect(stock.updateStock.mock.calls.every(([p]) =>
      p.movement_type === 'return' && p.order_item_id === undefined && p.product_id !== 333)).toBe(true);
    expect(events.emit).not.toHaveBeenCalledWith('order_item.prepared_waste', expect.anything());
    expect(accounting.onPreparedDishDisposition).toHaveBeenCalledWith(expect.objectContaining({
      organization_id: 2, disposition: 'reuse', total_cost: 29,
    }));
    expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ subtotal_amount: new Prisma.Decimal(10000), grand_total: new Prisma.Decimal(12450) }),
    }));
    expect(tx.audit_logs.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      metadata: expect.objectContaining({ destination: 'reuse', leaves: expect.arrayContaining([
        expect.objectContaining({ product_id: 702, product_variant_id: 91, quantity: 3 }),
      ]) }),
    }) });
  });

  it.each([false, true])('waste delivered=%s reclasifica costo sin segundo descuento', async (delivered) => {
    const { cancel, tx, stock, events, accounting } = harness(delivered, 'waste');
    await cancel();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(tx.inventory_cost_layers.create).not.toHaveBeenCalled();
    expect(stock.getDefaultLocationForProduct).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalledWith('order_item.prepared_waste', expect.anything());
    expect(accounting.onPreparedDishDisposition).toHaveBeenCalledWith(expect.objectContaining({
      order_item_id: itemId, organization_id: 2, disposition: 'waste', total_cost: 29,
    }));
    expect(tx.audit_logs.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      metadata: expect.objectContaining({ destination: 'waste', leaves: expect.arrayContaining([
        expect.objectContaining({ product_id: 703, unknown_cost: true }),
      ]) }),
    }) });
    expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ grand_total: new Prisma.Decimal(12450) }),
    }));
  });

  it('fallo contable activo deja la cancelación y auditoría persistidas para reparación', async () => {
    const { cancel, tx } = harness(true, 'waste', { accountingFailure: true });
    await expect(cancel()).resolves.toMatchObject({ id: orderId });
    expect(tx.order_items.update).toHaveBeenCalledTimes(1);
    expect(tx.orders.update).toHaveBeenCalledTimes(1);
    expect(tx.audit_logs.create).toHaveBeenCalledTimes(1);
  });

  it.each(['restock', 'waste'] as const)('contabilidad inactiva no bloquea %s', async (destination) => {
    const { cancel, tx, accounting, stock } = harness(true, destination, { accountingDisabled: true });
    await expect(cancel()).resolves.toMatchObject({ id: orderId });
    expect(tx.order_items.update).toHaveBeenCalledTimes(1);
    expect(tx.audit_logs.create).toHaveBeenCalledTimes(1);
    expect(accounting.onPreparedDishDisposition).toHaveBeenCalledTimes(1);
    expect(stock.updateStock).toHaveBeenCalledTimes(destination === 'restock' ? 3 : 0);
  });

  it('relectura bajo lock hace replay idempotente antes de stock o asiento', async () => {
    const { cancel, tx, stock, accounting } = harness(true, 'restock', { alreadyCancelledInTx: true });
    await cancel();
    expect(tx.inventory_transactions.findMany).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(tx.inventory_cost_layers.create).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
    expect(tx.order_items.update).not.toHaveBeenCalled();
  });

  it('costo cero no postea asiento pero la auditoría conserva las hojas desconocidas', async () => {
    const { cancel, tx, stock, accounting } = harness(true, 'waste', { zeroCost: true });
    await cancel();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      metadata: expect.objectContaining({ consumed_cost: 0, leaves: expect.arrayContaining([
        expect.objectContaining({ product_id: 701, unknown_cost: true }),
      ]) }),
    }) });
  });

  it('orden cobrada rechaza antes de inventario, asiento y auditoría', async () => {
    const { cancel, tx, stock, accounting } = harness(true, 'waste', { paid: true });
    await expect(cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    expect(tx.inventory_transactions.findMany).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
  });

  it('no acepta org=0 sintético aunque el contexto tenga actor', async () => {
    const { cancel, tx, accounting } = harness(true, 'waste', { missingOrganization: true });
    await expect(cancel()).rejects.toThrow('organización de la orden');
    expect(tx.inventory_transactions.findMany).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
  });

  it('prepared entregado sin consumo histórico nunca inventa stock del plato vendido', async () => {
    const { cancel, tx, stock, accounting } = harness(true, 'restock', { unfired: true });
    await cancel();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      metadata: expect.objectContaining({ leaves: [], consumed_cost: 0 }),
    }) });
  });

  it('D.2 item 6: una línea avanzada sin decisión explícita se rechaza antes de mutar', async () => {
    const { tx, stock, accounting, service } = harness(false, 'waste');
    await expect(service.cancelOrderItem(orderId, itemId, 'motivo válido')).rejects.toMatchObject({
      errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
    });
    expect(tx.order_items.update).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(accounting.onPreparedDishDisposition).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
  });
});

/**
 * 1060 paso 3 — si el finish falla tras el claim, `payOrder` restaura el
 * estado previo al claim (el pago compensado con motivo se conserva).
 */
describe('D.4 — recálculo de propina al cancelar (F-001)', () => {
  const ORDER_ID = 5017;
  const ITEM_ID = 901;

  const buildService = (orderTip: Record<string, unknown>) => {
    const txMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      // Sincronía cancelado orden↔cocina: sin fila KDS viva por defecto.
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        // Se vuelve a leer con la orden bloqueada (QUI-1440).
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null, quantity: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([
          { total_price: 20000, order_item_taxes: [{ tax_amount: 3800 }] },
        ]),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: ITEM_ID,
          product_id: 11,
          product_variant_id: null,
          quantity: 1,
          delivered_at: new Date('2026-09-10T12:00:00.000Z'),
          cancelled_at: null,
          // H2/H4 — `cancelDeliveredOrderItem` selects this to resolve the
          // ticket the item was fired under; empty ⇒ no ticket resolvable.
          kitchen_ticket_items: [],
        }),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { updateStock: jest.fn(), releaseReservationQuantity: jest.fn().mockResolvedValue(0) } as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'created',
      store_id: 4,
      payments: [],
      shipping_cost: 0,
      discount_amount: 0,
      ...orderTip,
    });
    return { service, txMock };
  };

  it('porcentual: se re-deriva sobre la base viva y persiste tip_amount', async () => {
    const { service, txMock } = buildService({
      tip_type: 'percentage',
      tip_value: 10,
      tip_amount: 3000,
    });
    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'motivo válido', 'waste');
    const data = txMock.orders.update.mock.calls[0][0].data;
    // Base viva 20000+3800 al 10% = 2380 (no los 3000 viejos).
    expect(Number(data.tip_amount)).toBe(2380);
    expect(Number(data.grand_total)).toBe(20000 + 3800 + 2380);
    expect(Number(data.subtotal_amount)).toBe(20000);
  });

  it('fija: conserva su monto exacto y no re-persiste tip_amount', async () => {
    const { service, txMock } = buildService({
      tip_type: 'fixed',
      tip_value: 2000,
      tip_amount: 2000,
    });
    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'motivo válido', 'waste');
    const data = txMock.orders.update.mock.calls[0][0].data;
    expect('tip_amount' in data).toBe(false);
    expect(Number(data.grand_total)).toBe(20000 + 3800 + 2000);
  });

  it('rederivePercentageTip: null para fija, sin tipo o porcentaje no positivo', async () => {
    const { service } = buildService({});
    const rederive = (service as any).rederivePercentageTip.bind(service);
    expect(rederive({ tip_type: 'fixed', tip_value: 2000 }, 20000, 3800)).toBeNull();
    expect(rederive({ tip_type: null, tip_value: null }, 20000, 3800)).toBeNull();
    expect(rederive({ tip_type: 'percentage', tip_value: 0 }, 20000, 3800)).toBeNull();
    expect(rederive({ tip_type: 'percentage', tip_value: 10 }, 20000, 3800)).toBe(2380);
  });
});

describe('OrderFlowService.payOrder — finish-falla restaura estado (1060 paso 3)', () => {
  const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };

  const CREATED_PAYMENT = {
    id: 999,
    gateway_response: { payment_type: 'direct' },
  };

  const buildService = () => {
    const prismaMock: any = {
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_payment_methods: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 1, system_payment_method: { type: 'card' } }),
      },
      payments: {
        create: jest.fn().mockResolvedValue(CREATED_PAYMENT),
        update: jest.fn().mockResolvedValue({}),
      },
      // Pre-claim (paso 3), shipping-gate y cupón comparten este mock: sin
      // `coupon_id` el cupón no hace nada; sin `delivery_type`/`shipping`
      // el gate no aplica; `state` alimenta la restauración.
      orders: {
        findFirst: jest.fn().mockResolvedValue({ state: 'created' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { pos: { allow_anonymous_sales: true } },
        }),
      },
      coupon_uses: { findFirst: jest.fn().mockResolvedValue(null) },
      coupons: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    // `createLegPayments`/`cancelLegPayments` corren dentro de
    // `this.prisma.$transaction(async (tx) => …)`; el mock resuelve el
    // callback contra el mismo `prismaMock` para que `tx.payments` sea el
    // mock que estos tests ya assertan sobre `prismaMock.payments`.
    prismaMock.$transaction = jest.fn(async (callback: any) => callback(prismaMock));
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      { assertSessionForSales: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 1,
      state: 'created',
      delivery_type: 'direct_delivery',
      grand_total: 4000,
      currency: 'COP',
      store_id: 4,
    });
    jest
      .spyOn(service as any, 'generateTransactionId')
      .mockResolvedValue('TXN-1');
    jest
      .spyOn(service as any, 'hasPendingKitchenItems')
      .mockResolvedValue(false);
    jest.spyOn(service as any, 'validateTransition').mockReturnValue(undefined);
    jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'computeAndPersistEta')
      .mockResolvedValue(undefined);
    return { service, prismaMock, emitter };
  };

  it('finish → INV_STOCK_002: anula el pago Y restaura created', async () => {
    const { service, prismaMock, emitter } = buildService();
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockRejectedValue(new VendixHttpException(ErrorCodes.INV_STOCK_002));

    await expect(service.payOrder(1, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_FLOW_PAYMENT_FAILED_001',
    });

    // Pago compensado con motivo (regla existente, intacta).
    expect(prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 999 },
      data: expect.objectContaining({
        state: 'cancelled',
        gateway_response: expect.objectContaining({
          cancellation_reason: 'finish_blocked_insufficient_stock',
        }),
      }),
    });
    // Estado restaurado al previo al claim (no varado en `processing`).
    const restoreCalls = prismaMock.orders.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.state === 'created',
    );
    expect(restoreCalls.length).toBeGreaterThanOrEqual(1);
    expect(restoreCalls[0][0]).toEqual({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'created' }),
    });
    // PLAN-pago-multimetodo-pendientes paso 2 — una carga compensada NUNCA
    // emite `payment.received`: `emitLegPaymentReceivedEvents` sólo se llama
    // desde el camino de éxito de cada rama, nunca desde `cancelLegPayments`.
    expect(
      emitter.emitAsync.mock.calls.filter((c: any[]) => c[0] === 'payment.received'),
    ).toHaveLength(0);
  });

  it('B07: error de infraestructura al finalizar → pago firme, marcador finish_pending_after_payment y sin fallo que invite a re-cobrar', async () => {
    const { service, prismaMock } = buildService();
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockRejectedValue(new Error('deadlock detected'));
    const marker = jest
      .spyOn(service as any, 'appendFlowMetadata')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'emitLegPaymentReceivedEvents')
      .mockResolvedValue(undefined);

    const result: any = await service.payOrder(1, DTO);

    expect(result.finish_pending).toBe(true);
    expect(result.payment.transaction_id).toBe('TXN-1');
    expect(marker).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        finish_pending_after_payment: expect.objectContaining({ payment_ids: [999] }),
      }),
    );
    // El pago NO se anula y la orden NO se restaura: el único updateMany es el claim.
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).toHaveBeenCalledTimes(1);
    // Ningún segundo pago.
    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
  });

  it('B07: el reintento inmediato cierra la venta → respuesta sin finish_pending y el marcador lleva lo necesario para repetir el cierre', async () => {
    const { service } = buildService();
    const marker = jest
      .spyOn(service as any, 'appendFlowMetadata')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'emitLegPaymentReceivedEvents')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockRejectedValue(new Error('deadlock detected'));
    const resume = jest
      .spyOn(service, 'resumeFinishPendingAfterPayment')
      .mockResolvedValue('resolved');

    const result: any = await service.payOrder(1, DTO);

    expect(resume).toHaveBeenCalledWith(1);
    expect(result.finish_pending).toBeUndefined();
    expect(result.payment.transaction_id).toBe('TXN-1');
    expect(marker).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        finish_pending_after_payment: expect.objectContaining({
          kind: 'pay_finish',
          payment_ids: [999],
          settled_balance: { total_paid: 4000, remaining_balance: 0 },
          from_state: 'created',
        }),
      }),
    );
  });

  it('R3 #3: si falla escribir el marcador, el reintento inmediato usa el marcador en memoria', async () => {
    const { service } = buildService();
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockRejectedValue(new Error('deadlock detected'));
    jest
      .spyOn(service as any, 'appendFlowMetadata')
      .mockRejectedValueOnce(new Error('connection lost'));
    jest
      .spyOn(service as any, 'emitLegPaymentReceivedEvents')
      .mockResolvedValue(undefined);
    const resume = jest
      .spyOn(service, 'resumeFinishPendingAfterPayment')
      .mockResolvedValue('resolved');
    const schedule = jest.spyOn(service as any, 'scheduleFinishPendingMarkerRetry');

    const result: any = await service.payOrder(1, DTO);

    expect(resume).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ kind: 'pay_finish', payment_ids: [999] }),
    );
    expect(result.finish_pending).toBeUndefined();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('R3 #3: marcador sin escribir y cierre sin resolver → reintento diferido de la escritura (la orden no queda huérfana)', async () => {
    jest.useFakeTimers();
    try {
      const { service } = buildService();
      jest
        .spyOn(service as any, 'updateOrderState')
        .mockRejectedValue(new Error('deadlock detected'));
      const append = jest
        .spyOn(service as any, 'appendFlowMetadata')
        .mockRejectedValueOnce(new Error('connection lost'))
        .mockResolvedValue(undefined);
      jest
        .spyOn(service as any, 'emitLegPaymentReceivedEvents')
        .mockResolvedValue(undefined);
      jest
        .spyOn(service, 'resumeFinishPendingAfterPayment')
        .mockRejectedValue(new Error('still down'));

      const result: any = await service.payOrder(1, DTO);

      expect(result.finish_pending).toBe(true);
      expect(append).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(append).toHaveBeenCalledTimes(2);
      expect(append).toHaveBeenLastCalledWith(1, {
        finish_pending_after_payment: expect.objectContaining({
          kind: 'pay_finish',
          payment_ids: [999],
        }),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('B23: clave ya usada con pago succeeded → devuelve el estado actual y no crea otro pago', async () => {
    const { service, prismaMock } = buildService();
    prismaMock.payments.findFirst = jest.fn().mockResolvedValue({
      id: 999,
      transaction_id: 'TXN-1',
      gateway_response: { change: 500 },
    });
    const update = jest.spyOn(service as any, 'updateOrderState');

    const result: any = await service.payOrder(1, { ...DTO, idempotency_key: 'abc' });

    expect(prismaMock.payments.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          financial_idempotency_key: 'flow_pay:1:abc',
          order_id: 1,
          state: 'succeeded',
        }),
      }),
    );
    expect(result.idempotent_replay).toBe(true);
    expect(result.payment).toEqual({ transaction_id: 'TXN-1', change: 500 });
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('B23: clave nueva → el primer tramo guarda financial_idempotency_key', async () => {
    const { service, prismaMock } = buildService();
    prismaMock.payments.findFirst = jest.fn().mockResolvedValue(null);
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });

    await service.payOrder(1, { ...DTO, idempotency_key: ' k1 ' });

    expect(prismaMock.payments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ financial_idempotency_key: 'flow_pay:1:k1' }),
    });
  });

  it.each(['created', 'shipped'])(
    'cupón agotado al cobrar en %s: rechaza, anula el pago y la orden vuelve a su estado',
    async (from) => {
      const { service, prismaMock, emitter } = buildService();
      prismaMock.orders.findFirst.mockResolvedValue({
        state: from,
        coupon_id: 5,
        store_id: 4,
      });
      prismaMock.coupons.findFirst.mockResolvedValue({
        id: 5,
        is_active: true,
        current_uses: 1,
        max_uses: 1,
      });
      prismaMock.order_events = { findMany: jest.fn().mockResolvedValue([]) };
      jest.spyOn(service as any, 'getOrder').mockResolvedValue({
        id: 1,
        state: from,
        delivery_type: 'direct_delivery',
        grand_total: 4000,
        currency: 'COP',
        store_id: 4,
        payments: [],
        remaining_balance: 4000,
      });
      const update = jest.spyOn(service as any, 'updateOrderState');

      await expect(service.payOrder(1, DTO)).rejects.toMatchObject({
        errorCode: 'ORD_EDIT_COUPON_COMMIT_001',
      });

      expect(prismaMock.payments.update).toHaveBeenCalledWith({
        where: { id: 999 },
        data: expect.objectContaining({
          state: 'cancelled',
          gateway_response: expect.objectContaining({
            cancellation_reason: 'coupon_commit_blocked',
          }),
        }),
      });
      expect(prismaMock.orders.updateMany).toHaveBeenCalledWith({
        where: { id: 1, state: 'processing' },
        data: expect.objectContaining({ state: from }),
      });
      // Una sola vez: la segunda se la quitaría a otra caja que ya la tomó.
      expect(
        prismaMock.orders.updateMany.mock.calls.filter(([call]: any) => call.data.state === from),
      ).toHaveLength(1);
      expect(update).not.toHaveBeenCalled();
      expect(
        emitter.emitAsync.mock.calls.filter((c: any[]) => c[0] === 'payment.received'),
      ).toHaveLength(0);
    },
  );

  it('cupón agotado con propina y otra transferencia en espera: el total vuelve antes de reabrir la orden', async () => {
    const { service, prismaMock } = buildService();
    prismaMock.orders.findFirst.mockResolvedValue({ state: 'pending_payment', coupon_id: 5, store_id: 4 });
    prismaMock.orders.update = jest.fn().mockResolvedValue({});
    (service as any).settingsService = {
      getSettings: jest.fn().mockResolvedValue({ pos: { tips: { enabled: true } } }),
    };
    // El cobro confirma en su sitio la transferencia que esperaba.
    prismaMock.payments.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prismaMock.payments.findFirst = jest.fn().mockResolvedValue({ ...CREATED_PAYMENT, id: 7 });
    prismaMock.coupons.findFirst.mockResolvedValue({ id: 5, is_active: true, current_uses: 1, max_uses: 1 });
    prismaMock.order_events = { findMany: jest.fn().mockResolvedValue([]) };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 1,
      state: 'processing',
      delivery_type: 'direct_delivery',
      grand_total: 4000,
      tip_amount: 0,
      currency: 'COP',
      store_id: 4,
      payments: [{ id: 7, state: 'pending', amount: 4000, gateway_response: { metadata: { awaiting_bank: true } } }],
      remaining_balance: 4000,
    });

    await expect(
      service.payOrder(1, { ...DTO, tip_amount: 500, tip_type: 'fixed', tip_value: 500 }),
    ).rejects.toMatchObject({ errorCode: 'ORD_EDIT_COUPON_COMMIT_001' });

    const writes = prismaMock.orders.updateMany.mock.calls.map(([call]: any) => call.data);
    const totals = writes.findIndex((data: any) => data.grand_total === 4000 && data.tip_amount === 0);
    const reopened = writes.findIndex((data: any) => data.state === 'pending_payment');
    expect(totals).toBeGreaterThanOrEqual(0);
    expect(reopened).toBeGreaterThan(totals);
  });

  it('finish OK: NO restaura (el claim es el único updateMany)', async () => {
    const { service, prismaMock } = buildService();
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });

    await service.payOrder(1, DTO);

    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('OrderFlowService.resumeFinishPendingAfterPayment — R3 #1 saldo vivo', () => {
  const MARKER = {
    kind: 'pay_finish',
    at: '2026-10-31T12:00:00.000Z',
    payment_ids: [999],
    user_id: null,
    settled_balance: { total_paid: 4000, remaining_balance: 0 },
    void_marker_ids: [],
    deferred_cash_signal_id: null,
    from_state: 'created',
    error: 'deadlock detected',
  };

  const buildService = (
    order: { grand_total: number; payments: Array<{ state: string; amount: number }> },
    refunds: Array<{ amount: number }> = [],
  ) => {
    const prismaMock: any = {
      refunds: { findMany: jest.fn().mockResolvedValue(refunds) },
      orders: { update: jest.fn().mockResolvedValue({}) },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 1,
      state: 'processing',
      store_id: 4,
      grand_total: order.grand_total,
      payments: order.payments,
      internal_notes: JSON.stringify({
        _flow_metadata: { finish_pending_after_payment: MARKER },
        notes: '',
      }),
    });
    const update = jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });
    const metadata = jest
      .spyOn(service as any, 'appendFlowMetadata')
      .mockResolvedValue(undefined);
    for (const name of [
      'voidSettlementPendingMarkers',
      'computeAndPersistEta',
      'emitPosSaleCompletedIfFullyPaid',
      'projectPaidOrderToTable',
    ]) {
      jest.spyOn(service as any, name).mockResolvedValue(undefined);
    }
    return { service, prismaMock, update, metadata };
  };

  it('el total subió en la ventana (B22): NO finaliza con el saldo congelado; deja processing con el saldo real', async () => {
    const { service, prismaMock, update, metadata } = buildService({
      grand_total: 5000,
      payments: [{ state: 'succeeded', amount: 4000 }],
    });

    await expect(service.resumeFinishPendingAfterPayment(1)).resolves.toBe('resolved');

    expect(update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 4000, remaining_balance: 1000 }),
    });
    expect(metadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        finish_pending_after_payment: null,
        finish_pending_resolved: expect.objectContaining({
          outcome: 'balance_due',
          remaining_balance: 1000,
        }),
      }),
    );
  });

  it('reembolso completado en la ventana: el neto (pagos − reembolsos) deja saldo y la orden no se finaliza', async () => {
    const { service, prismaMock, update } = buildService(
      { grand_total: 4000, payments: [{ state: 'partially_refunded', amount: 4000 }] },
      [{ amount: 500 }],
    );

    await service.resumeFinishPendingAfterPayment(1);

    expect(prismaMock.refunds.findMany).toHaveBeenCalledWith({
      where: { order_id: 1, state: 'completed' },
      select: { amount: true },
    });
    expect(update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 3500, remaining_balance: 500 }),
    });
  });

  it('sin cambios en la ventana: finaliza con el saldo recalculado de los pagos vivos', async () => {
    const { service, prismaMock, update } = buildService({
      grand_total: 4000,
      payments: [
        { state: 'succeeded', amount: 4000 },
        { state: 'cancelled', amount: 4000 },
      ],
    });

    await service.resumeFinishPendingAfterPayment(1);

    expect(prismaMock.orders.update).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      1,
      'finished',
      expect.objectContaining({ total_paid: 4000, remaining_balance: 0 }),
      { historyFromState: 'created' },
    );
  });
});

describe('OrderFlowService.recordFinishPendingFailure — R3 #2 tope de reintentos', () => {
  const build = (attempts?: number) => {
    const audit = { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn() };
    const service = new OrderFlowService(
      {} as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      audit as any,
    );
    jest.spyOn(service, 'getOrder').mockResolvedValue({
      id: 7,
      internal_notes: JSON.stringify({
        _flow_metadata: {
          finish_pending_after_payment: {
            kind: 'pay_finish', at: 'x', payment_ids: [55], user_id: 3, error: 'e',
            ...(attempts != null ? { attempts } : {}),
          },
        },
        notes: '',
      }),
    } as any);
    const append = jest.spyOn(service as any, 'appendFlowMetadata').mockResolvedValue(undefined);
    return { service, audit, append };
  };

  it('por debajo del tope: suma el intento en el marcador y sigue en el barrido', async () => {
    const { service, audit, append } = build(3);

    await expect(service.recordFinishPendingFailure(7, new Error('still down'))).resolves.toBe('retry');

    expect(append).toHaveBeenCalledWith(7, {
      finish_pending_after_payment: expect.objectContaining({ attempts: 4, last_error: 'still down' }),
    });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('al llegar al tope: cierra el marcador, deja finish_pending_review y lo audita', async () => {
    const { service, audit, append } = build(FINISH_PENDING_MAX_ATTEMPTS - 1);

    await expect(service.recordFinishPendingFailure(7, new Error('still down'))).resolves.toBe('escalated');

    expect(append).toHaveBeenCalledWith(7, {
      finish_pending_after_payment: null,
      finish_pending_review: expect.objectContaining({
        attempts: FINISH_PENDING_MAX_ATTEMPTS,
        last_error: 'still down',
        payment_ids: [55],
      }),
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'order.finish_pending.escalated', resourceId: 7, userId: 3 }),
    );
  });
});

describe('OrderFlowService.appendFlowMetadata — R3 #6 finish_pending_at indexable', () => {
  const build = () => {
    const prismaMock: any = {
      orders: {
        findUnique: jest.fn().mockResolvedValue({ internal_notes: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn() } as any,
    );
    return { service, prismaMock };
  };

  it('abrir el marcador sella finish_pending_at; resolverlo (null) lo limpia; otro metadato no lo toca', async () => {
    const { service, prismaMock } = build();

    await (service as any).appendFlowMetadata(7, {
      finish_pending_after_payment: { kind: 'pay_finish', payment_ids: [1] },
    });
    await (service as any).appendFlowMetadata(7, { finish_pending_after_payment: null });
    await (service as any).appendFlowMetadata(7, { other: true });

    const data = prismaMock.orders.update.mock.calls.map((c: any[]) => c[0].data);
    expect(data[0].finish_pending_at).toBeInstanceOf(Date);
    expect(data[1].finish_pending_at).toBeNull();
    expect(data[2]).not.toHaveProperty('finish_pending_at');
  });
});

/**
 * 1060 paso 2 (RBAC) — el endpoint de reversa exige el permiso propio
 * `store:orders:order_flow:cancel_delivered` (no hereda `order_flow:create`
 * del mesero). El seed lo asigna a cashier/admin/owner y NUNCA a
 * waiter/employee; el guard niega (403) a quien no lo porta.
 */
describe('OrderFlowController.cancelDeliveredOrderItem — permiso propio (1060 paso 2)', () => {
  it(`declara @Permissions('store:orders:order_flow:cancel_delivered')`, () => {
    const perms = Reflect.getMetadata(
      PERMISSIONS_KEY,
      (OrderFlowController.prototype as any).cancelDeliveredOrderItem,
    );
    expect(perms).toContain('store:orders:order_flow:cancel_delivered');
  });
});

/**
 * Cancelar una venta YA COBRADA EN EFECTIVO tiene que mover la caja.
 *
 * El dinero salió del cajón cuando el cliente pagó y vuelve a salir cuando se
 * le devuelve al cancelar: si nadie registra ese egreso, el arqueo del cierre
 * reporta un faltante sin causa. `createRefund` NO es reutilizable para
 * taparlo — `CANCELABLE_STATES` (`created`/`pending_payment`/`processing`) y
 * `REFUNDABLE_STATES` (`delivered`/`finished`) son conjuntos DISJUNTOS, así
 * que la llamada moriría en 400 antes de tocar caja.
 *
 * Lo que estos casos fijan:
 *  - el egreso se escribe contra la sesión de caja abierta, por el monto
 *    exacto de los pagos `succeeded` en efectivo (no de la orden: un cobro
 *    parcial o mixto devuelve sólo lo que entró en billetes);
 *  - un pago `pending` no movió dinero y NO genera egreso;
 *  - una venta con tarjeta cancela igual y no toca la caja;
 *  - cuando el egreso NO se puede registrar, la falla queda AUDITADA. El
 *    anti-ejemplo vivo es `recordRefundCashRegisterMovement`
 *    (refund-flow.service.ts:842): `catch {}` adentro y `.catch(() => {})`
 *    afuera — dos mordazas en serie que hacen indistinguible el egreso
 *    escrito del egreso perdido.
 */
describe('OrderFlowService.cancelOrder — egreso de caja de la venta cobrada en efectivo', () => {
  const ORDER_ID = 9001;
  const SESSION_ID = 77;
  const CASH_METHOD_ID = 11;
  const CARD_METHOD_ID = 22;
  const CASH_PAYMENT_ID = 5001;
  const CARD_PAYMENT_ID = 5002;

  const DTO: any = { reason: 'El cliente desistió de la compra' };

  let service: OrderFlowService;
  let prismaMock: PrismaMock;
  let settings: { getSettings: jest.Mock };
  let sessions: { getActiveSession: jest.Mock; assertSessionForSales: jest.Mock };
  let movements: { recordCompensationCashMovementDurable: jest.Mock; resolveSaleActor: jest.Mock };
  let audit: { log: jest.Mock; logCustom: jest.Mock };
  let stock: { releaseReservationsByReference: jest.Mock };
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };
  let refundFlow: { recordCancellationPendingRefunds: jest.Mock; recordCancellationCashRefund: jest.Mock; completeCancellationCashRefund: jest.Mock; emitCancellationCashRefund: jest.Mock; completeCancellationNonCashRefunds: jest.Mock };

  /** Orden cancelable (estado `processing`) con los pagos que se le pasen. */
  const cancelableOrder = (payments: any[]) =>
    buildOrder({
      id: ORDER_ID,
      state: 'processing',
      order_number: 'POS-1',
      internal_notes: null,
      payments: payments.map((p) => ({
        ...p,
        store_payment_method: p.store_payment_method ?? { system_payment_method: {
          type: p.store_payment_method_id === CARD_METHOD_ID ? 'card' : 'cash', processing_mode: 'DIRECT',
        } },
      })),
    });

  beforeEach(() => {
    jest.clearAllMocks();
    // `getContext` es estático: el spy se re-aplica por test (ver prisma-mock).
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });

    prismaMock = createPrismaMock({
      orders: ['updateMany', 'update'],
      order_items: ['findMany'],
      payments: ['findMany', 'update'],
      table_sessions: ['findFirst'],
      kitchen_ticket_items: ['findMany'],
      invoices: ['findMany', 'findFirst'],
      accounts_receivable: ['findMany', 'update'],
      ar_payments: ['findMany'],
      order_installments: ['updateMany'],
      cash_register_movements: ['findFirst', 'findMany'],
      refunds: ['findFirst'],
    });
    // QUI-893 r2: por defecto cada pago en efectivo dejó su `sale` en caja.
    prismaMock.cash_register_movements.findMany.mockImplementation(
      async ({ where }: any) =>
        (where?.OR?.[0]?.payment_id?.in ?? []).map((id: number) => ({
          payment_id: id,
          notes: null,
        })),
    );
    prismaMock.invoices.findMany.mockResolvedValue([]);
    prismaMock.accounts_receivable.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([]);
    // Sin ítems de cocina: la rama KDS de `cancelOrder` no participa aquí.
    prismaMock.order_items.findMany.mockResolvedValue([]);
    // El claim atómico gana (count=1) → corre la cadena de efectos.
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({
      id: ORDER_ID,
      store_id: 100,
      state: 'cancelled',
    });
    prismaMock.payments.update.mockResolvedValue({});
    // Por defecto: ningún pago del lote es en efectivo. Cada test que necesita
    // efectivo lo declara explícitamente.
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.table_sessions.findFirst.mockResolvedValue(null);

    settings = {
      getSettings: jest
        .fn()
        .mockResolvedValue({ pos: { cash_register: { enabled: true } } }),
    };
    sessions = {
      getActiveSession: jest.fn().mockResolvedValue({ id: SESSION_ID }),
      // QUI-893 — el gate pasa: estos casos cubren lo que ocurre después.
      assertSessionForSales: jest.fn().mockResolvedValue(undefined),
    };
    movements = {
      recordCompensationCashMovementDurable: jest
        .fn()
        .mockResolvedValue({ status: 'recorded', movement_id: 31 }),
      resolveSaleActor: jest.fn().mockResolvedValue(null),
    };
    audit = {
      log: jest.fn().mockResolvedValue(undefined),
      logCustom: jest.fn().mockResolvedValue(undefined),
    };
    stock = {
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
    };
    emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    refundFlow = {
      recordCancellationPendingRefunds: jest.fn().mockResolvedValue([]),
      completeCancellationNonCashRefunds: jest.fn().mockResolvedValue(undefined),
      recordCancellationCashRefund: jest.fn().mockResolvedValue({
        refund: { id: 81, state: 'processing', amount: new Prisma.Decimal('59.50') },
        breakdown: { amount: new Prisma.Decimal('59.50') },
      }),
      completeCancellationCashRefund: jest.fn().mockResolvedValue({ id: 81, state: 'completed' }),
      emitCancellationCashRefund: jest.fn().mockResolvedValue(undefined),
    };

    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      settings as any,
      sessions as any,
      movements as any,
      stock as any,
      {} as any,
      {} as any,
      audit as any,
      undefined,
      undefined,
      undefined,
      refundFlow as any,
    );
  });

  it('cancela un draft sin mesa mediante el claim condicional', async () => {
    const draft = { ...cancelableOrder([]), state: 'draft', order_items: [] };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(draft);

    await expect(service.cancelOrder(ORDER_ID, DTO)).resolves.toMatchObject({ state: 'cancelled' });
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: ORDER_ID, state: { in: expect.arrayContaining(['draft']) },
      }),
    }));
    expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledWith({
      where: { order_id: ORDER_ID, store_id: 100, closed_at: null },
      select: { id: true },
    });
  });

  it('QUI-1287: cancelar conserva los datos con que se sigue vigilando el pago en línea de un abono', async () => {
    const online = {
      id: 901, state: 'pending', amount: 30000, transaction_id: 'w-1',
      gateway_response: { credit_payment_leg: true, credit_installment_id: 12 },
    };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...cancelableOrder([]), payments: [online],
    });

    await service.cancelOrder(ORDER_ID, DTO);

    expect(prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 901 }, data: { state: 'cancelled', updated_at: expect.any(Date) },
    });
  });

  it.each(['finished', 'refunded', 'cancelled'] as const)(
    'rechaza cancelación de %s con código y estado, sin claim',
    async (state) => {
      jest.spyOn(service as any, 'getOrder').mockResolvedValue({
        ...cancelableOrder([]), state,
      });

      await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
        errorCode: 'ORD_STATUS_001',
        response: expect.objectContaining({ details: { state } }),
      });
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    },
  );

  it('rechaza draft con mesa abierta antes de escribir, con código y sesión', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...cancelableOrder([]), state: 'draft', order_items: [],
    });
    prismaMock.table_sessions.findFirst.mockResolvedValue({ id: 55 });

    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_CANCEL_OPEN_TABLE_001',
      response: expect.objectContaining({ details: { table_session_id: 55 } }),
    });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
  });

  it('rechaza cancelar el draft de un folio hotelero abierto, sin escribir', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...cancelableOrder([]), state: 'draft', order_items: [], lodging_folio: { id: 40 },
    });

    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_STATUS_001',
    });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
  });

  it('pago succeeded en efectivo: registra el egreso por el monto exacto', async () => {
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(
        cancelableOrder([
          buildPayment({
            id: CASH_PAYMENT_ID,
            state: 'succeeded',
            store_payment_method_id: CASH_METHOD_ID,
            amount: new Prisma.Decimal('59.50'),
          }),
        ]),
      );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);

    await service.cancelOrder(ORDER_ID, DTO);

    // Un movimiento refund/order_cancelled por pago en efectivo, con su payment_id.
    expect(movements.recordCompensationCashMovementDurable).toHaveBeenCalledTimes(1);
    const [payload] = movements.recordCompensationCashMovementDurable.mock.calls[0];
    expect(payload).toMatchObject({
      store_id: 100,
      user_id: 7,
      order_id: ORDER_ID,
      payment_id: CASH_PAYMENT_ID,
      reference: 'order_cancelled',
      dedupe_key: `order_cancelled:${ORDER_ID}:${CASH_PAYMENT_ID}`,
    });
    // Comparación en Decimal: `59.5 === 59.50` como float esconde justo el
    // error de escala que este caso persigue.
    expect(
      new Prisma.Decimal(payload.amount).equals(new Prisma.Decimal('59.50')),
    ).toBe(true);
    expect(refundFlow.recordCancellationCashRefund).toHaveBeenCalledTimes(1);
    expect(refundFlow.recordCancellationCashRefund).toHaveBeenCalledWith(
      prismaMock, expect.objectContaining({ id: ORDER_ID }),
      [CASH_PAYMENT_ID], new Prisma.Decimal('59.50'), DTO.reason,
      // QUI-576 — sin retención sufrida el reembolso documental es el mismo.
      new Prisma.Decimal(0),
    );
    expect(refundFlow.completeCancellationCashRefund).toHaveBeenCalledWith(81);
    expect(refundFlow.emitCancellationCashRefund).toHaveBeenCalledTimes(1);
    // UN solo asiento de la salida de efectivo: `refund.completed` (vía
    // emitCancellationCashRefund). El movimiento no emite `cash_register.movement`
    // (antes el cash_out lo emitía y el efectivo se acreditaba dos veces).
    expect(
      emitter.emit.mock.calls.filter(([name]: [string]) => name === 'cash_register.movement'),
    ).toHaveLength(0);
  });

  it('QUI-893 r2: pago en efectivo sin sale en caja (caja apagada al cobrar): no registra egreso, el reembolso contable sigue', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({ id: CASH_PAYMENT_ID, state: 'succeeded', store_payment_method_id: CASH_METHOD_ID, amount: new Prisma.Decimal('59.50') }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);
    prismaMock.cash_register_movements.findMany.mockResolvedValue([]);

    await service.cancelOrder(ORDER_ID, DTO);

    expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
    expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    expect(refundFlow.completeCancellationCashRefund).toHaveBeenCalledWith(81);
    expect(audit.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'order.cancel.cash_out_unrecorded' }),
    );
  });

  it('QUI-893 r2: dos pagos en efectivo y solo uno con sale: egreso solo por ese pago', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({ id: CASH_PAYMENT_ID, state: 'succeeded', store_payment_method_id: CASH_METHOD_ID, amount: new Prisma.Decimal('40.00') }),
        buildPayment({ id: CASH_PAYMENT_ID + 1, state: 'succeeded', store_payment_method_id: CASH_METHOD_ID, amount: new Prisma.Decimal('19.50') }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('40.00') },
      { id: CASH_PAYMENT_ID + 1, amount: new Prisma.Decimal('19.50') },
    ]);
    prismaMock.cash_register_movements.findMany.mockResolvedValue([
      { payment_id: CASH_PAYMENT_ID + 1, notes: null },
    ]);

    await service.cancelOrder(ORDER_ID, DTO);

    const calls = movements.recordCompensationCashMovementDurable.mock.calls.map(([p]: [any]) => [p.payment_id, p.amount]);
    expect(calls).toEqual([[CASH_PAYMENT_ID + 1, 19.5]]);
  });

  it('dos pagos en efectivo: un movimiento por pago, cada uno con su payment_id', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({ id: CASH_PAYMENT_ID, state: 'succeeded', store_payment_method_id: CASH_METHOD_ID, amount: new Prisma.Decimal('40.00') }),
        buildPayment({ id: CASH_PAYMENT_ID + 1, state: 'succeeded', store_payment_method_id: CASH_METHOD_ID, amount: new Prisma.Decimal('19.50') }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('40.00') },
      { id: CASH_PAYMENT_ID + 1, amount: new Prisma.Decimal('19.50') },
    ]);

    await service.cancelOrder(ORDER_ID, DTO);

    const calls = movements.recordCompensationCashMovementDurable.mock.calls.map(([p]: [any]) => [p.payment_id, p.amount]);
    expect(calls).toEqual([[CASH_PAYMENT_ID, 40], [CASH_PAYMENT_ID + 1, 19.5]]);
  });

  it('rechaza cobro mixto liquidado sin reversa de tarjeta; no sale efectivo', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('40.00'),
        }),
        buildPayment({
          id: CARD_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CARD_METHOD_ID,
          amount: new Prisma.Decimal('19.50'),
        }),
      ]),
    );
    // El filtro por canal vive en SQL: sólo vuelve el pago en efectivo.
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('40.00') },
    ]);

    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
    });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('venta con tarjeta liquidada: 409 tipado sin cancelar pago ni orden', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CARD_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CARD_METHOD_ID,
        }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([]);

    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
      errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
    });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('pago en efectivo `pending`: nunca entró al cajón, no hay egreso', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'pending',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('59.50'),
        }),
      ]),
    );
    // Trampa deliberada: si el código mandara los pagos `pending` a la
    // clasificación por canal, esta fila lo delataría con un egreso fantasma.
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);

    await service.cancelOrder(ORDER_ID, DTO);

    expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('el egreso que falla deja constancia auditable (no es un catch mudo)', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('59.50'),
        }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);
    movements.recordCompensationCashMovementDurable.mockRejectedValue(
      new Error('caja no disponible'),
    );

    // La cancelación ya hizo commit: relanzar aquí le diría al operador que
    // falló lo que sí ocurrió, y su reintento chocaría contra el 400 de
    // `CANCELABLE_STATES`. La falla se ESCALA, no se propaga.
    await expect(service.cancelOrder(ORDER_ID, DTO)).resolves.toMatchObject({
      state: 'cancelled',
    });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'order.cancel.cash_out_unrecorded',
        resourceId: ORDER_ID,
        metadata: expect.objectContaining({ cause: 'movement_write_failed' }),
      }),
    );
    expect(refundFlow.completeCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('sin sesión de caja: el movimiento queda encolado (durable) y el refund se completa', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('59.50'),
        }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);
    movements.recordCompensationCashMovementDurable.mockResolvedValue({
      status: 'pending', failure_id: 9, reason: 'no_open_cash_session',
    });

    await service.cancelOrder(ORDER_ID, DTO);

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'order.cancel.cash_out_queued',
        resourceId: ORDER_ID,
      }),
    );
    expect(audit.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'order.cancel.cash_out_unrecorded' }),
    );
    expect(refundFlow.completeCancellationCashRefund).toHaveBeenCalledWith(81);
    expect(refundFlow.emitCancellationCashRefund).toHaveBeenCalledTimes(1);
  });

  describe('B17 — cancelación sin usuario (webhook/job)', () => {
    const cashOrder = () =>
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('59.50'),
        }),
      ]);

    it('sin usuario: el egreso va a nombre del actor del sale y el refund se completa (no queda processing)', async () => {
      mockRequestContext({ store_id: 100, organization_id: 1, user_id: undefined as any });
      movements.resolveSaleActor.mockResolvedValue({ user_id: 42, source: 'sale' });
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(cashOrder());
      prismaMock.payments.findMany.mockResolvedValue([
        { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
      ]);

      await service.cancelOrder(ORDER_ID, DTO);

      // Store-filtered lookup: a webhook carries no store context to scope by.
      expect(movements.resolveSaleActor).toHaveBeenCalledWith({
        store_id: cashOrder().store_id,
        order_id: ORDER_ID,
        payment_ids: [CASH_PAYMENT_ID],
      });
      expect(movements.recordCompensationCashMovementDurable).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: 42, payment_id: CASH_PAYMENT_ID }),
      );
      expect(audit.log).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'order.cancel.cash_out_unrecorded' }),
      );
      expect(refundFlow.completeCancellationCashRefund).toHaveBeenCalledWith(81);
    });

    it('R3 #5: sin sale, el egreso va al creador de la orden con constancia ACTOR_FALLBACK', async () => {
      mockRequestContext({ store_id: 100, organization_id: 1, user_id: undefined as any });
      movements.resolveSaleActor.mockResolvedValue({ user_id: 13, source: 'order_creator' });
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(cashOrder());
      prismaMock.payments.findMany.mockResolvedValue([
        { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
      ]);

      await service.cancelOrder(ORDER_ID, DTO);

      expect(movements.recordCompensationCashMovementDurable).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 13,
          actor_note: 'ACTOR_FALLBACK: no sale movement found, attributed to the order creator (user #13)',
        }),
      );
    });

    it('sin usuario y sin sale del pago: se escala, nunca se omite en silencio', async () => {
      mockRequestContext({ store_id: 100, organization_id: 1, user_id: undefined as any });
      movements.resolveSaleActor.mockResolvedValue(null);
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(cashOrder());
      prismaMock.payments.findMany.mockResolvedValue([
        { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
      ]);

      await service.cancelOrder(ORDER_ID, DTO);

      expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'order.cancel.cash_out_unrecorded',
          metadata: expect.objectContaining({ cause: 'no_user_context' }),
        }),
      );
    });
  });

  it('módulo de caja apagado: ni movimiento ni escalamiento', async () => {
    settings.getSettings.mockResolvedValue({
      pos: { cash_register: { enabled: false } },
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('59.50'),
        }),
      ]),
    );
    prismaMock.payments.findMany.mockResolvedValue([
      { id: CASH_PAYMENT_ID, amount: new Prisma.Decimal('59.50') },
    ]);

    await service.cancelOrder(ORDER_ID, DTO);

    // La cancelación sí corrió (el mock no está muerto)...
    expect(prismaMock.orders.updateMany).toHaveBeenCalled();
    // ...pero sin cajón que cuadrar no hay egreso que registrar NI falla que
    // escalar: la venta tampoco registró su `sale` al cobrar (mismo gate en
    // `recordPayOrderCashMovement`), así que escribir sólo el egreso
    // descuadraría una sesión que no existe.
    expect(movements.recordCompensationCashMovementDurable).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });
  it.each([false, true])('rechaza cancelar stock comprometido incluso force=%s', async (force) => {
    const order = cancelableOrder([buildPayment({ state: 'succeeded' })]);
    order.order_items = [{ ...order.order_items[0], inventory_committed: true,
      inventory_consumed_at_fire: false }] as any;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    await expect(service.cancelOrder(ORDER_ID, DTO, force)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'ORD_CANCEL_STOCK_COMMITTED_001' }),
    });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
  });

  it('no anula localmente un pago ONLINE confirmado sin devolución monetaria', async () => {
    const order = cancelableOrder([buildPayment({ state: 'succeeded',
      store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
    })]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' }),
    });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
  });

  describe('QUI-1359: devolución por la pasarela sin respuesta final', () => {
    // Pago en línea que, sin devolución abierta, sí deja cancelar la orden.
    const cancel = () => {
      const online = {
        ...buildPayment({ id: 7801, state: 'succeeded', amount: new Prisma.Decimal('70.00') }),
        gateway_response: { reconciliation_required: true, applied_amount: 20 },
        store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
      };
      jest.spyOn(service as any, 'getOrder').mockResolvedValue({
        ...cancelableOrder([online]), grand_total: new Prisma.Decimal('100.00'),
      });
      prismaMock.payments.findMany.mockImplementation(async ({ where }: any) => (where.OR ? [online] : []));
      prismaMock.ar_payments.findMany.mockResolvedValue([]);
      return {
        creditNotes: jest.spyOn(service as any, 'issueCancellationCreditNotes').mockResolvedValue(undefined),
        attempt: service.cancelOrder(ORDER_ID, { ...DTO, issueCreditNote: true } as any),
      };
    };

    it('en proceso: no cancela, no emite la nota crédito y dice por qué', async () => {
      prismaMock.refunds.findFirst.mockResolvedValue({ id: 900 });
      const { creditNotes, attempt } = cancel();

      await expect(attempt).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_GATEWAY_REFUND_001' });
      expect(prismaMock.refunds.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { payment_id: { in: [7801] }, state: { in: ['processing', 'pending_approval'] } },
      }));
      expect(creditNotes).not.toHaveBeenCalled();
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.payments.update).not.toHaveBeenCalled();
    });

    it('pedida justo mientras se cancela: la segunda revisión, ya con el bloqueo, la detiene', async () => {
      prismaMock.refunds.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 900 });

      await expect(cancel().attempt).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_GATEWAY_REFUND_001' });
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    });

    it('si Wompi la rechazó (ya no está abierta), la orden se cancela como siempre', async () => {
      prismaMock.refunds.findFirst.mockResolvedValue(null);

      await expect(cancel().attempt).resolves.toMatchObject({ state: 'cancelled' });
    });
  });

  it('cancelPayment tampoco puede anular un ONLINE succeeded', async () => {
    const order = cancelableOrder([buildPayment({ state: 'succeeded',
      store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
    })]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    await expect(service.cancelPayment(ORDER_ID, { reason: 'QA' }, 'admin')).rejects
      .toMatchObject({ errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('cancelPayment no anula un anticipo de reserva/atención ya reconocido (pagado con efectivo y método propio)', async () => {
    const order = cancelableOrder([buildPayment({ state: 'succeeded', transaction_id: 'SVC-12-ADVANCE-1',
      store_payment_method_id: 7,
      store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
    })]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    await expect(service.cancelPayment(ORDER_ID, { reason: 'QA' }, 'admin')).rejects
      .toMatchObject({ errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
  });

  it('cancelPayment de un anticipo muestra el mensaje específico (reserva/atención), no el genérico', async () => {
    const order = cancelableOrder([buildPayment({ state: 'succeeded', transaction_id: 'RSV-9-ADVANCE-1',
      store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
    })]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    await expect(service.cancelPayment(ORDER_ID, { reason: 'QA' }, 'admin')).rejects
      .toMatchObject({ response: expect.objectContaining({ message: expect.stringContaining('cancélala desde la reserva') }) });
  });

  it('cancelOrder con un anticipo reconocido pagado en efectivo se comporta como antes: pierna no efectivo, sin egreso de cajón', async () => {
    const ADV_ID = 7710;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(cancelableOrder([buildPayment({
      id: ADV_ID, state: 'succeeded', transaction_id: 'RSV-3-ADVANCE-1',
      store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
    })]));
    const advanceRow = {
      id: ADV_ID,
      amount: new Prisma.Decimal('50.00'),
      transaction_id: 'RSV-3-ADVANCE-1',
      store_payment_method: { system_payment_method: { type: 'cash' } },
    };
    // La consulta de efectivo y la de piernas no efectivo traen la fila (la BD la iguala a `cash`).
    prismaMock.payments.findMany
      .mockResolvedValueOnce([advanceRow])
      .mockResolvedValueOnce([advanceRow]);
    refundFlow.recordCancellationPendingRefunds.mockResolvedValue([
      { refund: { id: 11 }, breakdown: {}, leg: { payment_id: ADV_ID } },
    ]);
    await service.cancelOrder(ORDER_ID, DTO);
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationPendingRefunds).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ id: ORDER_ID }),
      [expect.objectContaining({ payment_id: ADV_ID, method_type: null })],
      DTO.reason,
      expect.anything(),
    );
  });

  it('relee líneas después de esperar el lock, no usa el snapshot cancelable anterior', async () => {
    const before = cancelableOrder([]);
    const after = { ...before, order_items: [{ inventory_committed: true }] };
    jest.spyOn(service as any, 'getOrder').mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    await expect(service.cancelOrder(ORDER_ID, DTO)).rejects
      .toMatchObject({ errorCode: 'ORD_CANCEL_STOCK_COMMITTED_001' });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('confirmPayment no resucita la orden si cancelación ganó el lock', async () => {
    const pending = { ...cancelableOrder([]), state: 'pending_payment' };
    jest.spyOn(service as any, 'getOrder').mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...pending, state: 'cancelled' });
    await expect(service.confirmPayment(ORDER_ID)).resolves.toMatchObject({
      state: 'cancelled', payment_confirmation_applied: false,
    });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('cancelación registra el estado fresco ganador, no la prelectura', async () => {
    const before = { ...cancelableOrder([]), state: 'pending_payment' };
    jest.spyOn(service as any, 'getOrder').mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...before, state: 'processing' });
    await service.cancelOrder(ORDER_ID, DTO);
    expect(emitter.emit).toHaveBeenCalledWith('order.status_changed', expect.objectContaining({ old_state: 'processing' }));
    const write = prismaMock.orders.update.mock.calls[0][0];
    expect(JSON.parse(write.data.internal_notes)._flow_metadata.previous_state).toBe('processing');
  });

  it('ADR-13: pago por transferencia pasa a cancelled y su reembolso se completa tras el commit', async () => {
    const TRANSFER_PAYMENT_ID = 7701;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: TRANSFER_PAYMENT_ID,
          state: 'succeeded',
          amount: new Prisma.Decimal('60.00'),
          store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' } },
        }),
      ]),
    );
    // 1ª consulta (efectivo): nada. 2ª (no efectivo): la transferencia.
    prismaMock.payments.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: TRANSFER_PAYMENT_ID,
          amount: new Prisma.Decimal('60.00'),
          store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
        },
      ]);
    const created = [{ refund: { id: 382 }, breakdown: {}, leg: { payment_id: TRANSFER_PAYMENT_ID } }];
    refundFlow.recordCancellationPendingRefunds.mockResolvedValue(created);

    await service.cancelOrder(ORDER_ID, DTO);

    expect(refundFlow.recordCancellationPendingRefunds).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ id: ORDER_ID }),
      [expect.objectContaining({ payment_id: TRANSFER_PAYMENT_ID, method_type: 'bank_transfer' })],
      DTO.reason,
      expect.anything(),
    );
    expect(prismaMock.payments.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TRANSFER_PAYMENT_ID },
        data: expect.objectContaining({ state: 'cancelled' }),
      }),
    );
    expect(refundFlow.completeCancellationNonCashRefunds).toHaveBeenCalledTimes(1);
    expect(refundFlow.completeCancellationNonCashRefunds).toHaveBeenCalledWith(
      expect.objectContaining({ id: ORDER_ID }),
      created,
      // Default cancel: gateway legs are reversed as always.
      { keepGatewayFunds: false },
    );
    // Sin salida de efectivo: la transferencia no toca el cajón.
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it.each([
    ['120.00', false],
    ['70.00', true],
  ])('QUI-1287: pago en línea de %s con sobrante por conciliar en una orden de 100 → cancela: %s', async (paid, cancels) => {
    const online = {
      ...buildPayment({ id: 7801, state: 'succeeded', amount: new Prisma.Decimal(paid) }),
      gateway_response: { reconciliation_required: true, applied_amount: 20 },
      store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
    };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...cancelableOrder([online]), grand_total: new Prisma.Decimal('100.00'),
    });
    const creditNotes = jest.spyOn(service as any, 'issueCancellationCreditNotes').mockResolvedValue(undefined);
    prismaMock.payments.findMany.mockImplementation(async ({ where }: any) => (where.OR ? [online] : []));
    prismaMock.ar_payments.findMany.mockResolvedValue([]);

    const attempt = service.cancelOrder(ORDER_ID, { ...DTO, issueCreditNote: true } as any);
    if (cancels) {
      await expect(attempt).resolves.toMatchObject({ state: 'cancelled' });
    } else {
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
      });
      expect(creditNotes).not.toHaveBeenCalled();
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['60.00', false],
    ['40.00', true],
  ])('QUI-1287: pago en línea de 60 con sobrante y abono de %s en Cuentas por cobrar → cancela: %s', async (abono, cancels) => {
    const online = {
      ...buildPayment({ id: 7801, state: 'succeeded', amount: new Prisma.Decimal('60.00') }),
      gateway_response: { reconciliation_required: true, applied_amount: 40 },
      store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
    };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...cancelableOrder([online]), grand_total: new Prisma.Decimal('100.00'),
    });
    const creditNotes = jest.spyOn(service as any, 'issueCancellationCreditNotes').mockResolvedValue(undefined);
    prismaMock.payments.findMany.mockImplementation(async ({ where }: any) => (where.OR ? [online] : []));
    prismaMock.ar_payments.findMany.mockResolvedValue([{ amount: new Prisma.Decimal(abono) }]);

    const attempt = service.cancelOrder(ORDER_ID, { ...DTO, issueCreditNote: true } as any);
    if (cancels) {
      await expect(attempt).resolves.toMatchObject({ state: 'cancelled' });
      expect(creditNotes).toHaveBeenCalledTimes(1);
    } else {
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
      });
      expect(creditNotes).not.toHaveBeenCalled();
    }
    // Los ya cubiertos por un pago de la orden no se suman dos veces.
    expect(prismaMock.ar_payments.findMany.mock.calls[0][0].where).toMatchObject({
      accounts_receivable: { source_id: ORDER_ID },
      OR: [{ payment_id: null }, { payment_id: { notIn: [7801] } }],
    });
  });

  it('ADR-13: un fallo en el cierre post-commit no rompe la anulación', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: 7702,
          state: 'succeeded',
          store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' } },
        }),
      ]),
    );
    prismaMock.payments.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 7702,
          amount: new Prisma.Decimal('10.00'),
          store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
        },
      ]);
    refundFlow.recordCancellationPendingRefunds.mockResolvedValue([
      { refund: { id: 9 }, breakdown: {}, leg: { payment_id: 7702 } },
    ]);
    refundFlow.completeCancellationNonCashRefunds.mockRejectedValue(new Error('boom'));

    await expect(service.cancelOrder(ORDER_ID, DTO)).resolves.toMatchObject({ state: 'cancelled' });
  });

  it('ADR-13: cash_on_delivery viaja por el carril de efectivo, no como pierna no efectivo', async () => {
    const COD_PAYMENT_ID = 7703;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: COD_PAYMENT_ID,
          state: 'succeeded',
          amount: new Prisma.Decimal('59.50'),
          store_payment_method: { system_payment_method: { type: 'cash_on_delivery', processing_mode: 'DIRECT' } },
        }),
      ]),
    );
    prismaMock.payments.findMany.mockImplementation(async (args: any) => {
      const typeFilter = args?.where?.store_payment_method?.system_payment_method?.type;
      // Solo la consulta de efectivo (`type: { in: [...] }` sin NOT) lo trae.
      return typeFilter?.in?.includes('cash_on_delivery') && !args.where.OR
        ? [{ id: COD_PAYMENT_ID, amount: new Prisma.Decimal('59.50') }]
        : [];
    });

    await service.cancelOrder(ORDER_ID, DTO);

    const cashQuery = prismaMock.payments.findMany.mock.calls[0][0];
    expect(cashQuery.where.store_payment_method.system_payment_method.type.in).toEqual(
      expect.arrayContaining(['cash', 'cash_on_delivery']),
    );
    const nonCashQuery = prismaMock.payments.findMany.mock.calls[1][0];
    expect(nonCashQuery.where.OR[0].NOT.store_payment_method.system_payment_method.type.in).toEqual(
      expect.arrayContaining(['cash', 'cash_on_delivery']),
    );
    expect(refundFlow.recordCancellationCashRefund).toHaveBeenCalledWith(
      prismaMock, expect.objectContaining({ id: ORDER_ID }),
      [COD_PAYMENT_ID], new Prisma.Decimal('59.50'), DTO.reason,
      // QUI-576 — sin retención sufrida el reembolso documental es el mismo.
      new Prisma.Decimal(0),
    );
    expect(refundFlow.recordCancellationPendingRefunds).not.toHaveBeenCalled();
    expect(refundFlow.completeCancellationNonCashRefunds).not.toHaveBeenCalled();
  });

  // QUI-576 (regla A, P3-1 r3) — venta de 100.000 a un cliente agente
  // retenedor pagada en dos tramos (efectivo 60.000 y tarjeta 40.000 de lo
  // saldado). Cada tramo trae su `withheld_amount`. La cadena siguiente
  // (cálculo → evento → asiento) la cubre `cancel-order-withholding.wiring.spec.ts`.
  it('QUI-576: cancelación con retención: caja saca el neto, cada pierna lleva su retención y lo planeado es lo saldado', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      cancelableOrder([
        buildPayment({
          id: CASH_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CASH_METHOD_ID,
          amount: new Prisma.Decimal('58386.55'),
          withheld_amount: new Prisma.Decimal('1613.45'),
        }),
        buildPayment({
          id: CARD_PAYMENT_ID,
          state: 'succeeded',
          store_payment_method_id: CARD_METHOD_ID,
          amount: new Prisma.Decimal('38924.36'),
          withheld_amount: new Prisma.Decimal('1075.64'),
        }),
      ]),
    );
    prismaMock.payments.findMany.mockImplementation(async (args: any) =>
      args?.where?.OR
        ? [
            {
              id: CARD_PAYMENT_ID,
              amount: new Prisma.Decimal('38924.36'),
              withheld_amount: new Prisma.Decimal('1075.64'),
              store_payment_method: { system_payment_method: { type: 'card' } },
            },
          ]
        : [
            {
              id: CASH_PAYMENT_ID,
              amount: new Prisma.Decimal('58386.55'),
              withheld_amount: new Prisma.Decimal('1613.45'),
            },
          ],
    );
    const created = [{ refund: { id: 383 }, breakdown: {}, leg: { payment_id: CARD_PAYMENT_ID } }];
    refundFlow.recordCancellationPendingRefunds.mockResolvedValue(created);

    await service.cancelOrder(ORDER_ID, DTO);

    // Los dos `select` traen la retención de cada pago.
    for (const [query] of prismaMock.payments.findMany.mock.calls) {
      expect(query.select).toEqual(expect.objectContaining({ withheld_amount: true }));
    }
    // Del cajón sale el NETO cobrado en efectivo, nunca lo saldado.
    expect(movements.recordCompensationCashMovementDurable).toHaveBeenCalledTimes(1);
    const [movement] = movements.recordCompensationCashMovementDurable.mock.calls[0];
    expect(new Prisma.Decimal(movement.amount).toFixed(2)).toBe('58386.55');
    // El documental de caja recibe el neto y la retención de ese pago.
    expect(refundFlow.recordCancellationCashRefund).toHaveBeenCalledWith(
      prismaMock, expect.objectContaining({ id: ORDER_ID }),
      [CASH_PAYMENT_ID], new Prisma.Decimal('58386.55'), DTO.reason,
      new Prisma.Decimal('1613.45'),
    );
    // La pierna de tarjeta lleva su retención y lo ya planeado es lo saldado
    // por el efectivo (neto + retención = 60.000).
    expect(refundFlow.recordCancellationPendingRefunds).toHaveBeenCalledTimes(1);
    const [, , legs, reason, alreadyPlanned] =
      refundFlow.recordCancellationPendingRefunds.mock.calls[0];
    expect(reason).toBe(DTO.reason);
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({ payment_id: CARD_PAYMENT_ID, method_type: 'card' });
    expect(new Prisma.Decimal(legs[0].amount).toFixed(2)).toBe('38924.36');
    expect(new Prisma.Decimal(legs[0].withheld_amount).toFixed(2)).toBe('1075.64');
    expect(new Prisma.Decimal(alreadyPlanned).toFixed(2)).toBe('60000.00');
    expect(refundFlow.emitCancellationCashRefund).toHaveBeenCalledTimes(1);
    expect(refundFlow.completeCancellationNonCashRefunds).toHaveBeenCalledWith(
      expect.objectContaining({ id: ORDER_ID }), created, { keepGatewayFunds: false },
    );
  });

});

/**
 * B4 (release-855) / B1b (order-truth-and-invoice-tz plan) — `shipped`/
 * `delivered` are money-only payment reversal states now (see
 * `FULFILLED_PAYMENT_CANCELABLE_STATES`): the goods already left, so
 * cancelling the payment does NOT touch stock and lands the order back on
 * the SAME state (never `created`) so `payOrder` can re-charge it. `finished`
 * is a hard reject (B1b): use a refund instead.
 */
describe('OrderFlowService.cancelPayment — B4 (release-855) delivered/finished branch', () => {
  const ORDER_ID = 9001;
  let service: OrderFlowService;
  let prismaMock: PrismaMock;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  const directCashPayment = (overrides: Record<string, unknown> = {}) =>
    buildPayment({
      id: 5001,
      state: 'succeeded',
      amount: new Prisma.Decimal('59.50'),
      store_payment_method: {
        system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
      },
      ...overrides,
    });

  const deliveredOrder = (payments: any[], overrides: Record<string, unknown> = {}) =>
    buildOrder({
      id: ORDER_ID,
      state: 'delivered',
      grand_total: new Prisma.Decimal('59.50'),
      payments,
      ...overrides,
    });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });

    prismaMock = createPrismaMock({
      orders: ['update', 'findFirst'],
      payments: ['update'],
      ar_payments: ['findMany'],
      invoices: ['findFirst'],
      cash_register_movements: ['findMany'],
    });
    // Lock: first $queryRaw call is the order row (must be non-empty or
    // `lockOrderLifecycle` throws NotFoundException); the second is the
    // payments-row lock, whose return value is unused here.
    prismaMock.$queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ id: ORDER_ID, state: 'delivered' }])
      .mockResolvedValue([]);
    prismaMock.invoices.findFirst.mockResolvedValue(null);
    prismaMock.ar_payments.findMany.mockResolvedValue([]);
    prismaMock.cash_register_movements.findMany.mockResolvedValue([]);
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, state: 'delivered' });
    prismaMock.order_events = { findMany: jest.fn().mockResolvedValue([]) } as any;
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, state: 'delivered', payments: [] });

    emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };

    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined,
    );
  });

  it('voids a settled DIRECT payment and returns the order to delivered, unpaid', async () => {
    const order = deliveredOrder([directCashPayment()]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(prismaMock.payments.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5001 },
        data: expect.objectContaining({ state: 'cancelled' }),
      }),
    );
    expect(prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({
        state: 'delivered',
        completed_at: null,
        total_paid: new Prisma.Decimal(0),
        remaining_balance: order.grand_total,
      }),
    });
  });

  it('lo que la ruta condonó por no entregado sigue sin deberse al anular el cobro', async () => {
    const order = deliveredOrder([directCashPayment()], {
      grand_total: new Prisma.Decimal(130), remaining_balance: new Prisma.Decimal(0),
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.order_events.findMany.mockResolvedValue([{ amount: new Prisma.Decimal(30) }]);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(Number(prismaMock.orders.update.mock.calls[0][0].data.remaining_balance)).toBe(100);
  });

  it('al anular el cobro con datáfono, lo no entregado se resta una sola vez', async () => {
    const paid = directCashPayment({
      gateway_response: { route_undelivered: [{ stop_id: 1, dispatch_note_id: 1, amount: 30 }] },
    });
    const order = deliveredOrder([paid], {
      grand_total: new Prisma.Decimal(130), remaining_balance: new Prisma.Decimal(0),
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.order_events.findMany.mockResolvedValue([{ amount: new Prisma.Decimal(30) }]);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(Number(prismaMock.orders.update.mock.calls[0][0].data.remaining_balance)).toBe(100);
  });

  it('B1b: rejects a finished order — use a refund instead, never re-lands on delivered', async () => {
    const order = deliveredOrder([directCashPayment()], { state: 'finished' });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).rejects.toMatchObject({ errorCode: 'ORD_PAYMENT_CANCEL_FINISHED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('B1b: voids a settled DIRECT payment on a shipped order and keeps it shipped, unpaid', async () => {
    const order = deliveredOrder([directCashPayment()], { state: 'shipped' });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.$queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ id: ORDER_ID, state: 'shipped' }])
      .mockResolvedValue([]);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({
        state: 'shipped',
        completed_at: null,
        total_paid: new Prisma.Decimal(0),
        remaining_balance: order.grand_total,
      }),
    });
  });

  it('voids every settled/pending leg of a multi-tender payment, not just the first', async () => {
    const order = deliveredOrder([
      directCashPayment({ id: 5001, amount: new Prisma.Decimal('30.00') }),
      directCashPayment({ id: 5002, state: 'pending', amount: new Prisma.Decimal('29.50') }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(prismaMock.payments.update).toHaveBeenCalledTimes(2);
    expect(prismaMock.payments.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5001 } }),
    );
    expect(prismaMock.payments.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5002 } }),
    );
  });

  it.each(['delivered', 'processing'])(
    'conserva el abono de Cuentas por Cobrar al anular el cobro (%s), y la edición sigue bloqueada',
    async (state) => {
      // Venta de 59,50 con 20 abonados en Cuentas por Cobrar y 10 en efectivo.
      const order = deliveredOrder(
        [directCashPayment({ amount: new Prisma.Decimal('10') })],
        {
          state,
          payment_form: '2',
          total_paid: new Prisma.Decimal('30'),
          remaining_balance: new Prisma.Decimal('29.5'),
        },
      );
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
      prismaMock.$queryRaw = jest
        .fn()
        .mockResolvedValueOnce([{ id: ORDER_ID, state }])
        .mockResolvedValue([]);
      prismaMock.ar_payments.findMany.mockResolvedValue([
        { amount: new Prisma.Decimal('15') },
        { amount: new Prisma.Decimal('5') },
      ]);
      prismaMock.order_installments = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.accounts_receivable = {
        ...prismaMock.accounts_receivable,
        findMany: jest.fn().mockResolvedValue([]),
      };

      await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

      const { data } = prismaMock.orders.update.mock.calls[0][0];
      expect(Number(data.total_paid)).toBe(20);
      expect(Number(data.remaining_balance)).toBe(39.5);
      expect(
        isCreditSaleWithAbono({
          ...order,
          ...data,
          payments: [directCashPayment({ state: 'cancelled' })],
        } as any),
      ).toBe(true);
      const { where } = prismaMock.ar_payments.findMany.mock.calls[0][0];
      expect(where).toMatchObject({
        accounts_receivable: { store_id: 100, source_id: ORDER_ID },
      });
    },
  );

  it('rejects when an issued sales invoice blocks the reversal', async () => {
    const order = deliveredOrder([directCashPayment()]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.invoices.findFirst.mockResolvedValue({ id: 777, status: 'accepted' });

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).rejects.toMatchObject({ errorCode: 'ORD_PAYMENT_CANCEL_INVOICED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('does not block on a DRAFT invoice — only an issued one counts', async () => {
    const order = deliveredOrder([directCashPayment()]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.invoices.findFirst.mockResolvedValue({ id: 777, status: 'draft' });

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).resolves.toBeDefined();
    expect(prismaMock.orders.update).toHaveBeenCalled();
  });

  it('rejects a non-direct settled payment (needs processor reversal, not a local cancel)', async () => {
    const order = deliveredOrder([
      directCashPayment({
        store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
      }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.invoices.findFirst).not.toHaveBeenCalled();
  });

  // Accounting reversal — `payment.voided`. `store_id`/`organization_id` come
  // from `order.stores` (the same shape `getOrder`'s real `include` produces),
  // so these tests attach it explicitly — `buildOrder`'s default fixture only
  // sets a flat `organization_id`, which this code path does NOT read.
  const storesOverride = { id: 100, name: 'Test Store', store_code: 'T1', organization_id: 1 };

  it('emits payment.voided once for a settled DIRECT payment, with the exact contract payload', async () => {
    const order = deliveredOrder(
      [directCashPayment({ id: 5001, amount: new Prisma.Decimal('59.50') })],
      { stores: storesOverride },
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    const voidCalls = emitter.emit.mock.calls.filter(([event]: any[]) => event === 'payment.voided');
    expect(voidCalls).toHaveLength(1);
    expect(voidCalls[0][1]).toEqual({
      store_id: 100,
      organization_id: 1,
      order_id: ORDER_ID,
      payment_id: 5001,
      amount: 59.5,
      payment_method: 'cash',
      user_id: 7,
      reason: 'payment_cancelled',
    });
  });

  it('does NOT emit payment.voided for a voided pending marker (it never posted an auto-entry)', async () => {
    const order = deliveredOrder(
      [directCashPayment({ id: 5001, state: 'pending' })],
      { stores: storesOverride },
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(
      emitter.emit.mock.calls.some(([event]: any[]) => event === 'payment.voided'),
    ).toBe(false);
  });

  it('emits payment.voided once per succeeded leg in a multi-tender cancel, never for the pending leg', async () => {
    const order = deliveredOrder(
      [
        directCashPayment({ id: 5001, amount: new Prisma.Decimal('30.00') }),
        directCashPayment({ id: 5002, state: 'pending', amount: new Prisma.Decimal('29.50') }),
      ],
      { stores: storesOverride },
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    const voidCalls = emitter.emit.mock.calls.filter(([event]: any[]) => event === 'payment.voided');
    expect(voidCalls).toHaveLength(1);
    expect(voidCalls[0][1]).toMatchObject({ payment_id: 5001, amount: 30 });
  });
});

/**
 * B16 — la reversa de caja de `cancelPayment` se escribe DENTRO de la tx que
 * anula (`recordPaymentCompensationInTx`): misma sesión del `sale` si sigue
 * abierta, outbox durable si no, actor = usuario del contexto o el del `sale`.
 */
describe('OrderFlowService.recordPaymentCompensationInTx — contramovimiento en la tx', () => {
  let service: OrderFlowService;
  let movementsService: { recordCompensationCashMovementDurable: jest.Mock };
  let audit: { log: jest.Mock };
  let tx: any;

  const REFS = {
    referenceFor: () => 'payment_cancelled',
    dedupeFor: (id: number) => `payment_cancelled:${id}`,
    notesFor: (id: number, oid: number) => `Anulación del pago #${id} de la orden #${oid}`,
  };

  const sale = (over: any = {}) => ({
    id: 11,
    store_id: 100,
    order_id: 9001,
    payment_id: 5001,
    amount: new Prisma.Decimal('59.50'),
    payment_method: 'cash',
    user_id: 3,
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
    movementsService = {
      recordCompensationCashMovementDurable: jest
        .fn()
        .mockResolvedValue({ status: 'recorded', movement_id: 999 }),
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    tx = { cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) } };
    service = new OrderFlowService(
      {} as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      {} as any,
      movementsService as any,
      {} as any, {} as any, {} as any,
      audit as any,
      undefined, undefined, undefined, undefined,
    );
  });

  it('escribe el contramovimiento con el MISMO tx, método y monto del sale', async () => {
    tx.cash_register_movements.findMany.mockResolvedValue([sale({ payment_method: 'card' })]);

    await (service as any).recordPaymentCompensationInTx(tx, [5001], REFS);

    expect(movementsService.recordCompensationCashMovementDurable).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: 100,
        user_id: 7,
        order_id: 9001,
        payment_id: 5001,
        amount: 59.5,
        payment_method: 'card',
        reference: 'payment_cancelled',
        dedupe_key: 'payment_cancelled:5001',
      }),
      tx,
    );
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('sin usuario en contexto usa el user_id del sale original como actor', async () => {
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: undefined as any });
    tx.cash_register_movements.findMany.mockResolvedValue([sale()]);

    await (service as any).recordPaymentCompensationInTx(tx, [5001], REFS);

    expect(movementsService.recordCompensationCashMovementDurable).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 3 }),
      tx,
    );
  });

  it('sesión cerrada: queda encolado, con warn y auditoría (nunca en silencio)', async () => {
    tx.cash_register_movements.findMany.mockResolvedValue([sale()]);
    movementsService.recordCompensationCashMovementDurable.mockResolvedValue({
      status: 'pending', failure_id: 12, reason: 'no_open_cash_session',
    });
    const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await (service as any).recordPaymentCompensationInTx(tx, [5001], REFS);

    expect(warnSpy.mock.calls[0][0]).toEqual(expect.stringContaining('5001'));
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'payment.cancel.cash_reversal_issue',
        metadata: expect.objectContaining({ cause: 'queued_no_open_cash_session', payment_ids: [5001] }),
      }),
    );
  });

  it('sale sin payment_id: avisa con warn y compensa por orden (no sale en silencio)', async () => {
    tx.cash_register_movements.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sale({ id: 21, payment_id: null })]);
    const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await (service as any).recordPaymentCompensationInTx(tx, [5001], {
      ...REFS,
      orphanScanOrderId: 9001,
    });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sale #21'));
    expect(movementsService.recordCompensationCashMovementDurable).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: 9001,
        payment_id: null,
        reference: 'payment_cancelled:sale:21',
      }),
      tx,
    );
  });

  it('un fallo de escritura se propaga para abortar la tx (pago anulado y sale vivo no pueden quedar)', async () => {
    tx.cash_register_movements.findMany.mockResolvedValue([sale()]);
    movementsService.recordCompensationCashMovementDurable.mockRejectedValue(new Error('db caída'));

    await expect(
      (service as any).recordPaymentCompensationInTx(tx, [5001], REFS),
    ).rejects.toThrow('db caída');
  });
});

/**
 * B4/B8 (release-855) — `getAvailableActions` on `delivered`/`finished`
 * surfaces `pay`/`cancel_payment` on their own merits (money and fulfillment
 * are independent axes there now), bypassing the generic
 * `getOrderCancellationPolicy` overwrite for these two states.
 */
describe('OrderFlowService.getAvailableActions — B4 (release-855) delivered/finished', () => {
  const ORDER_ID = 9001;
  let service: OrderFlowService;
  let prismaMock: PrismaMock;

  const deliveredOrder = (payments: any[], overrides: Record<string, unknown> = {}) =>
    buildOrder({ id: ORDER_ID, state: 'delivered', payments, ...overrides });

  beforeEach(() => {
    jest.clearAllMocks();
    // `roles: ['owner']` — B1b (order-truth-and-invoice-tz plan) wired
    // `getAvailableActions`'s `cancel_payment` through `canCancelPaymentAsRole`,
    // matching the `/cancel-payment` endpoint's `@Roles('owner','admin')`
    // guard. Without a privileged role here every `cancel_payment` assertion
    // below would see `FORBIDDEN` instead of the state/settlement reason
    // under test — see the dedicated role-gating test below for the
    // non-privileged case.
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7, roles: ['owner'] } as any);

    prismaMock = createPrismaMock({
      invoices: ['findFirst'],
      shipping_methods: ['findFirst'],
      refunds: ['findMany'],
      order_items: ['findMany'],
    });
    prismaMock.invoices.findFirst.mockResolvedValue(null);
    prismaMock.refunds.findMany.mockResolvedValue([]);
    prismaMock.order_items.findMany.mockResolvedValue([]);

    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn(), logCustom: jest.fn() } as any,
      undefined, undefined, undefined, undefined,
    );
  });

  it('surfaces `pay` enabled and no `cancel_payment` when nothing is settled yet', async () => {
    const order = deliveredOrder([]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'pay')).toMatchObject({ enabled: true });
    expect(actions.find((a) => a.code === 'cancel_payment')).toBeUndefined();
  });

  it('COD home delivery pending payment exposes one dispatch action, never pickup or a second disabled dispatch', async () => {
    const order = deliveredOrder([], {
      state: 'pending_payment', delivery_type: 'home_delivery', shipping_method_id: 4,
      payment_form: '1', order_items: [{ id: 1 }],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    const actions = await service.getAvailableActions(ORDER_ID);
    expect(actions.filter((action) => action.code === 'dispatch_order')).toHaveLength(1);
    expect(actions.some((action) => action.code === 'manual_ship' || action.code === 'ready_for_pickup')).toBe(false);
    // Fase 2 paso 6 — pending_payment con saldo (remaining 59.50) ya no
    // ofrece confirm_payment: el personal REGISTRA por `flow/pay`.
    expect(actions.find((action) => action.code === 'pay')).toMatchObject({ enabled: true });
    expect(actions.some((action) => action.code === 'confirm_payment')).toBe(false);
  });

  it('home delivery processing keeps only its dispatch action, not legacy pickup/shipping duplicates', async () => {
    const order = deliveredOrder([], {
      state: 'processing', delivery_type: 'home_delivery', shipping_method_id: 4,
      order_items: [{ id: 1 }],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    const actions = await service.getAvailableActions(ORDER_ID);
    expect(actions.filter((action) => action.code === 'dispatch_order')).toHaveLength(1);
    expect(actions.some((action) => ['manual_ship', 'ready_for_pickup', 'ship_with_tracking'].includes(action.code))).toBe(false);
  });

  it('surfaces `pay` disabled (already paid) and `cancel_payment` enabled for a settled direct payment', async () => {
    const order = deliveredOrder([
      buildPayment({
        state: 'succeeded',
        store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
      }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'pay')).toMatchObject({
      enabled: false, reason: 'ORD_PAY_ALREADY_PAID_001',
    });
    expect(actions.find((a) => a.code === 'cancel_payment')).toMatchObject({ enabled: true });
  });

  it('disables `cancel_payment` with the invoice code when a sales invoice is already issued', async () => {
    const order = deliveredOrder([
      buildPayment({
        state: 'succeeded',
        store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
      }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    prismaMock.invoices.findFirst.mockResolvedValue({ id: 777, status: 'accepted' });

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'cancel_payment')).toMatchObject({
      enabled: false, reason: 'ORD_PAYMENT_CANCEL_INVOICED_001',
    });
  });

  it('disables `cancel_payment` with the reversal code for a settled non-direct payment', async () => {
    const order = deliveredOrder([
      buildPayment({
        state: 'succeeded',
        store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
      }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'cancel_payment')).toMatchObject({
      enabled: false, reason: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
    });
  });

  it.each(['delivered', 'finished'] as const)(
    'does the same on %s (not just delivered)',
    async (state) => {
      const order = deliveredOrder([], { state });
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

      const actions = await service.getAvailableActions(ORDER_ID);

      expect(actions.find((a) => a.code === 'pay')).toMatchObject({ enabled: true });
    },
  );

  // QUI-1063 — una orden cancelada de una reserva de hotel anuncia
  // `reactivate` deshabilitado con su motivo (paridad con el 409 del
  // endpoint); una cancelada normal sigue reactivable.
  it('QUI-1063 — disables `reactivate` with ORD_RESERVATION_LOCKED_001 on a hotel-reservation order', async () => {
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(deliveredOrder([], { state: 'cancelled', lodging_folio: { id: 40 } }));

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'reactivate')).toEqual({
      code: 'reactivate',
      label_key: 'ORD_ACTION_REACTIVATE',
      enabled: false,
      reason: 'ORD_RESERVATION_LOCKED_001',
    });
  });

  it('QUI-1063 — keeps `reactivate` enabled on a cancelled order without folio', async () => {
    jest
      .spyOn(service as any, 'getOrder')
      .mockResolvedValue(deliveredOrder([], { state: 'cancelled', lodging_folio: null }));

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'reactivate')).toMatchObject({ enabled: true });
  });

  // B1b (order-truth-and-invoice-tz plan, STATE gap #2) — `cancel_payment`
  // must be role-gated the same way the `/cancel-payment` endpoint's
  // `RolesGuard` + `@Roles('owner','admin')` already are, regardless of
  // order state. A non-privileged role sees `FORBIDDEN`, never the
  // underlying settlement reason.
  it('disables `cancel_payment` with FORBIDDEN for a non-owner/admin role', async () => {
    mockRequestContext({
      store_id: 100, organization_id: 1, user_id: 7, roles: ['cashier'],
    } as any);
    const order = deliveredOrder([
      buildPayment({
        state: 'succeeded',
        store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
      }),
    ]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    const actions = await service.getAvailableActions(ORDER_ID);

    expect(actions.find((a) => a.code === 'cancel_payment')).toMatchObject({
      enabled: false, reason: 'FORBIDDEN',
    });
  });
});

/**
 * B8 (release-855) — checkout now persists `remaining_balance=grand_total`
 * at order creation (see `checkout.service.ts`) instead of relying on the
 * schema default of 0. `confirmPayment` (online/gateway confirmation path,
 * e.g. Wompi webhook) must settle that balance to 0 on success, or every
 * online-confirmed order would permanently read "still owes the full total".
 */
describe('OrderFlowService.confirmPayment — B8 (release-855) settles the balance', () => {
  const ORDER_ID = 9001;
  let service: OrderFlowService;
  let prismaMock: PrismaMock;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });

    prismaMock = createPrismaMock({
      orders: ['update', 'updateMany', 'findFirst', 'findUnique'],
      payments: ['update', 'updateMany', 'findMany'],
      store_payment_methods: ['findFirst'],
      // Paso 2 — `emitLegPaymentReceivedEvents` lee las líneas de la orden
      // para armar `sale_tax`/la retención antes de emitir. Vacío es válido:
      // degrada a los totales de la orden (mismo criterio que en el harness
      // de "Paso 3"). Sin este mock, `this.prisma.order_items` es
      // `undefined` y el `TypeError` lo traga el try/catch exterior,
      // dejando 0 emits en vez de 1.
      order_items: ['findMany'],
    });
    prismaMock.refunds = { findMany: jest.fn().mockResolvedValue([]) } as any;
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'pending_payment' }]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, state: 'processing' });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, state: 'processing', payments: [] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    // Paso 2 — `resolvePaymentReceivedSaleFields` (dentro de la emisión de
    // `payment.received` de `confirmPayment`) lee la orden y los pagos
    // previos vía `this.prisma`, no vía `tx`.
    prismaMock.orders.findUnique.mockResolvedValue({
      subtotal_amount: 50,
      discount_amount: 0,
      tax_amount: 9.5,
      shipping_cost: 0,
      shipping_tax_amount: 0,
      tip_amount: 0,
      grand_total: 59.5,
      shipping_tax_type: null,
      shipping_tax_rate: null,
      order_items: [],
    });
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      display_name: 'Efectivo',
      system_payment_method: { display_name: 'Efectivo' },
    });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.updateMany.mockResolvedValue({ count: 1 });

    emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };

    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined,
    );
    jest.spyOn(service as any, 'commitCouponUseForOrder').mockResolvedValue(undefined);
  });

  it('refuses manual confirmation of an unpaid reserved wallet or Wompi charge', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      payments: [{
        ...buildPayment({ id: 5004, state: 'pending', amount: grandTotal }),
        gateway_response: { payment_type: 'online', pos_reserved_payment: true },
        store_payment_method: { system_payment_method: { type: 'wallet' } },
      }],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await expect(service.confirmPayment(ORDER_ID)).rejects.toThrow(
      'pendiente de confirmación',
    );
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('QUI-1406: no confirma un pago que se le está pidiendo a Addi cancelar', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      payments: [{
        ...buildPayment({ id: 5006, state: 'succeeded', amount: grandTotal }),
        gateway_response: { late_return: { status: 'asking' } },
        store_payment_method: { system_payment_method: { type: 'addi' } },
      }],
    }));

    await expect(service.confirmPayment(ORDER_ID)).rejects.toMatchObject({ errorCode: 'PAY_ADDI_RETURNING_001' });
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('never marks the ON_DELIVERY promise succeeded without selecting the actual tender', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      payments: [{
        ...buildPayment({ id: 5005, state: 'pending', amount: grandTotal }),
        store_payment_method: { system_payment_method: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' } },
      }],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await expect(service.confirmPayment(ORDER_ID)).rejects.toThrow('método real');
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('settles total_paid/remaining_balance to grand_total/0 when the pending payment is confirmed', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      payments: [
        buildPayment({ id: 5001, state: 'pending', amount: grandTotal }),
      ],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.confirmPayment(ORDER_ID);

    const balanceWrite = prismaMock.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.remaining_balance !== undefined
        || call[0]?.data?.total_paid !== undefined,
    );
    expect(balanceWrite).toBeDefined();
    expect(Number(balanceWrite![0].data.remaining_balance)).toBe(0);
    expect(Number(balanceWrite![0].data.total_paid)).toBe(59.50);
  });

  it('QUI-1360: a crédito, confirmar un pago no pierde lo abonado en Cuentas por cobrar', async () => {
    const credit = {
      payment_form: '2', grand_total: new Prisma.Decimal(100), total_paid: new Prisma.Decimal(40),
      remaining_balance: new Prisma.Decimal(60),
    };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(buildOrder({
      id: ORDER_ID, state: 'pending_payment', ...credit,
      payments: [buildPayment({ id: 5001, state: 'pending', amount: new Prisma.Decimal(30) })],
    }));
    prismaMock.orders.findUnique = jest.fn().mockResolvedValue({ ...credit, store_id: 10 });
    prismaMock.orders.update = jest.fn();
    prismaMock.payments.findMany = jest.fn().mockResolvedValue([{ state: 'succeeded', amount: 30, withheld_amount: 0 }]);
    prismaMock.ar_payments = { findMany: jest.fn().mockResolvedValue([{ amount: 40 }]) };
    prismaMock.order_installments = { findMany: jest.fn().mockResolvedValue([]) };

    await service.confirmPayment(ORDER_ID);

    expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ total_paid: 70, remaining_balance: 30 }),
    }));
    expect(prismaMock.orders.updateMany.mock.calls.some(
      (call: any[]) => call[0]?.data?.remaining_balance !== undefined,
    )).toBe(false);
  });

  // El domicilio que la caja guarda sin cobrar y luego cobra con Wompi.
  it.each([
    ['caja pagada en línea', { channel: 'pos', delivery_type: 'home_delivery' }, 1],
    ['tienda en línea: la pide el aviso de estado', { channel: 'ecommerce' }, 0],
    ['una estación tiene su propio envío', { channel: 'pos', service_session_id: 4 }, 0],
  ])('QUI-1484: %s', async (_name, sale, times) => {
    const grandTotal = new Prisma.Decimal('59.50');
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(buildOrder({
      id: ORDER_ID, state: 'pending_payment', grand_total: grandTotal, ...sale,
      payments: [buildPayment({ id: 5001, state: 'pending', amount: grandTotal })],
    } as any));

    await service.confirmPayment(ORDER_ID, { source: 'webhook' });

    const sent = emitter.emit.mock.calls.filter(([event]) => event === 'kitchen.auto_fire_requested');
    expect(sent).toHaveLength(times);
    if (times) expect(sent[0][1]).toMatchObject({ order_id: ORDER_ID, source: 'counter' });
  });

  it('PLAN-pago-multimetodo-pendientes paso 2 — emite payment.received UNA vez para el pago confirmado', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      payments: [
        buildPayment({ id: 5001, state: 'pending', amount: grandTotal }),
      ],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.confirmPayment(ORDER_ID);

    const paymentReceivedCalls = emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(1);
    // `confirmPayment` toma `Number(confirmedPayment.amount)` (no el Decimal
    // crudo) al armar el leg — mismo criterio que `payOrder`'s `NormalizedLeg`.
    expect(paymentReceivedCalls[0][1]).toMatchObject({
      payment_id: 5001,
      amount: 59.5,
      payment_method: 'Efectivo',
    });
  });

  it('PLAN-pago-multimetodo-pendientes paso 2 — llamada del webhook (source: "webhook") NO emite payment.received (ya lo emitió emitPaymentReceivedAccounting)', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      payments: [
        buildPayment({ id: 5002, state: 'pending', amount: grandTotal }),
      ],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.confirmPayment(ORDER_ID, { source: 'webhook' });

    const paymentReceivedCalls = emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(0);
  });

  it('re-confirmación idempotente (applied=true, sin pago pending que confirmar) no emite payment.received', async () => {
    const grandTotal = new Prisma.Decimal('59.50');
    // `state: 'pending_payment'` mantiene la rama `applied` (no dispara el
    // early-return `applied:false`), pero SIN un pago `pending` que
    // confirmar — el mismo shape que ve una segunda llamada replay tras un
    // primer confirm exitoso.
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: grandTotal,
      remaining_balance: new Prisma.Decimal('0'),
      payments: [
        buildPayment({ id: 5003, state: 'succeeded', amount: grandTotal }),
      ],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.confirmPayment(ORDER_ID);

    const paymentReceivedCalls = emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(0);
  });
});

describe('OrderFlowService.registerCreditPayment — table projection (B.2/T5)', () => {
  const CREDIT_DTO: any = { store_payment_method_id: 5, amount: 60 };

  const harness = (remainingBalance = 60, totalPaid = 40) => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 42 });
    const orderRow: any = {
      id: 1,
      order_number: 'CR-1',
      state: 'processing',
      store_id: 4,
      organization_id: 1,
      customer_id: 44,
      currency: 'COP',
      payment_form: '2',
      credit_type: 'libre',
      grand_total: 100,
      total_paid: totalPaid,
      remaining_balance: remainingBalance,
      payments: [],
      order_installments: [],
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn(async () => orderRow),
        update: jest.fn(async () => ({ id: 1 })),
      },
      store_payment_methods: {
        findFirst: jest.fn(async () => ({
          id: 5,
          system_payment_method: { type: 'cash' },
        })),
      },
      payments: {
        create: jest.fn(async () => ({ id: 501 })),
        findMany: jest.fn(async () => []),
      },
      cash_register_movements: { update: jest.fn(async () => ({})) },
      order_installments: {
        findFirst: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
        update: jest.fn(async () => ({})),
      },
      $queryRaw: jest.fn(async () => [{ id: 1 }]),
    };
    prismaMock.$transaction = jest.fn((callback: (tx: any) => unknown) => callback(prismaMock));
    const eventEmitter: any = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const settingsService: any = {
      getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: { enabled: true } } }),
    };
    const sessionsService: any = {
      assertSessionForSales: jest.fn(),
      getActiveSession: jest.fn().mockResolvedValue({ id: 77 }),
    };
    const service = new OrderFlowService(
      prismaMock, eventEmitter, settingsService,
      sessionsService, {} as any,
      {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
    const updateOrderState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });
    const cashMovement = jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    const project = jest
      .spyOn(service as any, 'projectPaidOrderToTable')
      .mockResolvedValue(undefined);
    return { service, prismaMock, eventEmitter, updateOrderState, cashMovement, project };
  };

  it('B29: el saldo se lee dentro de la tx tras bloquear la orden (FOR UPDATE)', async () => {
    const h = harness(60, 40);
    const calls: string[] = [];
    h.prismaMock.$queryRaw.mockImplementation(async () => {
      calls.push('lock');
      return [{ id: 1 }];
    });
    // Lectura previa (fuera de la tx) con saldo viejo 60; la bloqueada, 100/0 → otro abono ya entró
    h.prismaMock.orders.findFirst.mockImplementation(async (args: any) => {
      if (args?.select?.total_paid) {
        calls.push('locked-read');
        return { total_paid: 70, remaining_balance: 30 };
      }
      return {
        id: 1, order_number: 'CR-1', state: 'processing', store_id: 4,
        organization_id: 1, customer_id: 44, currency: 'COP', payment_form: '2',
        credit_type: 'libre', grand_total: 100, total_paid: 40,
        remaining_balance: 60, payments: [], order_installments: [],
      };
    });

    const error = await h.service
      .registerCreditPayment(1, CREDIT_DTO)
      .catch((failure) => failure);

    expect(calls).toEqual(['lock', 'locked-read']);
    expect(String(error.message)).toContain('exceeds remaining balance');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('B29: total_paid y saldo salen de la lectura bloqueada', async () => {
    const h = harness(60, 40);
    h.prismaMock.orders.findFirst.mockImplementation(async (args: any) =>
      args?.select?.total_paid
        ? { total_paid: 70, remaining_balance: 90 }
        : {
            id: 1, order_number: 'CR-1', state: 'processing', store_id: 4,
            organization_id: 1, customer_id: 44, currency: 'COP', payment_form: '2',
            credit_type: 'libre', grand_total: 100, total_paid: 40,
            remaining_balance: 90, payments: [], order_installments: [],
          },
    );

    await RequestContextService.runIsolated(
      { store_id: 1, organization_id: 1, user_id: 33, roles: ['cashier'] } as any,
      () => h.service.registerCreditPayment(1, { ...CREDIT_DTO, amount: 20 }),
    );

    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { total_paid: 90, remaining_balance: 70 },
    });
    // QUI-1284 — el abono es de quien lo recibió.
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ collected_by_user_id: 33 }) }),
    );
  });

  it('rechaza el abono con SPLIT_ACCOUNT_LOCKED si la orden tiene cuentas independientes', async () => {
    const h = harness(60, 40);
    h.prismaMock.orders.findFirst.mockImplementationOnce(async () => ({
      id: 1, state: 'processing', payment_form: '2', remaining_balance: 60,
      active_financial_split_id: 9,
    }));

    const error = await h.service.registerCreditPayment(1, CREDIT_DTO).catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  describe('abono con anticipo retenido de la estación (QUI-1169 r2)', () => {
    const withSession = () => {
      const h = harness(60, 40);
      h.prismaMock.orders.findFirst.mockImplementation(async (args: any) =>
        args?.select?.remaining_balance && !args?.select?.total_paid
          ? { remaining_balance: 40 }
          : args?.select?.total_paid
            ? { total_paid: 60, remaining_balance: 40 }
            : {
                id: 1, order_number: 'CR-1', state: 'processing', store_id: 4,
                organization_id: 1, customer_id: 44, currency: 'COP', payment_form: '2',
                credit_type: 'libre', grand_total: 100, total_paid: 40, service_session_id: 77,
                remaining_balance: 60, payments: [], order_installments: [],
              },
      );
      h.prismaMock.service_budgets = { findFirst: jest.fn(async () => ({ amount: 100, currency: 'COP', is_system: true })) };
      const serviceSessions = {
        // r4: read-only preview first; applied only after amount, cash and cash session were validated.
        previewHeldDepositOnCharge: jest.fn(async () => ({ applicable: 20 })),
        applyHeldDepositOnCharge: jest.fn(async () => ({ applied: 20 })),
      };
      const tableSessions = { projectOrderPaymentToTableSession: jest.fn(async () => undefined) };
      (h.service as any).moduleRef = {
        get: jest.fn((token: { name?: string }) => (token?.name === 'ServiceSessionsService' ? serviceSessions : tableSessions)),
      };
      return { h, serviceSessions };
    };

    it('un método de pago inválido rechaza el abono sin aplicar el anticipo', async () => {
      const { h, serviceSessions } = withSession();
      h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(null);
      const error = await h.service.registerCreditPayment(1, { ...CREDIT_DTO, amount: 20 }).catch((failure) => failure);
      expect(String(error.message)).toContain('Payment method not found');
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('con método válido aplica el anticipo una vez y cobra contra el saldo que queda', async () => {
      const { h, serviceSessions } = withSession();
      await h.service.registerCreditPayment(1, { ...CREDIT_DTO, amount: 20 });
      expect(serviceSessions.applyHeldDepositOnCharge).toHaveBeenCalledTimes(1);
      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(20);
    });

    it('r4: un monto mayor al saldo neto del anticipo rechaza el abono sin aplicar el anticipo', async () => {
      const { h, serviceSessions } = withSession();
      // Saldo 60 - anticipo 20 = 40: abonar 50 excede lo que queda.
      const error = await h.service.registerCreditPayment(1, { ...CREDIT_DTO, amount: 50 }).catch((failure) => failure);
      expect(String(error.message)).toContain('exceeds remaining balance (40)');
      expect(serviceSessions.previewHeldDepositOnCharge).toHaveBeenCalledWith(1);
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('r4: con la caja cerrada el abono se rechaza y el anticipo NO queda aplicado', async () => {
      const { h, serviceSessions } = withSession();
      jest.spyOn(h.service as any, 'resolveCashSessionForSale').mockRejectedValue(
        new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      );
      const error = await h.service.registerCreditPayment(1, { ...CREDIT_DTO, amount: 20 }).catch((failure) => failure);
      expect(error?.response?.error_code ?? error?.errorCode).toBe('CASH_SESSION_REQUIRED_001');
      expect(serviceSessions.applyHeldDepositOnCharge).not.toHaveBeenCalled();
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    });

    it('r4: sin monto, el abono por defecto es el saldo neto del anticipo', async () => {
      const { h, serviceSessions } = withSession();
      await h.service.registerCreditPayment(1, { store_payment_method_id: 5 } as any);
      expect(serviceSessions.applyHeldDepositOnCharge).toHaveBeenCalledTimes(1);
      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(40);
    });
  });

  it('projects the table session only when the credit is fully settled', async () => {
    const h = harness(60, 40);

    const result = await h.service.registerCreditPayment(1, CREDIT_DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.project).toHaveBeenCalledTimes(1);
    expect(h.project).toHaveBeenCalledWith(1, 501);
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1, 'finished', expect.objectContaining({ finished_at: expect.any(Date) }),
    );
    expect(result.finished).toBe(true);
    expect(result.payment_recorded).toBe(true);
  });

  it('does not project a partial abono', async () => {
    const h = harness(100, 0);

    const result = await h.service.registerCreditPayment(1, CREDIT_DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.project).not.toHaveBeenCalled();
    expect(h.updateOrderState).not.toHaveBeenCalled();
    expect(result.finished).toBe(false);
    expect(result.payment_recorded).toBe(true);
  });

  it('projection failure throws typed ERR-33, keeps payment/cash, skips finish', async () => {
    const h = harness(60, 40);
    h.project.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001),
    );

    const error = await h.service.registerCreditPayment(1, CREDIT_DTO).catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('POS_TABLE_SESSION_PROJECTION_FAILED_001');
    // Payment + balances + installments kept; cash + events already ran.
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.orders.update).toHaveBeenCalledTimes(1);
    expect(h.cashMovement).toHaveBeenCalledTimes(1);
    expect(h.eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received', expect.objectContaining({ payment_id: 501 }),
    );
    // No false `finished`: the finish transition never ran.
    expect(h.updateOrderState).not.toHaveBeenCalled();
  });

  it('projects even when the kitchen keeps a settled order open', async () => {
    const h = harness(60, 40);
    (h.service as any).hasPendingKitchenItems.mockResolvedValue(true);

    const result = await h.service.registerCreditPayment(1, CREDIT_DTO);

    expect(h.project).toHaveBeenCalledTimes(1);
    expect(h.updateOrderState).not.toHaveBeenCalled();
    expect(result.finished).toBe(false);
    expect(result.payment_recorded).toBe(true);
  });
});

describe('OrderFlowService — gate de caja para cobros (CASH_SESSION_REQUIRED_001)', () => {
  const USER_B = 42;
  const SESSION_B = 900;
  const CREDIT_DTO: any = { store_payment_method_id: 5, amount: 60 };

  // Sin restore a propósito (misma convención del harness vecino): el
  // contexto simulado coincide con el que ya ven los describes posteriores.
  const gateRejecting = () => ({
    assertSessionForSales: jest.fn().mockRejectedValue(
      new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
    ),
    getActiveSession: jest.fn(),
  });

  it('payOrder sin caja: rechaza CASH_SESSION_REQUIRED_001 antes del claim de estado', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn(async () => null),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      payments: { create: jest.fn() },
      $transaction: jest.fn(),
    };
    const sessions = gateRejecting();
    const service = new OrderFlowService(
      prismaMock,
      { emit: jest.fn() } as any,
      {} as any,
      sessions as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const error = await service
      .payOrder(1, { store_payment_method_id: 1 } as any)
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(sessions.assertSessionForSales).toHaveBeenCalledWith(USER_B, undefined);
    // El gate es lo primero: ni el probe de envío, ni el claim (la orden no
    // queda varada en `processing`), ni pagos, ni transacciones.
    expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('registerCreditPayment sin caja: rechaza CASH_SESSION_REQUIRED_001 sin crear el pago', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn(async () => null) },
      payments: { create: jest.fn() },
    };
    const sessions = gateRejecting();
    const service = new OrderFlowService(
      prismaMock,
      { emit: jest.fn() } as any,
      {} as any,
      sessions as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const error = await service
      .registerCreditPayment(1, CREDIT_DTO)
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(sessions.assertSessionForSales).toHaveBeenCalledWith(USER_B);
    expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('registerCreditPayment con caja de B: el movimiento sale cae en la sesión de B', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const orderRow: any = {
      id: 1,
      order_number: 'CR-B',
      state: 'processing',
      store_id: 4,
      organization_id: 1,
      customer_id: 44,
      currency: 'COP',
      payment_form: '2',
      credit_type: 'libre',
      grand_total: 100,
      total_paid: 0,
      remaining_balance: 100,
      payments: [],
      order_installments: [],
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn(async () => orderRow),
        update: jest.fn(async () => ({ id: 1 })),
      },
      store_payment_methods: {
        findFirst: jest.fn(async () => ({
          id: 5,
          system_payment_method: { type: 'cash' },
        })),
      },
      payments: {
        create: jest.fn(async () => ({ id: 501 })),
        findMany: jest.fn(async () => []),
      },
      cash_register_movements: { update: jest.fn(async () => ({})) },
      order_installments: {
        findFirst: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
        update: jest.fn(async () => ({})),
      },
      $queryRaw: jest.fn(async () => [{ id: 1 }]),
    };
    const settingsService = {
      getSettings: jest.fn(async () => ({
        pos: { cash_register: { enabled: true } },
      })),
    };
    const sessions = {
      assertSessionForSales: jest.fn(async () => undefined),
      getActiveSession: jest.fn(async () => ({ id: SESSION_B })),
    };
    const movements = { recordSaleMovement: jest.fn(async () => ({ id: 900 })) };
    prismaMock.$transaction = jest.fn((callback: (tx: any) => unknown) => callback(prismaMock));
    const service = new OrderFlowService(
      prismaMock,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      settingsService as any,
      sessions as any,
      movements as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
    jest
      .spyOn(service as any, 'updateOrderState')
      .mockResolvedValue({ id: 1, state: 'finished' });
    jest
      .spyOn(service as any, 'projectPaidOrderToTable')
      .mockResolvedValue(undefined);

    // Abono parcial (60 de 100): registra pago y movimiento sin finish.
    const result = await service.registerCreditPayment(1, CREDIT_DTO);
    expect(result.payment_recorded).toBe(true);
    expect(result.finished).toBe(false);
    expect(sessions.assertSessionForSales).toHaveBeenCalledWith(USER_B);
    expect(sessions.getActiveSession).toHaveBeenCalledWith(USER_B);
    expect(movements.recordSaleMovement).toHaveBeenCalledWith(
      SESSION_B,
      expect.objectContaining({
        order_id: 1,
        amount: 60,
        payment_method: 'cash',
        user_id: USER_B,
      }),
      prismaMock,
    );
    expect(prismaMock.cash_register_movements.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: { payment_id: 501 },
    });
  });
});

describe('OrderFlowService — gate de caja en salidas de dinero (QUI-893)', () => {
  const USER_B = 42;

  const build = (opts: {
    order: any;
    sales?: Array<{ payment_id: number | null; notes: string | null }>;
    gate?: jest.Mock;
  }) => {
    const prismaMock: any = {
      cash_register_movements: {
        findMany: jest.fn().mockResolvedValue(opts.sales ?? []),
      },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockRejectedValue(new Error('TX_REACHED')),
    };
    const sessions = {
      assertSessionForSales:
        opts.gate ??
        jest
          .fn()
          .mockRejectedValue(
            new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
          ),
      getActiveSession: jest.fn(),
    };
    const service = new OrderFlowService(
      prismaMock,
      { emit: jest.fn() } as any,
      {} as any,
      sessions as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(opts.order);
    jest
      .spyOn(service as any, 'assertNoIssuedSalesInvoiceForPaymentCancel')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'assertNoOpenTableForDraft')
      .mockResolvedValue(undefined);
    return { service, prismaMock, sessions };
  };

  const paidOrder = (state: string) => ({
    id: 1,
    store_id: 4,
    state,
    payments: [
      {
        id: 501,
        state: 'succeeded',
        amount: 100,
        store_payment_method: {
          system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
        },
      },
    ],
  });

  it('cancelPayment de un pago con sale en caja: sin caja rechaza CASH_SESSION_REQUIRED_001 antes de la tx', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({
      order: paidOrder('processing'),
      sales: [{ payment_id: 501, notes: null }],
    });

    const error = await service
      .cancelPayment(1, { reason: 'error de cobro' } as any, 'B')
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(sessions.assertSessionForSales).toHaveBeenCalledWith(USER_B);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('cancelPayment de un pago sin sale en caja (tarjeta no rastreada): no exige caja', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({
      order: paidOrder('processing'),
      sales: [{ payment_id: null, notes: 'Desvinculado del pago #77 tras compensación (x)' }],
    });

    const error = await service
      .cancelPayment(1, { reason: 'error' } as any, 'B')
      .catch((failure) => failure);

    expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    expect(error.message).toBe('TX_REACHED');
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it('cancelOrder de una venta cobrada en efectivo: sin caja rechaza CASH_SESSION_REQUIRED_001 antes de la tx', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({
      order: paidOrder('processing'),
      sales: [{ payment_id: 501, notes: null }],
    });

    const error = await service
      .cancelOrder(1, { reason: 'cliente desiste' } as any)
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(sessions.assertSessionForSales).toHaveBeenCalledWith(USER_B);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('QUI-893 r2: cancelOrder de un cobro en efectivo sin sale en caja (caja apagada al cobrar): no exige caja', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({ order: paidOrder('processing') });

    const error = await service
      .cancelOrder(1, { reason: 'cliente desiste' } as any)
      .catch((failure) => failure);

    expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    expect(error.message).toBe('TX_REACHED');
  });

  it('QUI-893 r2: cancelOrder con un sale huérfano de la orden (no atribuible): sigue exigiendo caja', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({
      order: paidOrder('processing'),
      sales: [{ payment_id: null, notes: null }],
    });

    const error = await service
      .cancelOrder(1, { reason: 'cliente desiste' } as any)
      .catch((failure) => failure);

    expect(error.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('cancelOrder sin efectivo que devolver: no exige caja', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: USER_B });
    const { service, prismaMock, sessions } = build({
      order: { id: 1, store_id: 4, state: 'created', payments: [] },
    });

    const error = await service
      .cancelOrder(1, { reason: 'borrador' } as any)
      .catch((failure) => failure);

    expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    expect(error.message).toBe('TX_REACHED');
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it('cancelOrder sin usuario (webhook): no se gatea, sigue el carril B17', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: undefined });
    const { service, prismaMock, sessions } = build({ order: paidOrder('processing') });

    const error = await service
      .cancelOrder(1, { reason: 'pago rechazado' } as any)
      .catch((failure) => failure);

    expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    expect(error.message).toBe('TX_REACHED');
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('OrderFlowService.createLegPayments — caja atómica F-006', () => {
  it('no crea pagos cuando falla el lock de la sesión de caja', async () => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 7 });
    const tx: any = {
      payments: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
      cash_register_movements: { update: jest.fn() },
    };
    const prisma: any = { $transaction: jest.fn((callback: (tx: any) => unknown) => callback(tx)) };
    const movements = {
      recordSaleMovement: jest.fn().mockRejectedValue(new Error('cash session closed')),
    };
    const service = new OrderFlowService(
      prisma,
      { emit: jest.fn() } as any,
      { getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: { enabled: true } } }) } as any,
      { getActiveSession: jest.fn().mockResolvedValue({ id: 77 }) } as any,
      movements as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const leg: any = {
      store_payment_method_id: 1,
      amount: 60,
      is_cash: true,
      display_name: 'Efectivo',
      accounting_method: 'Efectivo',
    };

    await expect((service as any).createLegPayments(1, 'COP', [leg], 0, {
      storeId: 4,
      paymentMethodTypes: { 1: 'cash' },
    })).rejects.toThrow('cash session closed');

    expect(movements.recordSaleMovement).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ order_id: 1, amount: 60, user_id: 7 }),
      tx,
    );
    expect(tx.payments.create).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.payOrder — cobro multimétodo de contado (Paso 3)', () => {
  const CASH_ID = 1;
  const TRANSFER_ID = 2;

  const LEG_METHODS = [
    {
      id: CASH_ID,
      display_name: 'Efectivo',
      system_payment_method: {
        type: 'cash',
        processing_mode: 'DIRECT',
        display_name: 'Efectivo',
      },
    },
    {
      id: TRANSFER_ID,
      display_name: 'Transferencia',
      system_payment_method: {
        type: 'bank_transfer',
        processing_mode: 'DIRECT',
        display_name: 'Transferencia',
      },
    },
  ];

  const MULTI_DTO: any = {
    store_payment_method_id: CASH_ID,
    payment_type: PaymentType.DIRECT,
    payments: [
      {
        store_payment_method_id: CASH_ID,
        amount: 20000,
        amount_received: 50000,
      },
      {
        store_payment_method_id: TRANSFER_ID,
        amount: 80000,
        payment_reference: 'TRX-1',
        bank_account_id: 7,
      },
    ],
  };

  const buildHarness = (opts?: {
    preClaimState?: string;
    kitchenPending?: boolean;
  }) => {
    let paySeq = 100;
    let txnSeq = 0;
    const stateUpdates: Array<{ state: string; metadata: unknown }> = [];
    const createdPayments: any[] = [];
    const prismaMock: any = {
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue(LEG_METHODS[0]),
        // El harness histórico no mockeaba `findMany`: el carril multi lo
        // necesita para cargar los métodos de los tramos (N métodos).
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          const ids: number[] = where?.id?.in ?? [];
          return LEG_METHODS.filter((row) => ids.includes(row.id));
        }),
      },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const row = { id: ++paySeq, ...data };
          createdPayments.push(row);
          return row;
        }),
        update: jest.fn().mockResolvedValue({}),
        // `resolvePaymentReceivedSaleFields`: pagos previos del mismo cobro
        // (sólo los tramos ya creados), para el reparto secuencial.
        findMany: jest.fn().mockImplementation(async ({ where }: any) =>
          createdPayments
            .filter((row) => row.id !== where?.id?.not)
            .map((row) => ({ amount: row.amount })),
        ),
      },
      orders: {
        // `resolvePaymentReceivedSaleFields` lee los totales de la orden.
        findUnique: jest.fn().mockResolvedValue({
          subtotal_amount: 100000,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          shipping_tax_amount: 0,
          tip_amount: 0,
          grand_total: 100000,
          order_items: [],
        }),
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          if (args?.select?.state) return { state: opts?.preClaimState ?? 'created' };
          // Sonda del shipping-gate / cupón / orden actualizada: sin cupón,
          // con método de envío (el gate no aplica) y sin split financiero.
          return {
            id: 1,
            state: opts?.preClaimState ?? 'created',
            active_financial_split_id: null,
            delivery_type: 'direct_delivery',
            shipping_method_id: 7,
            order_items: [{ products: { product_type: 'product' } }],
            coupon_id: null,
          };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { pos: { allow_anonymous_sales: true } },
        }),
      },
      coupon_uses: { findFirst: jest.fn().mockResolvedValue(null) },
      coupons: { findFirst: jest.fn().mockResolvedValue(null) },
      // PLAN-pago-multimetodo-pendientes paso 2 — `emitLegPaymentReceivedEvents`
      // lee las líneas de la orden (con impuestos) para armar `sale_tax`/la
      // retención. Vacío es válido: `buildOrderSaleTaxPayload` degrada a
      // ceros y el payload cae a los totales de la orden (`getOrder` mock).
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
    };
    // `createLegPayments`/`cancelLegPayments` corren dentro de
    // `this.prisma.$transaction(async (tx) => …)`; el mock resuelve el
    // callback contra el mismo `prismaMock` (no tautológico: si el callback
    // rechaza —p. ej. el segundo `payments.create` de un tramo falla—, la
    // promesa que devuelve `$transaction` rechaza igual, tal como Prisma
    // revertiría de verdad).
    prismaMock.$transaction = jest.fn(async (callback: any) => callback(prismaMock));

    // Plan PLAN-pago-multimetodo-fixes paso 1 — objetivo 4: por defecto
    // resuelve/valida cualquier `bank_account_id` tal cual (pass-through),
    // igual que si perteneciera a la tienda, para no romper los tests
    // existentes que ya usan `bank_account_id: 7` en `MULTI_DTO`.
    const paymentGatewayService: any = {
      resolveAndValidateBankAccount: jest
        .fn()
        .mockImplementation(async (bankAccountId: number) => ({
          id: bankAccountId,
          name: 'Cuenta',
          bank_name: 'Banco',
          account_number: '123',
          currency: 'COP',
        })),
    };

    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      { assertSessionForSales: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, // kitchenFireService
      undefined, // shippingTaxService
      undefined, // moduleRef
      undefined, // refundFlowService
      undefined, // autoEntryService
      undefined, // orderSse
      undefined, // orderHistoryService
      undefined, // stockValidator
      undefined, // sellableStockAllocator
      paymentGatewayService as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 1,
      // Recarga post-claim: el claim ya movió la orden a `processing`.
      state: 'processing',
      delivery_type: 'direct_delivery',
      grand_total: 100000,
      currency: 'COP',
      store_id: 4,
      customer_id: 44,
      payments: [],
    });
    jest
      .spyOn(service as any, 'generateTransactionId')
      .mockImplementation(async () => `TXN-${++txnSeq}`);
    jest
      .spyOn(service as any, 'hasPendingKitchenItems')
      .mockResolvedValue(opts?.kitchenPending ?? false);
    jest.spyOn(service as any, 'validateTransition').mockReturnValue(undefined);
    const cashMovement = jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'computeAndPersistEta')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid')
      .mockResolvedValue(undefined);
    const project = jest
      .spyOn(service as any, 'projectPaidOrderToTable')
      .mockResolvedValue(undefined);
    const updateOrderState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: number, next: string, metadata: unknown = {}) => {
        stateUpdates.push({ state: next, metadata });
        return { id: 1, state: next };
      });

    return {
      service,
      prismaMock,
      stateUpdates,
      cashMovement,
      project,
      updateOrderState,
      paymentGatewayService,
      emitter,
    };
  };

  it('cada tramo anota la propina que entró con él', async () => {
    const h = buildHarness();
    const read = h.prismaMock.orders.findFirst.getMockImplementation();
    h.prismaMock.orders.findFirst.mockImplementation(async (args: any) =>
      args?.select?.tip_amount ? { tip_amount: 10000, payments: [] } : read(args));

    await h.service.payOrder(1, MULTI_DTO);

    const tips = h.prismaMock.payments.create.mock.calls.map(
      ([{ data }]: any) => data.gateway_response.charged_tip,
    );
    expect(tips).toEqual([2000, 8000]);
  });

  it('2 tramos → 2 filas succeeded + finished + caja por tramo', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, MULTI_DTO);

    // Una fila por tramo, cada una con su transaction_id.
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(2);
    const [cashCall, transferCall] =
      h.prismaMock.payments.create.mock.calls.map((call: any) => call[0].data);
    expect(cashCall).toEqual(
      expect.objectContaining({
        order_id: 1,
        store_payment_method_id: CASH_ID,
        amount: 20000,
        state: 'succeeded',
        transaction_id: 'TXN-1',
      }),
    );
    // Tramo en efectivo: claves planas históricas + metadata para el ticket.
    expect(cashCall.gateway_response).toEqual({
      payment_type: 'direct',
      amount_received: 50000,
      change: 30000,
      charged_tip: 0,
      metadata: { amount_received: 50000 },
    });
    expect(transferCall).toEqual(
      expect.objectContaining({
        store_payment_method_id: TRANSFER_ID,
        amount: 80000,
        state: 'succeeded',
        transaction_id: 'TXN-2',
        gateway_reference: 'TRX-1',
        bank_account_id: 7,
      }),
    );
    // Tramo no-efectivo: vuelto 0 y SIN metadata (el lector del ticket no
    // debe tomar el recibido de una tarjeta).
    expect(transferCall.gateway_response).toEqual({
      payment_type: 'direct',
      amount_received: undefined,
      change: 0,
      charged_tip: 0,
    });
    expect(transferCall.gateway_response).not.toHaveProperty('metadata');

    // Métodos cargados por id bajo el scope de tienda.
    expect(
      h.prismaMock.store_payment_methods.findMany,
    ).toHaveBeenCalledWith({
      where: { id: { in: [CASH_ID, TRANSFER_ID] } },
      include: { system_payment_method: true },
    });

    // Un movimiento por tramo se crea dentro de la misma transacción; el id
    // del pago se enlaza al movimiento antes del commit.
    expect(h.cashMovement).toHaveBeenCalledTimes(2);
    expect(h.cashMovement).toHaveBeenNthCalledWith(
      1, 4, 1, 20000, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined
    );
    expect(h.cashMovement).toHaveBeenNthCalledWith(
      2, 4, 1, 80000, 'bank_transfer', undefined, h.prismaMock, undefined, 'DIRECT', undefined
    );

    // Orden saldada: Σ = total ⇒ finished con saldo 0.
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1,
      'finished',
      expect.objectContaining({ total_paid: 100000, remaining_balance: 0 }),
      { historyFromState: 'created' },
    );

    // Proyección a mesa: un solo llamado (first-wins) con el primer tramo.
    expect(h.project).toHaveBeenCalledTimes(1);
    expect(h.project).toHaveBeenCalledWith(1, 101);

    // Respuesta: `payment` histórico (primero + vuelto total) + `payments[]`.
    expect(result.payment).toEqual({ transaction_id: 'TXN-1', change: 30000 });
    expect(result.payments).toEqual([
      {
        id: 101,
        transaction_id: 'TXN-1',
        store_payment_method_id: CASH_ID,
        amount: 20000,
        change: 30000,
        payment_method: 'Efectivo',
      },
      {
        id: 102,
        transaction_id: 'TXN-2',
        store_payment_method_id: TRANSFER_ID,
        amount: 80000,
        change: 0,
        payment_method: 'Transferencia',
      },
    ]);
    expect(result.payments[0].payment_method).toBe('Efectivo');
    expect(result.payments[1].payment_method).toBe('Transferencia');

    // Cuenta bancaria validada por el mismo gateway que usa el POS, con el
    // id ya resuelto y el store_id de la orden (nunca el crudo sin validar).
    expect(
      h.paymentGatewayService.resolveAndValidateBankAccount,
    ).toHaveBeenCalledWith(7, 4, h.prismaMock);

    // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received` por
    // tramo, cada uno con su monto y su método (no un solo evento agregado).
    const paymentReceivedCalls = h.emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(2);
    expect(paymentReceivedCalls[0][1]).toMatchObject({
      amount: 20000,
      payment_method: 'Efectivo',
      // Porción propia del tramo, no el subtotal de la orden (100.000):
      // con los totales completos cada tramo reconocería el ingreso entero.
      subtotal_amount: 20000,
    });
    expect(paymentReceivedCalls[1][1]).toMatchObject({
      amount: 80000,
      payment_method: 'Transferencia',
      subtotal_amount: 80000,
    });
  });

  // PR #858 hallazgo 1 — `resolveCashBankKey` elige Caja/Bancos por la
  // etiqueta que viaja en `payment_method`. Si la tienda llamó «Caja» a su
  // efectivo, el payload debe llevar el nombre del SISTEMA; el nombre de la
  // tienda sólo vive en la respuesta HTTP/ticket.
  it('tienda renombró su efectivo «Caja» → payment.received lleva el nombre del sistema, la respuesta el de la tienda', async () => {
    const h = buildHarness();
    const renamed = [
      {
        ...LEG_METHODS[0],
        display_name: 'Caja',
        system_payment_method: {
          ...LEG_METHODS[0].system_payment_method,
          display_name: 'Efectivo',
        },
      },
      {
        ...LEG_METHODS[1],
        display_name: 'Nequi del local',
        system_payment_method: {
          ...LEG_METHODS[1].system_payment_method,
          display_name: 'Transferencia',
        },
      },
    ];
    h.prismaMock.store_payment_methods.findMany.mockImplementation(
      async ({ where }: any) => {
        const ids: number[] = where?.id?.in ?? [];
        return renamed.filter((row) => ids.includes(row.id));
      },
    );

    const result: any = await h.service.payOrder(1, MULTI_DTO);

    // UI/ticket: el nombre que la tienda eligió.
    expect(result.payments.map((p: any) => p.payment_method)).toEqual([
      'Caja',
      'Nequi del local',
    ]);
    // Contabilidad: la etiqueta del sistema, nunca la renombrada.
    const payloads = h.emitter.emitAsync.mock.calls
      .filter((call: any[]) => call[0] === 'payment.received')
      .map((call: any[]) => call[1]);
    expect(payloads.map((p: any) => p.payment_method)).toEqual([
      'Efectivo',
      'Transferencia',
    ]);
  });

  it('cocina pendiente (modo estricto) → las 2 filas quedan cancelled y la orden vuelve a created', async () => {
    const h = buildHarness({ kitchenPending: true });

    const error = await h.service
      .payOrder(1, MULTI_DTO, { strictKitchenPending: true })
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    // Compensación: TODAS las filas creadas, mismo motivo.
    expect(h.prismaMock.payments.update).toHaveBeenCalledTimes(2);
    expect(h.prismaMock.payments.update).toHaveBeenNthCalledWith(1, {
      where: { id: 101 },
      data: expect.objectContaining({
        state: 'cancelled',
        gateway_response: expect.objectContaining({
          cancellation_reason: 'kitchen_items_pending',
        }),
      }),
    });
    expect(h.prismaMock.payments.update).toHaveBeenNthCalledWith(2, {
      where: { id: 102 },
      data: expect.objectContaining({
        state: 'cancelled',
        gateway_response: expect.objectContaining({
          cancellation_reason: 'kitchen_items_pending',
        }),
      }),
    });
    // Estado previo restaurado (no varada en `processing`).
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'created' }),
    });
  });

  it("payment_type online + payments[] → 400 PAY_MULTI_TENDER_METHOD_NOT_ALLOWED", async () => {
    const h = buildHarness();

    const error = await h.service
      .payOrder(1, { ...MULTI_DTO, payment_type: PaymentType.ONLINE })
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAY_MULTI_TENDER_METHOD_NOT_ALLOWED');
    expect(error.getStatus()).toBe(400);
    // La guarda es upfront: ni tramos cargados ni filas creadas.
    expect(h.prismaMock.store_payment_methods.findMany).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('regresión escalar: 1 fila, respuesta histórica sin payments[] ni findMany', async () => {
    const h = buildHarness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(
      LEG_METHODS[1],
    );

    const result = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
    });

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_payment_method_id: TRANSFER_ID,
          amount: 100000,
          state: 'succeeded',
        }),
      }),
    );
    expect(
      h.prismaMock.store_payment_methods.findMany,
    ).not.toHaveBeenCalled();
    expect(h.cashMovement).toHaveBeenCalledTimes(1);
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, 100000, 'bank_transfer', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(result.payment).toEqual({ transaction_id: 'TXN-1', change: 0 });
    expect(result).not.toHaveProperty('payments');

    // PLAN-pago-multimetodo-pendientes paso 2 — pago escalar: 1 solo emit.
    const paymentReceivedCalls = h.emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(1);
    expect(paymentReceivedCalls[0][1]).toMatchObject({ amount: 100000 });
  });

  it('transferencia escalar conserva la cuenta bancaria validada antes de registrar el pago', async () => {
    const h = buildHarness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(LEG_METHODS[1]);
    h.prismaMock.orders.update = jest.fn().mockResolvedValue({});
    const orderWithTip = {
      id: 1,
      state: 'processing',
      delivery_type: 'direct_delivery',
      subtotal_amount: 100000,
      tax_amount: 0,
      grand_total: 110000,
      tip_amount: 10000,
      currency: 'COP',
      store_id: 4,
      customer_id: 44,
      payments: [],
      stores: { industries: ['restaurant'] },
    };
    (h.service as any).settingsService = { getSettings: jest.fn().mockResolvedValue({}) };

    (h.service as any).getOrder.mockResolvedValueOnce({
      ...orderWithTip,
      grand_total: 100000,
      tip_amount: 0,
    }).mockResolvedValue(orderWithTip);

    await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
      bank_account_id: 7,
      tip_amount: 10000,
    });

    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ tip_amount: 10000, grand_total: 110000 }),
    });
    expect(h.paymentGatewayService.resolveAndValidateBankAccount).toHaveBeenCalledWith(
      7,
      4,
      h.prismaMock,
    );
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_payment_method_id: TRANSFER_ID,
          bank_account_id: 7,
          amount: 110000,
          state: 'succeeded',
        }),
      }),
    );
  });

  it('transferencia escalar rechaza una cuenta de otra tienda sin crear pago', async () => {
    const h = buildHarness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(LEG_METHODS[1]);
    h.paymentGatewayService.resolveAndValidateBankAccount.mockRejectedValue(
      new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria no pertenece a esta tienda',
      ),
    );

    const error = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
      bank_account_id: 7,
    }).catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.PAY_VALIDATE_001.code);
    expect(error.getStatus()).toBe(400);
    expect(h.paymentGatewayService.resolveAndValidateBankAccount).toHaveBeenCalledWith(
      7,
      4,
      h.prismaMock,
    );
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it("payment_type online (sin payments[]) → NO emite payment.received (queda pending, la pasarela lo confirma después)", async () => {
    const h = buildHarness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue(
      LEG_METHODS[1],
    );

    const result = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.ONLINE,
    });

    expect(result.payment).toEqual({ transaction_id: 'TXN-1' });
    const paymentReceivedCalls = h.emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(paymentReceivedCalls).toHaveLength(0);
  });

  it('wallet online reserva el pago y devuelve su id sin ejecutar el procesador', async () => {
    const h = buildHarness();
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 3,
      system_payment_method: { type: 'wallet', processing_mode: 'DIRECT' },
    });

    const result = await h.service.payOrder(1, {
      store_payment_method_id: 3,
      payment_type: PaymentType.ONLINE,
      payment_reference: 'not-a-gateway-reference',
    });

    expect(result.payment).toEqual({ id: 101, transaction_id: 'TXN-1' });
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_payment_method_id: 3,
        state: 'pending',
        gateway_reference: null,
      }),
    });
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.paymentGatewayService.resolveAndValidateBankAccount).not.toHaveBeenCalled();
  });

  it('no reserva Wompi sobre un pago online ya pendiente de otro método', async () => {
    const h = buildHarness({ preClaimState: 'pending_payment' });
    h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      id: 3,
      system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
    });
    (h.service as any).getOrder.mockResolvedValue({
      id: 1,
      state: 'processing',
      delivery_type: 'direct_delivery',
      grand_total: 100000,
      currency: 'COP',
      store_id: 4,
      customer_id: 44,
      payments: [{ id: 80, state: 'pending', store_payment_method: {
        system_payment_method: { type: 'bank_transfer' },
      } }],
    });

    const error = await h.service.payOrder(1, {
      store_payment_method_id: 3,
      payment_type: PaymentType.ONLINE,
    }).catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001.code);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'pending_payment' }),
    });
  });

  it('shipped + 2 tramos → 2 filas y restaura shipped', async () => {
    const h = buildHarness({ preClaimState: 'shipped' });

    const result: any = await h.service.payOrder(1, MULTI_DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(2);
    expect(h.prismaMock.payments.update).not.toHaveBeenCalled();
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1,
      'shipped',
      expect.objectContaining({ total_paid: 100000, remaining_balance: 0 }),
      { historyFromState: 'shipped' },
    );
    expect(h.cashMovement).toHaveBeenCalledTimes(2);
    expect(h.project).toHaveBeenCalledWith(1, 101);
    expect(result.payment).toEqual({ transaction_id: 'TXN-1', change: 30000 });
    expect(result.payments).toHaveLength(2);
  });

  it('Σ ≠ total → 400 sin envolver con error_code PAY_MULTI_TENDER_SUM_MISMATCH, orden restaurada y sin filas', async () => {
    const h = buildHarness();

    const error = await h.service
      .payOrder(1, {
        ...MULTI_DTO,
        payments: [
          { store_payment_method_id: CASH_ID, amount: 20000 },
          { store_payment_method_id: TRANSFER_ID, amount: 79999 },
        ],
      })
      .catch((failure) => failure);

    // PLAN-pago-multimetodo-pendientes paso 3 — rechazo de VALIDACIÓN de
    // payload: la superficie es el propio error_code del normalizador
    // (`PAY_MULTI_TENDER_SUM_MISMATCH`, 400), ya NO el 409 genérico
    // `ORD_FLOW_PAYMENT_FAILED_001` envuelto.
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAY_MULTI_TENDER_SUM_MISMATCH');
    expect(error.getStatus()).toBe(400);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    // El claim ya había movido la orden a `processing`; el rechazo de
    // validación restaura igual que cualquier otro error (el catch externo
    // de payOrder no distingue por código).
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'created' }),
    });
  });

  // Plan PLAN-pago-multimetodo-fixes paso 1 — objetivo 1: atomicidad. Si el
  // segundo tramo falla, la `$transaction` revierte el primero (0 filas
  // succeeded quedan) y la orden vuelve a su estado previo al claim.
  it('segundo tramo falla → $transaction revierte, cero filas quedan y la orden se restaura', async () => {
    const h = buildHarness();
    h.prismaMock.payments.create
      .mockImplementationOnce(async ({ data }: any) => ({ id: 101, ...data }))
      .mockImplementationOnce(async () => {
        throw new Error('boom: el segundo tramo falla');
      });

    const error = await h.service
      .payOrder(1, MULTI_DTO)
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('boom: el segundo tramo falla');
    // Los dos intentos de create ocurrieron (el segundo es el que revienta),
    // pero la `$transaction` que los envuelve rechazó como un todo: no hay
    // compensación adicional vía `cancelLegPayments` (nunca llegó a
    // `paymentPersisted = true`), y la orden vuelve al estado previo.
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(2);
    expect(h.prismaMock.payments.update).not.toHaveBeenCalled();
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'created' }),
    });
  });

  // PLAN-pago-multimetodo-pendientes paso 3 — una cuenta que no pertenece a
  // la tienda se rechaza ANTES de crear ninguna fila, con el mismo código
  // tipado (`PAY_VALIDATE_001`) que ya usa el gateway del POS, relanzado SIN
  // envolver: la superficie es 400 `PAY_VALIDATE_001` de superficie (rechazo
  // de validación), ya NO el 409 `ORD_FLOW_PAYMENT_FAILED_001` con
  // cause_code.
  it('bank_account_id ajeno a la tienda → 400 sin envolver con error_code PAY_VALIDATE_001 y cero payments.create', async () => {
    const h = buildHarness();
    h.paymentGatewayService.resolveAndValidateBankAccount.mockRejectedValue(
      new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria no pertenece a esta tienda',
      ),
    );

    const error = await h.service
      .payOrder(1, MULTI_DTO)
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.PAY_VALIDATE_001.code);
    expect(error.getStatus()).toBe(400);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    // El claim ya había movido la orden a `processing`; el rechazo de
    // validación restaura igual que cualquier otro error (el catch externo
    // de payOrder no distingue por código).
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 1, state: 'processing' },
      data: expect.objectContaining({ state: 'created' }),
    });
  });
});

/**
 * B4/B8 follow-up — `payOrder` en `delivered`/`finished` SIN pago liquidado
 * (COD huérfana, o reabierta por `cancelPayment`): registra el pago y
 * PERMANECE en el mismo estado (B1b: cobrar dinero no es lo mismo que
 * finalizar la orden — ver el branch `delivered` de `payOrder`, que a
 * propósito no llama a `emitPosSaleCompletedIfFullyPaid`). Con un pago
 * `succeeded` YA existente, el precheck (ANTES del claim de estado) rechaza
 * con `ORD_FLOW_PAYMENT_FAILED_001` / `reason: 'already_settled'` — una
 * guarda DISTINTA del `ORD_PAY_ALREADY_PAID_001` genérico post-claim, fácil
 * de confundir si sólo se afirma `instanceof VendixHttpException`. Y con
 * `payment_form === '2'` (venta a crédito) rechaza con `ORD_PAY_CREDIT_ORDER_001`
 * sin tocar el estado ni contar pagos liquidados.
 */
describe('OrderFlowService.payOrder — B4/B8 delivered/finished sin pago liquidado', () => {
  const ORDER_ID = 1;
  const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };

  const buildHarness = (opts: {
    preClaimState: 'created' | 'delivered' | 'finished';
    settledCount?: number;
    paymentForm?: string | null;
    payments?: unknown[];
    refunds?: unknown[];
    /** Total, saldo guardado y lo que la ruta condonó. */
    sale?: { grand_total: number; remaining_balance: number };
    writtenOff?: number;
  }) => {
    let paySeq = 500;
    let txnSeq = 0;
    const stateUpdates: Array<{ state: string; metadata: unknown }> = [];
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: ++paySeq,
          ...data,
        })),
        count: jest.fn().mockResolvedValue(opts.settledCount ?? 0),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      refunds: { findMany: jest.fn().mockResolvedValue(opts.refunds ?? []) },
      order_events: { findMany: jest.fn().mockResolvedValue(opts.writtenOff ? [{ amount: opts.writtenOff }] : []) },
      orders: {
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          const sel = args?.select;
          if (sel?.state !== undefined && sel?.payment_form !== undefined) {
            // Precheck (`preClaimRow`): estado + forma de pago, ANTES del claim.
            return { state: opts.preClaimState, payment_form: opts.paymentForm ?? null };
          }
          if (sel?.coupon_id !== undefined) {
            // Sonda de `commitCouponUseForOrder` — orden sin cupón.
            return {
              id: ORDER_ID,
              coupon_id: null,
              coupon_code: null,
              discount_amount: null,
              store_id: 4,
            };
          }
          // Sonda del shipping-gate: direct_delivery no requiere despacho.
          return {
            id: ORDER_ID,
            active_financial_split_id: null,
            delivery_type: 'direct_delivery',
            shipping_method_id: null,
            order_items: [],
          };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: ORDER_ID }),
      },
    };
    // `createLegPayments`/`cancelLegPayments` corren dentro de
    // `this.prisma.$transaction(async (tx) => …)`; el mock resuelve el
    // callback contra el mismo `prismaMock` para que `tx.payments` sea el
    // mock que estos tests ya assertan sobre `prismaMock.payments`.
    prismaMock.$transaction = jest.fn(async (callback: any) => callback(prismaMock));

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any, { assertSessionForSales: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      // Recarga post-claim: el claim ya movió la orden a `processing`.
      state: 'processing',
      delivery_type: 'direct_delivery',
      store_id: 4,
      customer_id: 44,
      currency: 'COP',
      subtotal_amount: 50,
      tax_amount: 9.5,
      grand_total: 59.5,
      tip_amount: 0,
      payments: opts.payments ?? [],
      ...opts.sale,
    });
    jest
      .spyOn(service as any, 'generateTransactionId')
      .mockImplementation(async () => `TXN-${++txnSeq}`);
    const cashMovement = jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid')
      .mockResolvedValue(undefined);
    const project = jest
      .spyOn(service as any, 'projectPaidOrderToTable')
      .mockResolvedValue(undefined);
    const updateOrderState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: number, next: string, metadata: unknown = {}) => {
        stateUpdates.push({ state: next, metadata: metadata as object });
        return { id: ORDER_ID, state: next, ...(metadata as object) };
      });

    return { service, prismaMock, stateUpdates, cashMovement, project, updateOrderState };
  };

  it('delivered sin pago liquidado → registra el pago y permanece en delivered (no finaliza la orden)', async () => {
    const h = buildHarness({ preClaimState: 'delivered' });

    const result: any = await h.service.payOrder(ORDER_ID, DTO);

    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: expect.objectContaining({
            in: expect.arrayContaining(['delivered', 'finished']),
          }),
        }),
        data: expect.objectContaining({ state: 'processing' }),
      }),
    );
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 59.5, state: 'succeeded' }),
      }),
    );
    expect(h.updateOrderState).toHaveBeenCalledWith(
      ORDER_ID,
      'delivered',
      expect.objectContaining({ total_paid: 59.5, remaining_balance: 0 }),
      { historyFromState: 'delivered' },
    );
    expect(h.stateUpdates).toEqual([
      { state: 'delivered', metadata: expect.objectContaining({ total_paid: 59.5, remaining_balance: 0 }) },
    ]);
    expect(result.order).toEqual(expect.objectContaining({ state: 'delivered' }));
  });

  it('finished sin pago liquidado → registra el pago y permanece en finished', async () => {
    const h = buildHarness({ preClaimState: 'finished' });

    const result: any = await h.service.payOrder(ORDER_ID, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.updateOrderState).toHaveBeenCalledWith(
      ORDER_ID,
      'finished',
      expect.objectContaining({ total_paid: 59.5, remaining_balance: 0 }),
      { historyFromState: 'finished' },
    );
    expect(result.order).toEqual(expect.objectContaining({ state: 'finished' }));
  });

  it('finished con un pago succeeded ya existente → rechazo tipado ANTES del claim (no ORD_PAY_ALREADY_PAID_001)', async () => {
    const h = buildHarness({
      preClaimState: 'finished', settledCount: 1,
      payments: [{ id: 1, state: 'succeeded', amount: 59.5, withheld_amount: 0 }],
    });

    const error: any = await h.service.payOrder(ORDER_ID, DTO).catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          stage: 'state_not_payable',
          reason: 'already_settled',
        }),
      }),
    );
    expect(h.prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it.each(['delivered', 'finished'] as const)('%s con un cobro devuelto sin quitar productos → se cobra solo lo devuelto', async (preClaimState) => {
    const h = buildHarness({
      preClaimState, settledCount: 1,
      payments: [
        { id: 1, state: 'succeeded', amount: 20, withheld_amount: 0 },
        { id: 2, state: 'succeeded', amount: 39.5, withheld_amount: 0 },
      ],
      refunds: [{
        state: 'completed', amount: 20, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
      }],
    });

    await h.service.payOrder(ORDER_ID, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 20 }) }),
    );
    expect(h.updateOrderState).toHaveBeenCalledWith(
      ORDER_ID, preClaimState, expect.objectContaining({ remaining_balance: 0 }), { historyFromState: preClaimState },
    );
  });

  // Pedido de 100.000 con abono de 40.000 y 20.000 devueltos.
  it.each(
    (['created', 'delivered', 'finished'] as const).flatMap((preClaimState) => [
      [preClaimState, 'descuento', 80000, 20000, 60000] as const,
      [preClaimState, 'lo sigue debiendo', 100000, 0, 80000] as const,
    ]),
  )('%s con un abono devuelto en parte (%s) → cobra solo lo que falta', async (
    preClaimState, effect, grand_total, order_discount_amount, due,
  ) => {
    const h = buildHarness({
      preClaimState, sale: { grand_total, remaining_balance: due },
      payments: [{ id: 1, state: 'partially_refunded', amount: 40000, withheld_amount: 0 }],
      refunds: [{
        state: 'completed', amount: 20000, payment_id: 1, refund_items: [], order_discount_amount,
        order_effect: effect === 'descuento' ? 'discount' : 'owed',
      }],
    });
    jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValue(false);

    await h.service.payOrder(ORDER_ID, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(due);
  });

  describe('pedido de 100.000 con abono de 40.000 y 20.000 devueltos: el valor pedido frente a lo que debe', () => {
    const buildReturned = (effect: 'discount' | 'owed', method = 'cash') => {
      const due = effect === 'discount' ? 60000 : 80000;
      const h = buildHarness({
        preClaimState: 'created',
        sale: { grand_total: effect === 'discount' ? 80000 : 100000, remaining_balance: due },
        payments: [{ id: 1, state: 'partially_refunded', amount: 40000, withheld_amount: 0 }],
        refunds: [{
          state: 'completed', amount: 20000, payment_id: 1, refund_items: [], order_effect: effect,
          order_discount_amount: effect === 'discount' ? 20000 : 0,
        }],
      });
      h.prismaMock.store_payment_methods.findFirst.mockResolvedValue({
        id: 1, system_payment_method: { type: method, processing_mode: 'DIRECT' },
      });
      jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
      return { ...h, due };
    };

    it.each(
      (['discount', 'owed'] as const).flatMap((effect) =>
        (['cash', 'card', 'bank_transfer'] as const).map((method) => [effect, method] as const),
      ),
    )('%s con %s: pedir los 100.000 del carrito se rechaza y no guarda nada', async (effect, method) => {
      const h = buildReturned(effect, method);

      const error: any = await h.service
        .payOrder(ORDER_ID, { ...DTO, amount: 100000, amount_received: 100000 })
        .catch((failure: any) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('POS_DRAFT_DUPLICATE_ORDER_001');
      expect(JSON.stringify(error.getResponse())).toContain('Cobra lo que falta desde el detalle de la orden');
      expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
      expect(h.cashMovement).not.toHaveBeenCalled();
      // La orden vuelve a «Creada»: se puede cobrar desde el detalle.
      expect(h.prismaMock.orders.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'created' }) }),
      );
    });

    it.each(['discount', 'owed'] as const)('%s: desde el detalle cobra el saldo y el efectivo de más sale como vuelto', async (effect) => {
      const h = buildReturned(effect);

      const result: any = await h.service.payOrder(ORDER_ID, { ...DTO, amount_received: 100000 });

      expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(h.due);
      expect(Number(result.payment.change)).toBe(100000 - h.due);
    });

    it('pedir exactamente el saldo se cobra', async () => {
      const h = buildReturned('owed');

      await h.service.payOrder(ORDER_ID, { ...DTO, amount: 80000, amount_received: 80000 });

      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(80000);
    });

    it('sin dinero devuelto, un valor mayor se sigue ignorando y se cobra el saldo', async () => {
      const h = buildHarness({
        preClaimState: 'created', sale: { grand_total: 100000, remaining_balance: 60000 },
        payments: [{ id: 1, state: 'succeeded', amount: 40000, withheld_amount: 0 }],
      });
      jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValue(false);

      await h.service.payOrder(ORDER_ID, { ...DTO, amount: 100000, amount_received: 100000 });

      expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(60000);
    });
  });

  // Pedido de 100.000 con abono de 40.000 devuelto completo.
  it.each([
    ['descuento', 'discount', 60000, 40000],
    ['lo sigue debiendo', 'owed', 100000, 0],
  ] as const)('created con un abono devuelto completo (%s) → cobra solo lo que falta', async (
    _label, order_effect, due, order_discount_amount,
  ) => {
    const h = buildHarness({
      preClaimState: 'created', sale: { grand_total: due, remaining_balance: due },
      payments: [{ id: 1, state: 'refunded', amount: 40000, withheld_amount: 0 }],
      refunds: [{
        state: 'completed', amount: 40000, payment_id: 1, refund_items: [],
        order_discount_amount, order_effect,
      }],
    });
    jest.spyOn(h.service as any, 'hasPendingKitchenItems').mockResolvedValue(false);

    await h.service.payOrder(ORDER_ID, DTO);

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(Number(h.prismaMock.payments.create.mock.calls[0][0].data.amount)).toBe(due);
  });

  describe('ruta «solo lo entregado»: total 130, condonó 30 y recaudó 70', () => {
    const payments = [
      { id: 1, state: 'succeeded', amount: 30, withheld_amount: 0 },
      { id: 2, state: 'succeeded', amount: 70, withheld_amount: 0 },
    ];
    const refunds = [{
      state: 'completed', amount: 30, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
    }];

    it('devuelto el abono de 30 se cobran 30, no 60', async () => {
      const h = buildHarness({
        preClaimState: 'finished', settledCount: 2, payments, refunds,
        sale: { grand_total: 130, remaining_balance: 30 }, writtenOff: 30,
      });
      await h.service.payOrder(ORDER_ID, DTO);
      expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
      expect(h.prismaMock.payments.create.mock.calls[0][0].data.amount).toBe(30);
      expect(h.updateOrderState).toHaveBeenCalledWith(
        ORDER_ID, 'finished', expect.objectContaining({ total_paid: 100, remaining_balance: 0 }), { historyFromState: 'finished' },
      );
    });

    it('lo no entregado con datáfono está en el pago y en el historial: se resta una sola vez', async () => {
      const card = {
        id: 3, state: 'cancelled', amount: 0, withheld_amount: 0,
        gateway_response: { route_undelivered: [{ stop_id: 1, dispatch_note_id: 1, amount: 30 }] },
      };
      const h = buildHarness({
        preClaimState: 'delivered', payments: [card], sale: { grand_total: 130, remaining_balance: 0 }, writtenOff: 30,
      });
      await h.service.payOrder(ORDER_ID, DTO);
      expect(h.prismaMock.payments.create.mock.calls[0][0].data.amount).toBe(100);
    });

    it('sin condonación, un saldo guardado viejo no rebaja el cobro', async () => {
      const h = buildHarness({
        preClaimState: 'delivered', settledCount: 2, payments, refunds, sale: { grand_total: 130, remaining_balance: 30 },
      });
      await h.service.payOrder(ORDER_ID, DTO);
      expect(h.prismaMock.payments.create.mock.calls[0][0].data.amount).toBe(60);
    });
  });

  it('delivered con payment_form "2" (crédito) → 409 ORD_PAY_CREDIT_ORDER_001, sin claim de estado ni conteo de liquidados', async () => {
    const h = buildHarness({ preClaimState: 'delivered', paymentForm: '2' });

    const error: any = await h.service.payOrder(ORDER_ID, DTO).catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_PAY_CREDIT_ORDER_001');
    expect(error.getStatus()).toBe(409);
    expect(h.prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.count).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
  });
});

// Task B — fast track amplía la exención de método de envío a
// `SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES` (pickup/direct_delivery/dine_in),
// pero SOLO dentro del camino de fast track: `shipOrder`'s guard normal (sin
// `allowExemptDeliveryTypes`) y el auto-finish de `payOrder` quedan intactos.
describe('OrderFlowService.shipOrder — allowExemptDeliveryTypes (Task B, solo fast track)', () => {
  const buildService = (order: Record<string, unknown>) => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn(async () => ({ id: 1, store_id: 4, stores: { organization_id: null } })),
      },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new OrderFlowService(
      prismaMock, { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    jest.spyOn(service as any, 'updateOrderState').mockImplementation(
      async (_id: number, nextState: string, metadata: Record<string, unknown> = {}) => ({
        id: 1, state: nextState, ...metadata,
      }),
    );
    return { service, prismaMock };
  };

  const baseOrder = (delivery_type: string) => ({
    id: 1, state: 'processing', delivery_type, shipping_method_id: null,
    shipping_cost: 0, grand_total: 100, payments: [],
  });

  it('sin flag: pickup sin método sigue rechazando ORD_SHIP_REQUIRED_001 — comportamiento normal intacto', async () => {
    const { service } = buildService(baseOrder('pickup'));
    const error: any = await service.shipOrder(1, {} as any).catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_SHIP_REQUIRED_001');
  });

  it('con allowExemptDeliveryTypes: pickup sin método SÍ despacha', async () => {
    const { service } = buildService(baseOrder('pickup'));
    const result: any = await service.shipOrder(1, {} as any, false, { allowExemptDeliveryTypes: true });
    expect(result.state).toBe('shipped');
  });

  it('con allowExemptDeliveryTypes: dine_in sin método SÍ despacha', async () => {
    const { service } = buildService(baseOrder('dine_in'));
    const result: any = await service.shipOrder(1, {} as any, false, { allowExemptDeliveryTypes: true });
    expect(result.state).toBe('shipped');
  });

  it('con allowExemptDeliveryTypes: home_delivery sin método SIGUE rechazando — fuera del exempt set', async () => {
    const { service } = buildService(baseOrder('home_delivery'));
    const error: any = await service
      .shipOrder(1, {} as any, false, { allowExemptDeliveryTypes: true })
      .catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_SHIP_REQUIRED_001');
  });

  // checkout-whatsapp-location-fallback (Paso 2): 'other' es el delivery_type
  // de las órdenes con pending_shipping_assignment (envío por asignar). No
  // está en SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES a propósito — sin método
  // asignado, sigue sin poder despacharse, con o sin allowExemptDeliveryTypes.
  it("'other' sin método sigue rechazando ORD_SHIP_REQUIRED_001 (delivery_type del flujo pending_shipping_assignment)", async () => {
    const { service } = buildService(baseOrder('other'));
    const error: any = await service.shipOrder(1, {} as any).catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_SHIP_REQUIRED_001');
  });

  it("con allowExemptDeliveryTypes: 'other' sin método SIGUE rechazando — fuera del exempt set", async () => {
    const { service } = buildService(baseOrder('other'));
    const error: any = await service
      .shipOrder(1, {} as any, false, { allowExemptDeliveryTypes: true })
      .catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_SHIP_REQUIRED_001');
  });
});

describe('OrderFlowService.fastTrackOrder — pickup/dine_in sin método de envío (Task B)', () => {
  const buildService = () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn(async () => ({ id: 1, state: 'finished' })) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new OrderFlowService(
      prismaMock, { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any,
    );
    return { service, prismaMock };
  };

  const orderRow = (delivery_type: string, state: string) => ({
    id: 1, state, store_id: 4, order_number: 'O-1',
    delivery_type, shipping_method_id: null, payments: [] as Array<{ state: string }>,
  });

  // Simula la cadena pay→ship→deliver→finish reemplazando cada paso por un
  // stub que sólo avanza el estado — el propósito de este test es el
  // precheck y la llamada a shipOrder que SÍ cambian en esta tarea, no
  // re-probar payOrder/deliverOrder/confirmDelivery (ya cubiertos aparte).
  const stubChain = (service: any, delivery_type: string) => {
    let state = 'created';
    jest.spyOn(service, 'getOrder').mockImplementation(async () => orderRow(delivery_type, state));
    const payOrder = jest.spyOn(service, 'payOrder').mockImplementation(async () => { state = 'processing'; return {} as any; });
    const shipOrder = jest.spyOn(service, 'shipOrder').mockImplementation(async () => { state = 'shipped'; return {} as any; });
    const deliverOrder = jest.spyOn(service, 'deliverOrder').mockImplementation(async () => { state = 'delivered'; return {} as any; });
    const confirmDelivery = jest.spyOn(service, 'confirmDelivery').mockImplementation(async () => { state = 'finished'; return {} as any; });
    return { payOrder, shipOrder, deliverOrder, confirmDelivery, getState: () => state };
  };

  it('pickup sin shipping_method_id: el precheck ampliado pasa y la cadena llega a finished', async () => {
    const { service } = buildService();
    const chain = stubChain(service, 'pickup');
    await service.fastTrackOrder(1, {
      payment: { store_payment_method_id: 1, payment_type: PaymentType.DIRECT },
    } as any);
    expect(chain.payOrder).toHaveBeenCalledTimes(1);
    expect(chain.shipOrder).toHaveBeenCalledWith(1, {}, false, { allowExemptDeliveryTypes: true });
    expect(chain.deliverOrder).toHaveBeenCalledTimes(1);
    expect(chain.confirmDelivery).toHaveBeenCalledTimes(1);
    expect(chain.getState()).toBe('finished');
  });

  it('dine_in sin shipping_method_id: el precheck ampliado pasa y la cadena llega a finished', async () => {
    const { service } = buildService();
    const chain = stubChain(service, 'dine_in');
    await service.fastTrackOrder(1, {
      payment: { store_payment_method_id: 1, payment_type: PaymentType.DIRECT },
    } as any);
    expect(chain.shipOrder).toHaveBeenCalledWith(1, {}, false, { allowExemptDeliveryTypes: true });
    expect(chain.getState()).toBe('finished');
  });

  it('home_delivery sin shipping_method_id: sigue rechazando con el mismo error de siempre, antes de pagar', async () => {
    const { service } = buildService();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(orderRow('home_delivery', 'created'));
    const payOrder = jest.spyOn(service as any, 'payOrder').mockResolvedValue(undefined);
    const error: any = await service.fastTrackOrder(1, {} as any).catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_SHIP_REQUIRED_FOR_FLOW_001');
    expect(payOrder).not.toHaveBeenCalled();
  });

  it('exige cobrar el saldo restante aunque ya exista un pago parcial', async () => {
    const { service } = buildService();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...orderRow('pickup', 'processing'),
      grand_total: 100,
      remaining_balance: 40,
      payment_form: '1',
      payments: [{ state: 'succeeded', amount: 60 }],
    });

    const error: any = await service.fastTrackOrder(1, {} as any).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FAST_TRACK_PAYMENT_REQUIRED_001');
  });

  it('QUI-1360: exige cobrar lo anulado aunque lo devuelto sin entregar parezca cubrirlo', async () => {
    const { service, prismaMock } = buildService();
    prismaMock.refunds.findMany.mockResolvedValue([{
      state: 'completed', amount: 50000,
      refund_items: [{ refund_amount: 50000, tax_amount: 0, order_items: { cancelled_at: new Date() } }],
    }]);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      ...orderRow('pickup', 'processing'),
      grand_total: 50000,
      remaining_balance: 40000,
      payment_form: '1',
      payments: [{ state: 'partially_refunded', amount: 60000 }, { state: 'cancelled', amount: 40000 }],
    });

    const error: any = await service.fastTrackOrder(1, {} as any).catch((e) => e);

    expect(error.errorCode).toBe('ORD_FAST_TRACK_PAYMENT_REQUIRED_001');
  });
});

describe('OrderFlowService.settleFinancialSplitSource — guardia de stock (docs/plans/no-overselling-stock-guard-plan.md paso 9)', () => {
  const ORDER_ID = 501;
  const STORE_ID = 4;

  // Cuenta financiera POS de entrega directa, pagada por completo, sin mesa
  // abierta — la única forma que este método llega a la rama de commit de
  // stock (línea :2247 en order-flow.service.ts).
  const baseOrder = (overrides: Record<string, unknown> = {}) => ({
    id: ORDER_ID,
    store_id: STORE_ID,
    state: 'created',
    active_financial_split_id: 77,
    grand_total: 100,
    payments: [{ state: 'succeeded', amount: 100 }],
    ...overrides,
  });

  const build = () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          channel: 'pos',
          delivery_type: 'direct_delivery',
          order_items: [{ products: { requires_serial_numbers: false } }],
        }),
      },
    };
    const orderStockCommit = { commitOrderDelivery: jest.fn() };
    const stockValidator = { resolveInventoryPolicy: jest.fn() };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      orderStockCommit as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      stockValidator as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue(baseOrder());

    return { service, prismaMock, orderStockCommit, stockValidator };
  };

  afterEach(() => jest.restoreAllMocks());

  it('línea de producto en 0 con allowOversell=false: propaga el errorCode real del commit (INV_STOCK_002) y pide bloqueo', async () => {
    const { service, orderStockCommit, stockValidator } = build();
    stockValidator.resolveInventoryPolicy.mockResolvedValue({
      allowOversell: false,
      allowIngredientOveruse: true,
    });
    // `commitOrderDelivery` con `blockOnInsufficient:true` lanza
    // `INV_STOCK_002` cuando la disponibilidad total no cubre la línea
    // (order-stock-commit.service.ts:756-770) — NO `INV_STOCK_INSUFFICIENT_LINES`
    // (ese código es del guard de `assertLinesAvailable`, otro punto de entrada).
    orderStockCommit.commitOrderDelivery.mockRejectedValue(
      new VendixHttpException(
        ErrorCodes.INV_STOCK_002,
        'No se puede entregar: stock insuficiente para MODELO (disponible 0, requerido 2)',
        { product_id: 701, requested: 2, available: 0 },
      ),
    );

    const error: any = await service
      .settleFinancialSplitSource(ORDER_ID)
      .catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.INV_STOCK_002.code);
    expect(stockValidator.resolveInventoryPolicy).toHaveBeenCalledWith(STORE_ID);
    expect(orderStockCommit.commitOrderDelivery).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({
        blockOnInsufficient: true,
        allowNegativeOnShortfall: false,
      }),
    );
  });

  it('allowOversell=true: no bloquea y el commit recibe la opción de negativo permitido', async () => {
    const { service, orderStockCommit, stockValidator } = build();
    stockValidator.resolveInventoryPolicy.mockResolvedValue({
      allowOversell: true,
      allowIngredientOveruse: true,
    });
    orderStockCommit.commitOrderDelivery.mockResolvedValue({
      totalCost: 0,
      committedItemCount: 1,
    });

    await expect(
      service.settleFinancialSplitSource(ORDER_ID),
    ).resolves.toBeUndefined();

    expect(orderStockCommit.commitOrderDelivery).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({
        blockOnInsufficient: false,
        allowNegativeOnShortfall: true,
      }),
    );
  });
});

// PR #858 hallazgo 4 — la base de reteIVA (`ivaAmount`) que `flow/pay` le
// pasa a `resolveSufferedByOperation` es el IVA de la línea, no Σ de todos
// sus impuestos: un INC no entra. `tax_type` nulo = IVA (fila legada).
describe('OrderFlowService — la cuenta saldada avisa a la entrega automática (QUI-1458)', () => {
  const NOTICE = {
    store_id: 105, order_id: 9635, trigger: 'added', whole_order: true,
  };
  const paid = (amount: number) => ({ state: 'succeeded', amount });

  const build = (opts: { payments: object[]; split?: number | null; table?: boolean; session?: number | null }) => {
    const steps: string[] = [];
    const prisma = {
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      table_sessions: { findFirst: jest.fn(async () => (opts.table === false ? null : { id: 910 })) },
      orders: {
        updateMany: jest.fn(async () => { steps.push('processing'); return { count: 1 }; }),
        findFirst: jest.fn(async () => ({ channel: 'pos', delivery_type: 'direct_delivery', order_items: [] })),
      },
    };
    const emit = jest.fn((name: string, _payload?: object) => { steps.push(name); });
    const service = new OrderFlowService(
      prisma as any, { emit } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { commitOrderDelivery: jest.fn(async () => { steps.push('stock'); }) } as any,
      {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 9635, store_id: 105, state: 'draft', grand_total: 100, payments: opts.payments,
      active_financial_split_id: opts.split ?? null, service_session_id: opts.session ?? null,
    });
    jest.spyOn(service as any, 'promoteDraftToCreated').mockResolvedValue(true);
    jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined);
    const notices = () => emit.mock.calls.filter(([name]) => name === 'order.auto_delivery_requested').map(([, data]) => data);
    return { service, emit, steps, notices };
  };

  afterEach(() => jest.restoreAllMocks());

  it('mesa por cuentas divididas: las primeras partes no avisan y la última avisa una vez', async () => {
    const first = build({ split: 3, payments: [paid(60)] });
    await first.service.settleFinancialSplitSource(9635);
    expect(first.notices()).toEqual([]);

    const last = build({ split: 3, payments: [paid(60), paid(40)] });
    await last.service.settleFinancialSplitSource(9635);
    expect(last.notices()).toEqual([NOTICE]);
    expect(last.steps).toEqual(['processing', 'order.auto_delivery_requested']);
  });

  it('pago del QR confirmado por el personal: avisa al saldar, con un abono no', async () => {
    const abono = build({ payments: [paid(30)] });
    await abono.service.settlePaidTableOrder(9635);
    expect(abono.notices()).toEqual([]);

    const settled = build({ payments: [paid(100)] });
    await settled.service.settlePaidTableOrder(9635);
    expect(settled.notices()).toEqual([NOTICE]);
  });

  it('estación saldada con el anticipo: avisa una vez, después de descontar existencias', async () => {
    const t = build({ table: false, session: 77, payments: [paid(100)] });
    await t.service.settlePaidServiceSessionOrder(9635);
    expect(t.steps).toEqual(['processing', 'stock', 'order.auto_delivery_requested']);
  });

  it('si el aviso falla, la cuenta queda cobrada igual', async () => {
    const t = build({ payments: [paid(100)] });
    t.emit.mockImplementation(() => { throw new Error('sin oyentes'); });
    await expect(t.service.settlePaidTableOrder(9635)).resolves.toBeUndefined();
  });
});

describe('OrderFlowService.emitLegPaymentReceivedEvents — base de reteIVA', () => {
  it('ivaAmount suma sólo IVA (y filas sin tipar); INC queda fuera', async () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          {
            total_price: 100000,
            quantity: 1,
            tax_amount_item: 27000,
            weight: null,
            price_unit_quantity: null,
            item_type: 'product',
            order_item_taxes: [
              { tax_type: 'iva', tax_amount: 19000, tax_rate: 0.19 },
              { tax_type: 'inc', tax_amount: 8000, tax_rate: 0.08 },
            ],
          },
          {
            total_price: 50000,
            quantity: 1,
            tax_amount_item: 9500,
            weight: null,
            price_unit_quantity: null,
            item_type: 'product',
            order_item_taxes: [
              { tax_type: null, tax_amount: 9500, tax_rate: 0.19 },
            ],
          },
          {
            total_price: 20000,
            quantity: 1,
            tax_amount_item: 1600,
            weight: null,
            price_unit_quantity: null,
            item_type: 'product',
            order_item_taxes: [
              { tax_type: 'inc', tax_amount: 1600, tax_rate: 0.08 },
            ],
          },
        ]),
      },
    };
    const withholdingFlow: any = {
      resolveSufferedByOperation: jest.fn().mockResolvedValue({
        lines: [],
        uvt_value_used: 0,
        counterparty_type: null,
      }),
      persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
    };
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, // kitchenFireService
      undefined, // shippingTaxService
      undefined, // moduleRef
      undefined, // refundFlowService
      undefined, // autoEntryService
      undefined, // orderSse
      undefined, // orderHistoryService
      undefined, // stockValidator
      undefined, // sellableStockAllocator
      undefined, // paymentGatewayService
      undefined, // shippingCalculatorService
      withholdingFlow,
    );

    await (service as any).emitLegPaymentReceivedEvents(
      1,
      {
        id: 1,
        order_number: 'ORD-1',
        store_id: 4,
        customer_id: 44,
        stores: { organization_id: 2 },
        subtotal_amount: 170000,
        tip_amount: 0,
        currency: 'COP',
      },
      [
        {
          payment: { id: 900, currency: 'COP' },
          leg: { amount: 208100, accounting_method: 'Efectivo' },
        },
      ],
    );

    expect(withholdingFlow.resolveSufferedByOperation).toHaveBeenCalledTimes(1);
    const { items } = withholdingFlow.resolveSufferedByOperation.mock.calls[0][0];
    expect(items.map((item: any) => item.ivaAmount)).toEqual([19000, 9500, 0]);
    // La base de retefuente/reteICA sigue siendo el subtotal de la línea.
    expect(items.map((item: any) => item.base)).toEqual([100000, 50000, 20000]);
    // Y el evento sí salió (el filtro no rompió la emisión).
    const payloads = emitter.emitAsync.mock.calls.filter(
      (call: any[]) => call[0] === 'payment.received',
    );
    expect(payloads).toHaveLength(1);
    expect(payloads[0][1].payment_method).toBe('Efectivo');
  });
});

// PR #858 hallazgos 2, 3 y 5 — `flow/pay` con abono previo: la retención de
// la orden se prorratea a la porción de este cobro, se PERSISTE (con
// `order_id`) ANTES de emitir `payment.received`, y el evento lleva sólo lo
// persistido. Si la persistencia falla, el evento sale sin retención.
describe('OrderFlowService.emitLegPaymentReceivedEvents — prorrateo y persistir antes de emitir', () => {
  const line = {
    withholding_type: 'retefuente',
    concept_code: 'RF-COMPRAS',
    concept_id: 5,
    rate: 0.025,
    base: 100000,
    amount: 2500,
    role: 'suffered',
    account_role: 'withholding.suffered.retefuente_receivable',
  };
  const order = {
    id: 1,
    order_number: 'ORD-1',
    store_id: 4,
    customer_id: 44,
    stores: { organization_id: 2 },
    subtotal_amount: 100000,
    tip_amount: 0,
    grand_total: 119000,
    currency: 'COP',
  };

  const build = (persistImpl?: () => Promise<unknown>) => {
    const calls: string[] = [];
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          {
            total_price: 100000,
            quantity: 1,
            tax_amount_item: 19000,
            weight: null,
            price_unit_quantity: null,
            item_type: 'product',
            order_item_taxes: [{ tax_type: 'iva', tax_amount: 19000, tax_rate: 0.19 }],
          },
        ]),
      },
    };
    const withholdingFlow: any = {
      resolveSufferedByOperation: jest.fn().mockResolvedValue({
        lines: [line],
        uvt_value_used: 49799,
        counterparty_type: 'juridica',
      }),
      persistWithholdingLines: jest.fn().mockImplementation(async () => {
        calls.push('persist');
        if (persistImpl) return persistImpl();
        return undefined;
      }),
    };
    const emitter = {
      emit: jest.fn(),
      emitAsync: jest.fn().mockImplementation(async () => {
        calls.push('emit');
        return [];
      }),
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, // kitchenFireService
      undefined, // shippingTaxService
      undefined, // moduleRef
      undefined, // refundFlowService
      undefined, // autoEntryService
      undefined, // orderSse
      undefined, // orderHistoryService
      undefined, // stockValidator
      undefined, // sellableStockAllocator
      undefined, // paymentGatewayService
      undefined, // shippingCalculatorService
      withholdingFlow,
    );
    return { service, withholdingFlow, emitter, calls };
  };

  const pay = (service: any, amount: number) =>
    service.emitLegPaymentReceivedEvents(1, order, [
      {
        payment: { id: 900, currency: 'COP' },
        leg: { amount, accounting_method: 'Efectivo' },
      },
    ]);

  it('abono del 40 %: persiste y emite la porción prorrateada, persistiendo primero', async () => {
    const { service, withholdingFlow, emitter, calls } = build();

    await pay(service, 47600);

    expect(calls).toEqual(['persist', 'emit']);
    const ctx = withholdingFlow.persistWithholdingLines.mock.calls[0][0];
    expect(ctx).toMatchObject({ order_id: 1, invoice_id: null, role: 'suffered', customer_id: 44 });
    expect(ctx.lines).toEqual([{ ...line, base: 40000, amount: 1000 }]);
    const payload = emitter.emitAsync.mock.calls[0][1];
    expect(payload.withholding_breakdown).toEqual(ctx.lines);
  });

  it('cobro por el total: las líneas pasan intactas (factor 1)', async () => {
    const { service, withholdingFlow, emitter } = build();

    await pay(service, 119000);

    const ctx = withholdingFlow.persistWithholdingLines.mock.calls[0][0];
    expect(ctx.lines).toEqual([line]);
    expect(emitter.emitAsync.mock.calls[0][1].withholding_breakdown).toEqual([line]);
  });

  it('orden ya facturada: no resuelve ni persiste, emite con withholding_breakdown []', async () => {
    const { service, withholdingFlow, emitter } = build();
    const prisma = (service as any).prisma;
    prisma.invoices = { findFirst: jest.fn().mockResolvedValue({ id: 300 }) };
    prisma.withoutScope = () => ({
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    });

    await pay(service, 71400);

    // Mismo criterio que la rama «con factura» de `onPaymentReceived`.
    expect(prisma.invoices.findFirst).toHaveBeenCalledWith({
      where: { order_id: 1, status: { notIn: ['cancelled', 'voided'] } },
      select: { id: true, status: true, accounting_entity_id: true },
    });
    expect(withholdingFlow.resolveSufferedByOperation).not.toHaveBeenCalled();
    expect(withholdingFlow.persistWithholdingLines).not.toHaveBeenCalled();
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
    expect(emitter.emitAsync.mock.calls[0][1].withholding_breakdown).toEqual([]);
  });

  it('orden sin factura: sigue reteniendo (control del corte)', async () => {
    const { service, withholdingFlow } = build();
    const prisma = (service as any).prisma;
    prisma.invoices = { findFirst: jest.fn().mockResolvedValue(null) };
    prisma.withoutScope = () => ({
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    });

    await pay(service, 119000);

    expect(withholdingFlow.persistWithholdingLines).toHaveBeenCalledTimes(1);
  });

  it('si la persistencia falla, emite sin retención y deja log.error', async () => {
    const { service, emitter } = build(() => Promise.reject(new Error('db down')));
    const errorSpy = jest.spyOn((service as any).logger, 'error');

    await pay(service, 119000);

    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
    const payload = emitter.emitAsync.mock.calls[0][1];
    expect(payload.withholding_breakdown ?? []).toEqual([]);
    expect(
      errorSpy.mock.calls.some((call) => String(call[0]).includes('withholding persist failed')),
    ).toBe(true);
  });
});

describe('isManualConfirmationPending — pago pending de confirmación manual (Fase 2 paso 5)', () => {
  const pending = (type: string | null, processing_mode: string | null, state = 'pending') => ({
    state,
    store_payment_method:
      type == null && processing_mode == null
        ? null
        : { system_payment_method: { type, processing_mode } },
  });

  it.each([
    ['bank_transfer', 'ONLINE'],
    ['voucher', 'ONLINE'],
    ['card', 'DIRECT'],
    ['cash', 'DIRECT'],
  ])('pending %s/%s → manual', (type, mode) => {
    expect(isManualConfirmationPending(pending(type, mode) as any)).toBe(true);
  });

  it.each([
    ['wompi pendiente', pending('wompi', 'ONLINE')],
    ['wallet pendiente', pending('wallet', 'DIRECT')],
    ['contra entrega pendiente', pending('cash_on_delivery', 'ON_DELIVERY')],
    ['bank_transfer ya succeeded', pending('bank_transfer', 'ONLINE', 'succeeded')],
    ['pending sin método resoluble (fail-closed)', { state: 'pending', store_payment_method: null }],
    ['pago nulo', null],
  ])('%s → no manual', (_label, payment) => {
    expect(isManualConfirmationPending(payment as any)).toBe(false);
  });
});

describe('OrderFlowService.payOrder — registrar pago online manual (Fase 2 paso 5)', () => {
  const CASH_ID = 1;
  const TRANSFER_ID = 2;
  const GRAND = 100000;
  const RECEIPT_AT = new Date('2026-09-27T10:00:00.000Z');

  const LEG_METHODS = [
    {
      id: CASH_ID,
      display_name: 'Efectivo',
      system_payment_method: {
        type: 'cash',
        processing_mode: 'DIRECT',
        display_name: 'Efectivo',
      },
    },
    {
      id: TRANSFER_ID,
      display_name: 'Transferencia',
      system_payment_method: {
        type: 'bank_transfer',
        processing_mode: 'DIRECT',
        display_name: 'Transferencia',
      },
    },
  ];

  // Marcador `pending` que deja el checkout online (bank_transfer con
  // comprobante), como lo entrega `getOrder` (escalares + método).
  const manualMarker = (overrides: any = {}) => ({
    id: 51,
    state: 'pending',
    amount: GRAND,
    currency: 'COP',
    store_payment_method_id: TRANSFER_ID,
    transaction_id: 'TXN-ONLINE-51',
    gateway_reference: null,
    gateway_response: { payment_type: 'online' },
    receipt_s3_key: 'receipts/51.png',
    receipt_uploaded_at: RECEIPT_AT,
    bank_account_id: 7,
    store_payment_method: {
      system_payment_method: { type: 'bank_transfer', processing_mode: 'ONLINE' },
    },
    ...overrides,
  });

  const buildHarness = (opts?: {
    preClaimState?: string;
    payments?: any[];
    deliveryType?: string;
  }) => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 42 });
    const preClaimState = opts?.preClaimState ?? 'pending_payment';
    const orderPayments = opts?.payments ?? [manualMarker()];
    const deliveryType = opts?.deliveryType ?? 'home_delivery';
    let paySeq = 100;
    let txnSeq = 0;
    const createdPayments: any[] = [];
    const confirmedInPlace: any[] = [];
    const stateUpdates: Array<{ state: string; metadata: unknown }> = [];
    const prismaMock: any = {
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_payment_methods: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
          LEG_METHODS.find((row) => row.id === where?.id) ?? LEG_METHODS[0],
        ),
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          const ids: number[] = where?.id?.in ?? [];
          return LEG_METHODS.filter((row) => ids.includes(row.id));
        }),
      },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const row = { id: ++paySeq, ...data };
          createdPayments.push(row);
          return row;
        }),
        update: jest.fn().mockResolvedValue({}),
        // Guardia de la confirmación en sitio (`id` + `state: 'pending'`) y
        // anulación de marcadores (`id: { in }`).
        updateMany: jest.fn().mockImplementation(async ({ where, data }: any) => {
          if (typeof where?.id === 'number') {
            const marker = orderPayments.find((row) => row.id === where.id);
            if (!marker || marker.state !== where.state) return { count: 0 };
            confirmedInPlace.push({ ...marker, ...data, id: marker.id });
          }
          return { count: 1 };
        }),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
          confirmedInPlace.find((row) => row.id === where?.id) ?? null,
        ),
        // `resolvePaymentReceivedSaleFields`: tramos ya creados del mismo cobro.
        findMany: jest.fn().mockImplementation(async ({ where }: any) =>
          [...confirmedInPlace, ...createdPayments]
            .filter((row) => row.id !== where?.id?.not)
            .map((row) => ({ amount: row.amount })),
        ),
      },
      orders: {
        findUnique: jest.fn().mockResolvedValue({
          subtotal_amount: GRAND,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          shipping_tax_amount: 0,
          tip_amount: 0,
          grand_total: GRAND,
          order_items: [],
        }),
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          if (args?.select?.state) return { state: preClaimState };
          return {
            id: 1,
            state: preClaimState,
            active_financial_split_id: null,
            delivery_type: deliveryType,
            shipping_method_id: 7,
            order_items: [{ products: { product_type: 'product' } }],
            coupon_id: null,
          };
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 1, ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { pos: { allow_anonymous_sales: true } },
        }),
      },
      coupon_uses: { findFirst: jest.fn().mockResolvedValue(null) },
      coupons: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
    };
    prismaMock.$transaction = jest.fn(async (callback: any) => callback(prismaMock));

    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any,
      { assertSessionForSales: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 1,
      state: 'processing',
      order_number: 'ORD-1',
      delivery_type: deliveryType,
      grand_total: GRAND,
      subtotal_amount: GRAND,
      tax_amount: 0,
      currency: 'COP',
      store_id: 4,
      customer_id: 44,
      stores: { organization_id: 1 },
      payments: orderPayments,
    });
    jest
      .spyOn(service as any, 'generateTransactionId')
      .mockImplementation(async () => `TXN-${++txnSeq}`);
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
    jest.spyOn(service as any, 'validateTransition').mockReturnValue(undefined);
    const commitCoupon = jest
      .spyOn(service as any, 'commitCouponUseForOrder')
      .mockResolvedValue(undefined);
    const cashMovement = jest
      .spyOn(service as any, 'recordPayOrderCashMovement')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'computeAndPersistEta').mockResolvedValue(undefined);
    const emitPosSale = jest
      .spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid')
      .mockResolvedValue(undefined);
    const project = jest
      .spyOn(service as any, 'projectPaidOrderToTable')
      .mockResolvedValue(undefined);
    const updateOrderState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: number, next: string, metadata: unknown = {}) => {
        stateUpdates.push({ state: next, metadata });
        return { id: 1, state: next };
      });

    return {
      service,
      prismaMock,
      emitter,
      stateUpdates,
      cashMovement,
      project,
      emitPosSale,
      updateOrderState,
      commitCoupon,
      createdPayments,
      confirmedInPlace,
    };
  };

  // Confirmación en sitio: el primer tramo confirma la MISMA fila pending.
  const expectConfirmedInPlace = (h: any, data: Record<string, unknown>) => {
    expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: 51, state: 'pending' },
      data: expect.objectContaining({ state: 'succeeded', ...data }),
    });
  };
  const expectNoVoidOf51 = (h: any) => {
    const voided = h.prismaMock.payments.updateMany.mock.calls.filter(
      ([args]: any[]) => args?.data?.state === 'cancelled',
    );
    expect(voided).toHaveLength(0);
  };

  it('transferencia pendiente + mismo método → confirma la fila 51 en sitio (cuenta, comprobante, sin crear ni anular)', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
      amount: GRAND,
      payment_reference: 'REF-99',
    });

    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expectConfirmedInPlace(h, {
      store_payment_method_id: TRANSFER_ID,
      amount: GRAND,
      bank_account_id: 7,
      transaction_id: 'TXN-ONLINE-51',
      gateway_reference: 'REF-99',
      gateway_response: expect.objectContaining({
        payment_type: 'direct',
        change: 0,
        metadata: expect.objectContaining({
          payment_origin: 'manual_confirmation',
          confirmed_in_place: true,
          original_pending_payment_ids: [51],
          original_store_payment_method_id: TRANSFER_ID,
          receipt_s3_key: 'receipts/51.png',
          receipt_uploaded_at: RECEIPT_AT,
          bank_account_id: 7,
        }),
      }),
    });
    // El comprobante vive en las columnas de la fila: no se tocan.
    const data = h.prismaMock.payments.updateMany.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('receipt_s3_key');
    expect(data).not.toHaveProperty('receipt_uploaded_at');
    expectNoVoidOf51(h);
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1,
      'processing',
      expect.objectContaining({ total_paid: GRAND, remaining_balance: 0 }),
      expect.anything(),
    );
    expect(h.cashMovement).toHaveBeenCalledTimes(1);
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, GRAND, 'bank_transfer', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(h.emitter.emitAsync).toHaveBeenCalledTimes(1);
    expect(h.emitter.emitAsync).toHaveBeenCalledWith(
      'payment.received',
      expect.objectContaining({ payment_id: 51 }),
    );
    expect(result.payment).toEqual({ transaction_id: 'TXN-ONLINE-51', change: 0 });
  });

  it('manual pendiente + cajero cambia a efectivo → la misma fila 51 cambia de método (sin la cuenta online), una sola fila', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, {
      store_payment_method_id: CASH_ID,
      payment_type: PaymentType.DIRECT,
      amount: GRAND,
    });

    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expectConfirmedInPlace(h, {
      store_payment_method_id: CASH_ID,
      amount: GRAND,
      bank_account_id: null,
    });
    expectNoVoidOf51(h);
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, GRAND, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(h.emitter.emitAsync).toHaveBeenCalledWith(
      'payment.received',
      expect.objectContaining({ payment_id: 51 }),
    );
    expect(result.payment).toEqual({ transaction_id: 'TXN-ONLINE-51', change: 0 });
  });

  it('manual pendiente sin amount → confirma en sitio por el saldo', async () => {
    const h = buildHarness();

    await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
    });

    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expectConfirmedInPlace(h, { amount: GRAND });
    expectNoVoidOf51(h);
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1,
      'processing',
      expect.objectContaining({ total_paid: GRAND, remaining_balance: 0 }),
      expect.anything(),
    );
  });

  it('parcial → la fila 51 queda succeeded por el parcial, la orden permanece pending_payment con saldo', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
      amount: 60000,
    });

    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expectConfirmedInPlace(h, { amount: 60000 });
    expectNoVoidOf51(h);
    // Saldos por columna directa, SIN transición de estado.
    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 60000, remaining_balance: 40000 }),
    });
    expect(h.updateOrderState).not.toHaveBeenCalled();
    // El claim `processing` vuelve a `pending_payment`.
    expect(h.prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: 'processing' }),
        data: expect.objectContaining({ state: 'pending_payment' }),
      }),
    );
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, 60000, 'bank_transfer', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(h.emitter.emitAsync).toHaveBeenCalledWith(
      'payment.received',
      expect.objectContaining({ payment_id: 51 }),
    );
    expect(h.emitPosSale).not.toHaveBeenCalled();
    expect(h.project).not.toHaveBeenCalled();
    expect(h.commitCoupon).not.toHaveBeenCalled();
    expect(result.payment).toEqual({ transaction_id: 'TXN-ONLINE-51', change: 0 });
  });

  it('multitramo → el primer tramo confirma la fila 51, el segundo se crea', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, {
      store_payment_method_id: TRANSFER_ID,
      payment_type: PaymentType.DIRECT,
      amount: 60000,
      payments: [
        { store_payment_method_id: TRANSFER_ID, amount: 40000, payment_reference: 'TRX-P' },
        { store_payment_method_id: CASH_ID, amount: 20000, amount_received: 25000 },
      ],
    });

    expectConfirmedInPlace(h, {
      store_payment_method_id: TRANSFER_ID,
      amount: 40000,
      gateway_reference: 'TRX-P',
    });
    expectNoVoidOf51(h);
    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_payment_method_id: CASH_ID,
          amount: 20000,
          state: 'succeeded',
        }),
      }),
    );
    expect(result.payment).toEqual({ transaction_id: 'TXN-ONLINE-51', change: 5000 });
    expect(result.payments).toHaveLength(2);
    expect(result.payments[0]).toEqual(expect.objectContaining({ id: 51 }));
    expect(h.cashMovement).toHaveBeenCalledTimes(2);
    expect(h.cashMovement).toHaveBeenNthCalledWith(1, 4, 1, 40000, 'bank_transfer', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(h.cashMovement).toHaveBeenNthCalledWith(2, 4, 1, 20000, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    const received = h.emitter.emitAsync.mock.calls
      .filter(([name]: any[]) => name === 'payment.received')
      .map(([, payload]: any[]) => payload.payment_id);
    expect(received).toEqual([51, 101]);
    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 60000, remaining_balance: 40000 }),
    });
    expect(h.updateOrderState).not.toHaveBeenCalled();
  });

  it('fila manual ya no pending (carrera) → rechaza sin crear pagos', async () => {
    const h = buildHarness();
    h.prismaMock.payments.updateMany.mockImplementation(async () => ({ count: 0 }));

    const error: any = await h.service
      .payOrder(1, {
        store_payment_method_id: TRANSFER_ID,
        payment_type: PaymentType.DIRECT,
        amount: GRAND,
      })
      .catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getResponse()).toMatchObject({
      details: { stage: 'manual_payment_not_pending', payment_id: 51 },
    });
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.cashMovement).not.toHaveBeenCalled();
    expect(h.emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('contra entrega pendiente → conserva anular + crear (no confirma en sitio)', async () => {
    const h = buildHarness({
      payments: [
        {
          id: 53,
          state: 'pending',
          amount: GRAND,
          store_payment_method_id: 9,
          transaction_id: 'TXN-COD-53',
          store_payment_method: {
            system_payment_method: { type: 'cash', processing_mode: 'ON_DELIVERY' },
          },
        },
      ],
    });

    await h.service.payOrder(1, {
      store_payment_method_id: CASH_ID,
      payment_type: PaymentType.DIRECT,
    });

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          state: 'succeeded',
          gateway_response: expect.objectContaining({
            metadata: expect.objectContaining({
              payment_origin: 'cash_on_delivery',
              original_pending_payment_ids: [53],
            }),
          }),
        }),
      }),
    );
    expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [53] }, state: 'pending' },
      data: expect.objectContaining({ state: 'cancelled' }),
    });
    expect(h.prismaMock.payments.findFirst).not.toHaveBeenCalled();
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, GRAND, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
  });

  it('WhatsApp/contra entrega en pending_payment con remaining_balance > 0 → el parcial se respeta', async () => {
    const h = buildHarness({ payments: [] });
    (h.service as any).getOrder.mockResolvedValue({
      id: 1,
      state: 'processing',
      order_number: 'ORD-1',
      delivery_type: 'home_delivery',
      grand_total: GRAND,
      subtotal_amount: GRAND,
      tax_amount: 0,
      remaining_balance: GRAND,
      currency: 'COP',
      store_id: 4,
      customer_id: 44,
      stores: { organization_id: 1 },
      payments: [],
    });

    await h.service.payOrder(1, {
      store_payment_method_id: CASH_ID,
      payment_type: PaymentType.DIRECT,
      amount: 30000,
    });

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 30000, state: 'succeeded' }),
      }),
    );
    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 30000, remaining_balance: 70000 }),
    });
    expect(h.updateOrderState).not.toHaveBeenCalled();
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, 30000, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
  });

  it('finish bloqueado tras confirmar en sitio → la fila 51 vuelve a pending intacta (no se anula)', async () => {
    const h = buildHarness({ deliveryType: 'direct_delivery' });
    h.updateOrderState.mockImplementation(async () => {
      throw new VendixHttpException(ErrorCodes.INV_STOCK_002);
    });

    const error: any = await h.service
      .payOrder(1, {
        store_payment_method_id: TRANSFER_ID,
        payment_type: PaymentType.DIRECT,
        amount: GRAND,
      })
      .catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(h.prismaMock.payments.update).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.payments.update).toHaveBeenCalledWith({
      where: { id: 51 },
      data: expect.objectContaining({
        state: 'pending',
        store_payment_method_id: TRANSFER_ID,
        bank_account_id: 7,
        amount: GRAND,
        transaction_id: 'TXN-ONLINE-51',
        gateway_response: { payment_type: 'online' },
      }),
    });
    expect(h.cashMovement).not.toHaveBeenCalled();
    expect(h.emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('segundo parcial (marcador ya anulado) → sigue siendo carril por pending_payment + abonos', async () => {
    const h = buildHarness({
      payments: [
        {
          id: 60,
          state: 'succeeded',
          amount: 60000,
          store_payment_method: {
            system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
          },
        },
      ],
    });

    await h.service.payOrder(1, {
      store_payment_method_id: CASH_ID,
      payment_type: PaymentType.DIRECT,
      amount: 20000,
    });

    expect(h.prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(h.prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ total_paid: 80000, remaining_balance: 20000 }),
    });
    expect(h.updateOrderState).not.toHaveBeenCalled();
    // Sin marcadores pendientes no hay nada que anular.
    expect(h.prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('efectivo de más → change correcto y movimiento neto de vuelto', async () => {
    const h = buildHarness();

    const result: any = await h.service.payOrder(1, {
      store_payment_method_id: CASH_ID,
      payment_type: PaymentType.DIRECT,
      amount: GRAND,
      amount_received: 120000,
    });

    expect(result.payment).toEqual({ transaction_id: 'TXN-ONLINE-51', change: 20000 });
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.updateMany).toHaveBeenCalledWith({
      where: { id: 51, state: 'pending' },
      data: expect.objectContaining({
        amount: GRAND,
        gateway_response: expect.objectContaining({
          change: 20000,
          metadata: expect.objectContaining({ amount_received: 120000 }),
        }),
      }),
    });
    // En caja entra lo cobrado (100000), no lo recibido (120000).
    expect(h.cashMovement).toHaveBeenCalledWith(4, 1, GRAND, 'cash', undefined, h.prismaMock, undefined, 'DIRECT', undefined);
    expect(h.updateOrderState).toHaveBeenCalledWith(
      1,
      'processing',
      expect.objectContaining({ total_paid: GRAND, remaining_balance: 0 }),
      expect.anything(),
    );
  });

  it('wompi pendiente → sigue digital_payment_pending (el carril manual no lo toca)', async () => {
    const h = buildHarness({
      payments: [
        {
          id: 52,
          state: 'pending',
          amount: GRAND,
          store_payment_method: {
            system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' },
          },
        },
      ],
    });

    const error: any = await h.service
      .payOrder(1, {
        store_payment_method_id: CASH_ID,
        payment_type: PaymentType.DIRECT,
      })
      .catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_FLOW_PAYMENT_FAILED_001');
    expect(error.getResponse()).toMatchObject({
      details: { stage: 'digital_payment_pending', order_id: 1, payment_id: 52 },
    });
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('amount mayor al saldo → PAY_INVALID_AMOUNT_001 sin crear pagos', async () => {
    const h = buildHarness();

    const error: any = await h.service
      .payOrder(1, {
        store_payment_method_id: TRANSFER_ID,
        payment_type: PaymentType.DIRECT,
        amount: 120000,
      })
      .catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAY_INVALID_AMOUNT_001');
    expect(error.getStatus()).toBe(400);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.prismaMock.payments.updateMany).not.toHaveBeenCalled();
  });

  it('parcial fuera de pending_payment → PAY_PARTIAL_NOT_ALLOWED_001', async () => {
    const h = buildHarness({ preClaimState: 'shipped' });

    const error: any = await h.service
      .payOrder(1, {
        store_payment_method_id: CASH_ID,
        payment_type: PaymentType.DIRECT,
        amount: 60000,
      })
      .catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAY_PARTIAL_NOT_ALLOWED_001');
    expect(error.getStatus()).toBe(400);
    expect(h.prismaMock.payments.create).not.toHaveBeenCalled();
    expect(h.updateOrderState).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.confirmPayment — rechaza al personal sobre pago manual (Fase 2 paso 6)', () => {
  const ORDER_ID = 9001;
  let service: OrderFlowService;
  let prismaMock: PrismaMock;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  // Harness espejo del bloque B8: `getOrder` mockeado, claim y escrituras de
  // balance resueltas; solo cambia el método del pago pendiente (manual).
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });

    prismaMock = createPrismaMock({
      orders: ['update', 'updateMany', 'findFirst', 'findUnique'],
      payments: ['update', 'updateMany', 'findMany'],
      store_payment_methods: ['findFirst'],
      order_items: ['findMany'],
    });
    prismaMock.refunds = { findMany: jest.fn().mockResolvedValue([]) } as any;
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'pending_payment' }]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, state: 'processing' });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, state: 'processing', payments: [] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.orders.findUnique.mockResolvedValue({
      subtotal_amount: 50,
      discount_amount: 0,
      tax_amount: 9.5,
      shipping_cost: 0,
      shipping_tax_amount: 0,
      tip_amount: 0,
      grand_total: 59.5,
      shipping_tax_type: null,
      shipping_tax_rate: null,
      order_items: [],
    });
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.store_payment_methods.findFirst.mockResolvedValue({
      display_name: 'Transferencia',
      system_payment_method: { display_name: 'Transferencia' },
    });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.updateMany.mockResolvedValue({ count: 1 });

    emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };

    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      emitter as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined,
    );
    jest.spyOn(service as any, 'commitCouponUseForOrder').mockResolvedValue(undefined);
  });

  const manualPendingOrder = () => {
    const grandTotal = new Prisma.Decimal('59.50');
    return buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      payments: [{
        ...buildPayment({ id: 5010, state: 'pending', amount: grandTotal }),
        store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'ONLINE' } },
      }],
    });
  };

  it('personal + pago manual pendiente → 409 ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001, sin voltear el pago', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(manualPendingOrder());

    const error: any = await service.confirmPayment(ORDER_ID).catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001');
    expect(error.getStatus()).toBe(409);
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  // QUI-1360 — mesa a crédito de 100.000: 40.000 abonados en Cuentas por cobrar,
  // 60.000 pedidos por transferencia que nadie recibió y 60.000 pagados por Wompi.
  describe('la pasarela saldó la cuenta y queda otro pago pedido sin recibir', () => {
    const paidOnline = (order: Record<string, any>, extraPending: Record<string, any> = {}) => buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: new Prisma.Decimal('100000'),
      remaining_balance: new Prisma.Decimal('0'),
      payments: [
        {
          ...buildPayment({ id: 5010, state: 'pending', amount: new Prisma.Decimal('60000') }),
          store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'ONLINE' } },
          ...extraPending,
        },
        buildPayment({ id: 5011, state: 'succeeded', amount: new Prisma.Decimal(order.payment_form === '2' ? '60000' : '100000') }),
      ],
      ...order,
    });

    /** `payments` y la orden viven en memoria: el saldo se calcula con lo que quede escrito. */
    const run = async (order: any) => {
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
      const project = jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);
      prismaMock.payments.updateMany.mockImplementation(async ({ where, data }: any) => {
        const row = order.payments.find((payment: any) => payment.id === where.id && payment.state === where.state);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      });
      prismaMock.payments.findMany.mockImplementation(async () =>
        order.payments.filter((payment: any) => payment.state === 'succeeded'));
      prismaMock.orders.findUnique.mockImplementation(async () => ({ ...order }));
      prismaMock.orders.update.mockImplementation(async ({ data }: any) => Object.assign(order, data));
      prismaMock.orders.updateMany.mockImplementation(async ({ data }: any) => {
        Object.assign(order, data);
        return { count: 1 };
      });
      (prismaMock as any).ar_payments = { findMany: jest.fn().mockResolvedValue([{ amount: 40000 }]) };
      (prismaMock as any).order_installments = { findMany: jest.fn().mockResolvedValue([]) };
      const result: any = await service.confirmPayment(ORDER_ID, { source: 'webhook' });
      return { result, project };
    };
    const transfer = (order: any) => order.payments.find((payment: any) => payment.id === 5010);

    it('a crédito: la orden queda con 100.000 pagados y la transferencia sigue sin recibirse', async () => {
      const order: any = paidOnline({ payment_form: '2', total_paid: new Prisma.Decimal('100000') });
      const { result, project } = await run(order);
      expect(transfer(order).state).toBe('pending');
      expect(order).toMatchObject({ state: 'processing', total_paid: 100000, remaining_balance: 0 });
      expect(result.payment_confirmation_applied).toBe(true);
      // La mesa se da por pagada con el pago de Wompi; ahí se anulan los pedidos.
      expect(project).toHaveBeenCalledWith(ORDER_ID, 5011, true);
    });

    it('a crédito: el pago en línea que otro comensal dejó abierto no la detiene', async () => {
      const order: any = paidOnline({ payment_form: '2', total_paid: new Prisma.Decimal('100000') }, {
        gateway_response: { payment_type: 'online' },
        store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
      });
      await run(order);
      expect(transfer(order).state).toBe('pending');
      expect(order).toMatchObject({ state: 'processing', total_paid: 100000, remaining_balance: 0 });
    });

    it('de contado: tampoco recibe la transferencia', async () => {
      const order: any = paidOnline({ payment_form: '1', total_paid: new Prisma.Decimal('100000') });
      await run(order);
      expect(transfer(order).state).toBe('pending');
      expect(order).toMatchObject({ state: 'processing', total_paid: 100000, remaining_balance: 0 });
    });
  });

  // Incidente orden 9117: pending_payment, 0 pagos, "Confirmar Pago" la movía a
  // processing sin asentar dinero.
  const unpaidOrder = (overrides: Record<string, unknown> = {}) => {
    const grandTotal = new Prisma.Decimal('66000');
    return buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      payments: [],
      ...overrides,
    });
  };

  it('personal + sin pago pending y saldo abierto → 409 ORD_CONFIRM_PAYMENT_NO_PAYMENT_001, sin escribir', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(unpaidOrder());

    const error: any = await service.confirmPayment(ORDER_ID).catch((failure: any) => failure);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('ORD_CONFIRM_PAYMENT_NO_PAYMENT_001');
    expect(error.getStatus()).toBe(409);
    expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('personal + pago succeeded parcial y sin pending → mismo 409', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(unpaidOrder({
      payments: [buildPayment({ id: 5011, state: 'succeeded', amount: new Prisma.Decimal('1000') })],
    }));

    const error: any = await service.confirmPayment(ORDER_ID).catch((failure: any) => failure);

    expect(error.errorCode).toBe('ORD_CONFIRM_PAYMENT_NO_PAYMENT_001');
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  it('personal + orden ya saldada (succeeded = total) → confirma y pasa a processing', async () => {
    const paid = unpaidOrder({
      payments: [buildPayment({ id: 5012, state: 'succeeded', amount: new Prisma.Decimal('66000') })],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(paid);

    const result: any = await service.confirmPayment(ORDER_ID);

    // Avanza la orden, pero no recibió dinero: el ticket ya salió al cobrarla («Addi me la pagó»).
    expect(result).toMatchObject({ payment_confirmation_applied: true, payment_collected: false });
    const claim = prismaMock.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.state === 'processing',
    );
    expect(claim).toBeDefined();
  });

  it('personal + venta a crédito (payment_form 2) sin pagos → no se bloquea', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(unpaidOrder({ payment_form: '2' }));

    const result: any = await service.confirmPayment(ORDER_ID);

    expect(result.payment_confirmation_applied).toBe(true);
  });

  it('webhook + sin pago pending → no aplica la puerta de pago', async () => {
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(unpaidOrder());

    const result: any = await service.confirmPayment(ORDER_ID, { source: 'webhook' });

    expect(result.payment_confirmation_applied).toBe(true);
  });
});

/**
 * Guard único de saldo (docs/plans/cierre-caja-impuestos-cod-plan.md paso 4):
 * `updateOrderState('finished')` rechaza con ORD_FINISH_UNPAID_BALANCE_001
 * cuando queda saldo por cobrar (salvo crédito, `payment_form === '2'`).
 */
describe('OrderFlowService — ORD_FINISH_UNPAID_BALANCE_001 (guard único de saldo)', () => {
  const CODE = 'ORD_FINISH_UNPAID_BALANCE_001';

  const codPending = {
    state: 'delivered',
    store_id: 4,
    order_number: 'ORD-1',
    grand_total: 100,
    remaining_balance: 100,
    payment_form: '1',
    payments: [{ state: 'pending', amount: 100 }],
    stores: { organization_id: 1 },
  };

  const build = (previous: any, orderOverrides: any = {}) => {
    const emit = jest.fn();
    const prisma: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findUnique: jest.fn().mockResolvedValue(previous),
        findMany: jest.fn(),
      },
    };
    prisma.$transaction = jest.fn().mockResolvedValue({
      updated_order: { id: 1, store_id: 4, stores: { organization_id: 1 }, ...orderOverrides },
      commit: { totalCost: 0 },
    });
    const service = new OrderFlowService(
      prisma, { emit } as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'findLineAwaitingKitchenDelivery').mockResolvedValue(null);
    return { service, prisma };
  };

  it('(a) forceOrderState/PATCH a finished con COD pendiente → ORD_FINISH_UNPAID_BALANCE_001', async () => {
    const { service, prisma } = build(codPending);
    await expect(
      (service as any).updateOrderState(1, 'finished', {}, { source: 'forced' }),
    ).rejects.toMatchObject({
      errorCode: CODE,
      response: expect.objectContaining({
        details: { order_id: 1, remaining_balance: 100 },
      }),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('(a2) legacy: remaining_balance 0 por default y pago pending → usa grand_total', async () => {
    const { service } = build({ ...codPending, remaining_balance: 0 });
    await expect((service as any).updateOrderState(1, 'finished', {})).rejects.toMatchObject({
      errorCode: CODE,
    });
  });

  it('(a3) sin ningún pago → bloquea', async () => {
    const { service } = build({ ...codPending, payments: [], remaining_balance: 0 });
    await expect((service as any).updateOrderState(1, 'finished', {})).rejects.toMatchObject({
      errorCode: CODE,
    });
  });

  it('(b) confirmDelivery con saldo → mismo error (propaga desde updateOrderState)', async () => {
    const { service } = build(codPending);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({ id: 1, state: 'delivered' });
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
    (service as any).prisma.kitchen_ticket_items = { findMany: jest.fn().mockResolvedValue([]) };
    (service as any).prisma.order_items = { findMany: jest.fn().mockResolvedValue([]) };
    await expect(service.confirmDelivery(1)).rejects.toMatchObject({ errorCode: CODE });
  });

  it('(c) venta a crédito con saldo → finaliza', async () => {
    const { service, prisma } = build({ ...codPending, payment_form: '2', payments: [] });
    await expect((service as any).updateOrderState(1, 'finished', {})).resolves.toBeDefined();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('(d) orden pagada → finaliza', async () => {
    const { service, prisma } = build({
      ...codPending,
      remaining_balance: 0,
      payments: [{ state: 'succeeded', amount: 100 }],
    });
    await expect((service as any).updateOrderState(1, 'finished', {})).resolves.toBeDefined();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('(d2) orden con total 0 (cupón 100 %) → finaliza', async () => {
    const { service } = build({ ...codPending, grand_total: 0, remaining_balance: 0, payments: [] });
    await expect((service as any).updateOrderState(1, 'finished', {})).resolves.toBeDefined();
  });

  it('(f) payOrder rama finished/COD: saldo liquidado en la MISMA escritura (metadata) → no dispara el guard', async () => {
    const { service, prisma } = build(codPending);
    // Mismo payload que `settledBalanceMetadata` de payOrder.
    await expect(
      (service as any).updateOrderState(
        1,
        'finished',
        { paid_at: new Date(), finished_at: new Date(), total_paid: 100, remaining_balance: 0 },
        { historyFromState: 'finished' },
      ),
    ).resolves.toBeDefined();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('(g) venta POS directa (pago succeeded creado antes + metadata saldo 0) paga y finaliza', async () => {
    const { service, prisma } = build({
      ...codPending,
      state: 'processing',
      remaining_balance: 0,
      payments: [{ state: 'succeeded', amount: 100 }],
    });
    await expect(
      (service as any).updateOrderState(1, 'finished', {
        paid_at: new Date(),
        finished_at: new Date(),
        total_paid: 100,
        remaining_balance: 0,
      }),
    ).resolves.toBeDefined();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  describe('(e) autoFinishDeliveredOrders', () => {
    it('omite la orden con saldo sin lanzar y finaliza la pagada', async () => {
      const { service, prisma } = build(codPending);
      prisma.orders.findMany = jest
        .fn()
        .mockResolvedValueOnce([{ id: 1 }, { id: 2 }]) // pase 1
        .mockResolvedValueOnce([]) // pase 2
        .mockResolvedValueOnce([
          { id: 1, grand_total: 100, remaining_balance: 100, payment_form: '1', payments: [{ state: 'pending', amount: 100 }] },
          { id: 2, grand_total: 50, remaining_balance: 0, payment_form: '1', payments: [{ state: 'succeeded', amount: 50 }] },
        ]);
      jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
      const update = jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({});
      await expect(service.autoFinishDeliveredOrders()).resolves.toBe(1);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(2, 'finished', expect.anything(), { source: 'job' });
    });

    it('QUI-1012: el pase de restaurante (4h) no cierra un pedido programado activo hasta 4h después de su franja', async () => {
      const { service, prisma } = build(codPending);
      prisma.orders.findMany = jest.fn().mockResolvedValue([]);
      const before = Date.now();
      await service.autoFinishDeliveredOrders();
      const restaurantPass = (prisma.orders.findMany as jest.Mock).mock.calls[1][0];
      // Domicilio en proceso sigue excluido (no regresión).
      expect(restaurantPass.where.NOT).toEqual([
        { delivery_type: 'home_delivery', state: 'processing' },
        {
          state: 'processing',
          fulfillment_schedule: {
            is: {
              status: { notIn: ['delivered', 'cancelled', 'no_show'] },
              scheduled_end: { gt: expect.any(Date) },
            },
          },
        },
      ]);
      // Una franja que ya empezó (o terminó hace menos de 4h) sigue abierta:
      // el corte es fin de franja + 4h, no el inicio.
      const cutoff = restaurantPass.where.NOT[1].fulfillment_schedule.is.scheduled_end.gt as Date;
      expect(cutoff).toEqual(restaurantPass.where.updated_at.lte);
      expect(before - cutoff.getTime()).toBeGreaterThanOrEqual(4 * 3600 * 1000 - 1000);
    });
  });
});

describe('getAvailableActions / canConfirmDelivery — saldo pendiente', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { canConfirmDelivery, getUnpaidBalanceForFinish } = require('./order-action-policy.util');

  it('COD delivered con saldo → confirm_delivery deshabilitado con el código', () => {
    const snap = {
      state: 'delivered',
      grand_total: 100,
      remaining_balance: 100,
      payment_form: '1',
      payments: [{ state: 'pending', amount: 100 }],
    };
    expect(canConfirmDelivery(snap)).toEqual({
      enabled: false,
      reason: 'ORD_FINISH_UNPAID_BALANCE_001',
    });
  });

  it('crédito y pagada siguen habilitadas; snapshot sin grand_total es permisivo', () => {
    expect(
      canConfirmDelivery({ state: 'delivered', grand_total: 100, remaining_balance: 100, payment_form: '2', payments: [] }),
    ).toEqual({ enabled: true });
    expect(
      canConfirmDelivery({
        state: 'delivered', grand_total: 100, remaining_balance: 0,
        payments: [{ state: 'succeeded', amount: 100 }],
      }),
    ).toEqual({ enabled: true });
    expect(canConfirmDelivery({ state: 'delivered' })).toEqual({ enabled: true });
  });

  it('el saldo resultante (override) manda sobre el previo', () => {
    const order = { grand_total: 100, remaining_balance: 100, payment_form: '1', payments: [] as any[] };
    expect(getUnpaidBalanceForFinish(order)).toBe(100);
    expect(getUnpaidBalanceForFinish(order, 0)).toBe(0);
  });

  it('QUI-1360: lo devuelto antes de entregar no paga lo que falta', () => {
    const order = (second: string, remaining_balance: number, cancelled_at: Date | null = new Date()) => ({
      state: 'delivered', payment_form: '1', grand_total: 50000, remaining_balance,
      payments: [
        { state: 'partially_refunded', amount: 60000, withheld_amount: 0 },
        { state: second, amount: 40000, withheld_amount: 0 },
      ],
      refunds: [{
        state: 'completed', amount: 50000,
        refund_items: [{ refund_amount: 50000, tax_amount: 0, order_items: { cancelled_at } }],
      }],
    });
    // Anulado el cobro de 40.000 quedan 10.000 en la tienda y se deben 40.000.
    expect(getUnpaidBalanceForFinish(order('cancelled', 40000))).toBe(40000);
    expect(canConfirmDelivery(order('cancelled', 40000))).toEqual({
      enabled: false,
      reason: 'ORD_FINISH_UNPAID_BALANCE_001',
    });
    // Con los dos cobros vigentes está saldada, aunque el saldo guardado diga otra cosa.
    expect(getUnpaidBalanceForFinish(order('succeeded', 40000))).toBe(0);
    // Productos ya entregados: el total no bajó y la regla no cambia.
    expect(getUnpaidBalanceForFinish(order('cancelled', 40000, null))).toBe(0);
  });
});

describe('OrderFlowService.finishCashSessionOrders — lote atómico de cierre', () => {
  const version = '2026-10-07T12:00:00.000Z';
  const selection = (ids: number[]) => ids.map((id) => {
    const fingerprint = createHash('sha256')
      .update(`${id}:created:0.00:${version}`).digest('hex');
    return { id, version, fingerprint };
  });
  const selectionHash = (items: Array<{ id: number; fingerprint: string }>) =>
    createHash('sha256')
      .update(`8:${items.map((item) => `${item.id}:${item.fingerprint}`).sort().join('|')}`)
      .digest('hex');

  const harness = (count = 2, failOnStockCall?: number) => {
    let committed = false;
    const committedStates = new Map<number, string>();
    const pendingStates = new Map<number, string>();
    let stockCalls = 0;
    const events: string[] = [];
    const rows = Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      store_id: 4,
      origin_cash_session_id: 8,
      order_number: `ORD-${index + 1}`,
      state: 'created',
      remaining_balance: 0,
      grand_total: 0,
      payment_form: '1',
      updated_at: new Date(version),
      shipping_method_id: null,
      stores: { organization_id: 3, industries: [] },
      payments: [],
      order_items: [],
    }));
    const tx: any = {
      $queryRaw: jest.fn(async () => [{ id: 8 }]),
      orders: {
        findMany: jest.fn(async () => rows),
        update: jest.fn(async ({ where, data }: any) => {
          pendingStates.set(where.id, data.state);
          return { ...rows[where.id - 1], ...data };
        }),
      },
    };
    const prisma: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (callback: (tx: any) => Promise<unknown>) => {
        const result = await callback(tx);
        for (const [id, state] of pendingStates) committedStates.set(id, state);
        committed = true;
        return result;
      }),
    };
    const emitter: any = {
      emit: jest.fn((name: string) => {
        expect(committed).toBe(true);
        events.push(name);
      }),
    };
    const stock: any = {
      commitOrderDelivery: jest.fn(async (_id: number, opts: any) => {
        stockCalls += 1;
        if (stockCalls === failOnStockCall) throw new Error('stock commit failed');
        opts.afterCommit.push(() => events.push('stock.updated'));
        return { totalCost: 10 };
      }),
    };
    const history: any = { record: jest.fn(async () => null) };
    const service = new OrderFlowService(
      prisma, emitter, {} as any, {} as any, {} as any, {} as any, {} as any,
      stock, {} as any, undefined, undefined, undefined, undefined, undefined,
      undefined, history,
    );
    return { service, prisma, tx, stock, history, emitter, events, committedStates, pendingStates, rows };
  };

  it('revierte el lote completo cuando falla el commit de inventario de la segunda orden', async () => {
    const h = harness(2, 2);
    const items = selection([1, 2]);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toThrow('stock commit failed');
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.pendingStates).toEqual(new Map([[1, 'finished']]));
    expect(h.committedStates.size).toBe(0);
    expect(h.emitter.emit).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });

  it('rechaza una orden que no pertenece a la sesión y no cambia ninguna', async () => {
    const h = harness(1);
    const items = selection([1, 2]);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toBeInstanceOf(VendixHttpException);
    expect(h.stock.commitOrderDelivery).not.toHaveBeenCalled();
    expect(h.pendingStates.size).toBe(0);
  });

  it('rechaza una versión/fingerprint por orden obsoleta antes de cualquier mutación', async () => {
    const h = harness(2);
    const items = selection([1, 2]);
    items[0].fingerprint = 'f'.repeat(64);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toBeInstanceOf(VendixHttpException);
    expect(h.stock.commitOrderDelivery).not.toHaveBeenCalled();
    expect(h.pendingStates.size).toBe(0);
  });

  it('publica eventos sólo después del commit exitoso y permite reintento idempotente', async () => {
    const h = harness(2);
    const items = selection([1, 2]);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).resolves.toMatchObject({ finished: 2, idempotent: false });
    expect(h.emitter.emit).toHaveBeenCalledTimes(4);
    expect(h.events).toContain('stock.updated');
    expect(h.history.record).toHaveBeenCalledTimes(2);
    h.rows.forEach((row: any) => { row.state = 'finished'; });
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).resolves.toMatchObject({ finished: 0, idempotent: true });
    expect(h.stock.commitOrderDelivery).toHaveBeenCalledTimes(2);
    expect(h.history.record).toHaveBeenCalledTimes(2);
    expect(h.emitter.emit).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['con dinero por devolver', {
      payments: [{ state: 'succeeded', amount: 8000, gateway_response: { overpaid_amount: 8000 } }],
    }],
    ['a crédito', { payment_form: '2' }],
  ])('QUI-1311: no finaliza una orden sin ítems activos %s, ni el resto del lote', async (_name, over) => {
    const h = harness(2);
    Object.assign(h.rows[1], { order_items: [{ quantity: 1, refunded_qty: null, cancelled_at: new Date() }], ...over });
    const items = selection([1, 2]);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: selectionHash(items), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_NO_ITEMS_001' });
    const include = h.tx.orders.findMany.mock.calls[0][0].include;
    expect(include.payments.select.gateway_response).toBe(true);
    expect(h.stock.commitOrderDelivery).not.toHaveBeenCalled();
    expect(h.pendingStates.size).toBe(0);
  });

  it('rechaza lote vacío, mayor a 100 y fingerprint de selección manipulado', async () => {
    const h = harness();
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: [], expectedFingerprint: 'x',
      reason: 'Cierre de caja', actorId: 9,
    })).rejects.toBeInstanceOf(BadRequestException);
    const tooMany = selection(Array.from({ length: 101 }, (_, index) => index + 1));
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: tooMany,
      expectedFingerprint: selectionHash(tooMany), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toBeInstanceOf(BadRequestException);
    const items = selection([1, 2]);
    await expect(h.service.finishCashSessionOrders({
      storeId: 4, sessionId: 8, selected: items,
      expectedFingerprint: '0'.repeat(64), reason: 'Cierre de caja', actorId: 9,
    })).rejects.toBeInstanceOf(VendixHttpException);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.updateItemNotes — nota por ítem en cualquier orden', () => {
  const ORDER_ID = 1017;
  const ITEM_ID = 501;

  const build = (opts: {
    item?: Record<string, unknown> | null;
    pendingTickets?: number[];
  }) => {
    const txMock: any = {
      order_items: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      kitchen_ticket_items: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            (opts.pendingTickets ?? []).map((id) => ({ kitchen_ticket_id: id })),
          ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.item === undefined
              ? { id: ITEM_ID, cancelled_at: null }
              : opts.item,
          ),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const kitchenFireService = {
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      kitchenFireService as any,
    );
    return { service, prismaMock, txMock, kitchenFireService };
  };

  it('happy path: trims, persists, copies to pending KDS rows and emits once per distinct ticket', async () => {
    const { service, prismaMock, txMock, kitchenFireService } = build({
      pendingTickets: [77, 77, 78],
    });

    const result = await service.updateItemNotes(ORDER_ID, ITEM_ID, '  sin cebolla  ');

    expect(result).toEqual({ id: ITEM_ID, notes: 'sin cebolla' });
    expect(prismaMock.order_items.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ITEM_ID, order_id: ORDER_ID } }),
    );
    expect(txMock.order_items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ITEM_ID, order_id: ORDER_ID },
        data: expect.objectContaining({ notes: 'sin cebolla' }),
      }),
    );
    expect(txMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
      where: { order_item_id: ITEM_ID, status: 'pending' },
      data: { notes: 'sin cebolla' },
    });
    expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledTimes(2);
    expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(77);
    expect(kitchenFireService.emitTicketUpdatedEvent).toHaveBeenCalledWith(78);
  });

  it('empty string clears the note and does not emit when no pending ticket exists', async () => {
    const { service, kitchenFireService } = build({});
    const result = await service.updateItemNotes(ORDER_ID, ITEM_ID, '');
    expect(result).toEqual({ id: ITEM_ID, notes: null });
    expect(kitchenFireService.emitTicketUpdatedEvent).not.toHaveBeenCalled();
  });

  describe('QUI-1152 — the schedule the POS saved in the note survives an edit', () => {
    const marker = '[BOOKING:{"date":"2026-12-12","start_time":"09:00","provider_name":"Ana","pax_adults":4}]';

    it('editing the text replaces only the person text and keeps the schedule', async () => {
      const { service, txMock } = build({
        item: { id: ITEM_ID, cancelled_at: null, notes: `Llevar bloqueador ${marker}` },
        pendingTickets: [90],
      });

      const result = await service.updateItemNotes(ORDER_ID, ITEM_ID, '  Llevar gorra  ');

      expect(result).toEqual({ id: ITEM_ID, notes: 'Llevar gorra' });
      expect(txMock.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notes: `Llevar gorra ${marker}` }) }),
      );
      // The kitchen only ever receives the person text.
      expect(txMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
        where: { order_item_id: ITEM_ID, status: 'pending' },
        data: { notes: 'Llevar gorra' },
      });
    });

    it('clearing the note keeps the schedule alone', async () => {
      const { service, txMock } = build({
        item: { id: ITEM_ID, cancelled_at: null, notes: `Llevar bloqueador ${marker}` },
      });

      const result = await service.updateItemNotes(ORDER_ID, ITEM_ID, '');

      expect(result).toEqual({ id: ITEM_ID, notes: null });
      expect(txMock.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notes: marker }) }),
      );
    });

    it('a marker sent in the body is dropped: the saved schedule is neither duplicated nor replaced', async () => {
      const { service, txMock } = build({
        item: { id: ITEM_ID, cancelled_at: null, notes: `Llevar bloqueador ${marker}` },
        pendingTickets: [90],
      });

      const result = await service.updateItemNotes(
        ORDER_ID,
        ITEM_ID,
        'Llevar gorra [BOOKING:{"date":"2027-01-01","provider_name":"Otro"}]',
      );

      expect(result).toEqual({ id: ITEM_ID, notes: 'Llevar gorra' });
      expect(txMock.order_items.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notes: `Llevar gorra ${marker}` }) }),
      );
      expect(txMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
        where: { order_item_id: ITEM_ID, status: 'pending' },
        data: { notes: 'Llevar gorra' },
      });
    });
  });

  it('404 ORD_ITEM_NOTES_NOT_FOUND_001 when the item is not on that order, without mutating', async () => {
    const { service, prismaMock } = build({ item: null });
    const err: any = await service
      .updateItemNotes(ORDER_ID, 999, 'x')
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('ORD_ITEM_NOTES_NOT_FOUND_001');
    expect(err.getStatus()).toBe(404);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('409 ORD_ITEM_NOTES_CANCELLED_001 when the item is cancelled, without mutating', async () => {
    const { service, prismaMock } = build({
      item: { id: ITEM_ID, cancelled_at: new Date() },
    });
    const err: any = await service
      .updateItemNotes(ORDER_ID, ITEM_ID, 'x')
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('ORD_ITEM_NOTES_CANCELLED_001');
    expect(err.getStatus()).toBe(409);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.updateOrderNotes — nota general desde el detalle (QUI-1512)', () => {
  const build = (order: Record<string, unknown> = {}) => {
    const tx: any = { orders: { update: jest.fn().mockResolvedValue({}) } };
    const prisma: any = {
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1017, store_id: 4, notes: null, state: 'processing', ...order,
        }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const kitchen = {
      activeTicketIdsOfOrder: jest.fn().mockResolvedValue([77, 78]),
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
    };
    const none = {} as any;
    const service = new OrderFlowService(
      prisma, none, none, none, none, none, none, none, none, kitchen as any,
    );
    return { service, prisma, tx, kitchen };
  };

  it('la guarda y avisa a cada ticket que sigue en la pantalla de cocina', async () => {
    const { service, tx, kitchen } = build();
    expect(await service.updateOrderNotes(1017, ' alergia al maní ')).toEqual({
      id: 1017, notes: 'alergia al maní',
    });
    expect(tx.orders.update.mock.calls[0][0].data).toMatchObject({ notes: 'alergia al maní' });
    expect(kitchen.activeTicketIdsOfOrder).toHaveBeenCalledWith(1017);
    expect(kitchen.emitTicketUpdatedEvent.mock.calls).toEqual([[77], [78]]);
  });

  it('sin nota en el pedido no borra la que había; con null sí', async () => {
    const same = build({ notes: 'sin sal' });
    expect(await same.service.updateOrderNotes(1017, undefined)).toEqual({ id: 1017, notes: 'sin sal' });
    expect(same.prisma.$transaction).not.toHaveBeenCalled();
    expect(same.kitchen.emitTicketUpdatedEvent).not.toHaveBeenCalled();

    const cleared = build({ notes: 'sin sal' });
    await cleared.service.updateOrderNotes(1017, null);
    expect(cleared.tx.orders.update.mock.calls[0][0].data).toMatchObject({ notes: null });
  });

  it.each(['cancelled', 'refunded'])('orden %s: no se cambia', async (state) => {
    const { service, prisma } = build({ state });
    await expect(service.updateOrderNotes(1017, 'x')).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_EDIT_INVALID_STATE_001.code,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.commitCouponUseForOrder — cupón desactivado (QUI-650)', () => {
  const buildCommit = (coupon: Record<string, unknown>) => {
    const tx: any = {
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: 70, coupon_id: 9, coupon_code: 'DIEZ', discount_amount: 25, store_id: 4,
        }),
      },
      coupon_uses: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      coupons: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9, is_active: true, current_uses: 0, max_uses: null, ...coupon,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new OrderFlowService(
      tx, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, { logCustom: jest.fn() } as any,
    );
    return { tx, service };
  };

  it('regla 1: la orden POS sin cobrar con cupón desactivado después se cobra y registra el uso', async () => {
    const { tx, service } = buildCommit({ is_active: false });
    await expect((service as any).commitCouponUseForOrder(70, tx, [])).resolves.toBeUndefined();
    expect(tx.coupon_uses.create).toHaveBeenCalledWith({
      data: { coupon_id: 9, order_id: 70, customer_id: null, discount_applied: 25 },
    });
    expect(tx.coupons.updateMany.mock.calls[0][0].where).not.toHaveProperty('is_active');
  });

  it('un cupón agotado sigue bloqueando el cobro (sin cambios)', async () => {
    const { tx, service } = buildCommit({ max_uses: 1, current_uses: 1 });
    await expect((service as any).commitCouponUseForOrder(70, tx, [])).rejects.toMatchObject({
      errorCode: 'ORD_EDIT_COUPON_COMMIT_001',
    });
    expect(tx.coupon_uses.create).not.toHaveBeenCalled();
  });

  it.each([
    ['ya estaba agotado', { max_uses: 1, current_uses: 1 }, 1, 0],
    ['se agotó en otra caja al mismo tiempo', { max_uses: 1, current_uses: 0 }, 0, 1],
  ])('si el cupón %s, el premio de fidelidad no queda usado por su cuenta', async (_case, coupon, count, transactions) => {
    const { tx, service } = buildCommit(coupon);
    const order: string[] = [];
    const inner = {
      ...tx,
      coupons: {
        ...tx.coupons,
        // Lo primero que lee el reclamo del premio.
        findFirst: jest.fn(async () => { order.push('premio'); return { loyalty_reward_id: null, store_id: 4 }; }),
        updateMany: jest.fn(async () => { order.push('cupón'); return { count }; }),
      },
    };
    tx.$transaction = jest.fn((run: any) => run(inner));
    await expect((service as any).commitCouponUseForOrder(70)).rejects.toMatchObject({
      errorCode: 'ORD_EDIT_COUPON_COMMIT_001',
    });
    // Nunca en una transacción propia: la que falla deshace las dos cosas.
    expect(tx.$transaction).toHaveBeenCalledTimes(transactions);
    expect(order).toEqual(transactions ? ['premio', 'cupón'] : []);
  });

  it('persiste customer_id, descuenta promociones apiladas en BRUTO (sin restar bruto de base) y es idempotente', async () => {
    const { tx, service } = buildCommit({ max_uses: 1, current_uses: 0 });
    // Ítem base 1000 + IVA 19% (190, bruto 1190): promo 50% (595 bruto) +
    // cupón 10% sobre restante (59.50 bruto) ⇒ baseDiscount = 550, tax = 85.50.
    tx.orders.findFirst.mockResolvedValue({
      id: 70,
      coupon_id: 9,
      coupon_code: 'DIEZ',
      customer_id: 55,
      subtotal_amount: 1000,
      tax_amount: 85.5,
      discount_amount: 550,
      store_id: 4,
      order_items: [
        {
          total_price: 1000,
          tax_rate: 0.19,
          order_item_taxes: [{ tax_rate: 0.19, tax_amount: 85.5 }],
        },
      ],
      order_promotions: [{ discount_amount: 595 }],
    });
    await expect((service as any).commitCouponUseForOrder(70, tx, [])).resolves.toBeUndefined();
    expect(tx.coupon_uses.create).toHaveBeenCalledWith({
      data: { coupon_id: 9, order_id: 70, customer_id: 55, discount_applied: 59.5 },
    });
    expect(tx.coupons.updateMany).toHaveBeenCalledTimes(1);

    // Segundo intento: ya existe coupon_uses → no duplica ni incrementa otra vez.
    tx.coupon_uses.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect((service as any).commitCouponUseForOrder(70, tx, [])).resolves.toBeUndefined();
    expect(tx.coupon_uses.create).toHaveBeenCalledTimes(1);
    expect(tx.coupons.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('OrderFlowService.recordPayOrderCashMovement — shared cash movement policy (B08/B26)', () => {
  const build = () => {
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
    const movementsService = {
      recordSaleMovement: jest.fn().mockResolvedValue({ id: 1 }),
    };
    const service = new OrderFlowService(
      {} as any, { emit: jest.fn() } as any, {} as any,
      {} as any, movementsService as any,
      {} as any, {} as any, {} as any, {} as any,
      undefined, undefined, undefined, undefined,
    );
    jest.spyOn(service as any, 'resolveCashSessionForSale').mockResolvedValue({ id: 5 });
    const record = (type: string | undefined, mode?: string | null) =>
      (service as any).recordPayOrderCashMovement(
        100, 9, 5000, type, undefined, {} as any, undefined, mode,
      );
    return { movementsService, record };
  };

  it.each([
    ['cash', 'DIRECT', true],
    ['card', 'DIRECT', true],
    ['bank_transfer', 'DIRECT', true],
    ['cash_on_delivery', 'DIRECT', false],
    ['cash', 'ON_DELIVERY', false],
    ['wompi', 'ONLINE', false],
    ['wallet', 'DIRECT', false],
  ])('%s / %s records a sale: %s (same table as the POS)', async (type, mode, records) => {
    const { movementsService, record } = build();
    await record(type, mode);
    expect(movementsService.recordSaleMovement).toHaveBeenCalledTimes(records ? 1 : 0);
  });

  it.each([[undefined], ['']])('rejects a method without type (%p) with PAY_METHOD_MISCONFIGURED', async (type) => {
    const { movementsService, record } = build();
    await expect(record(type as any, 'DIRECT')).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'PAY_METHOD_MISCONFIGURED' }),
    });
    expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.resumeFinishPendingAfterPayment (B07/B11)', () => {
  const notesWith = (marker: Record<string, unknown> | null) =>
    JSON.stringify({ _flow_metadata: { finish_pending_after_payment: marker }, notes: '' });

  const build = (order: Record<string, unknown>) => {
    const movements = { deliverDeferredSaleCashMovement: jest.fn().mockResolvedValue(undefined) };
    const prisma = {
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { update: jest.fn().mockResolvedValue({}) },
    };
    const service = new OrderFlowService(
      prisma as unknown as StorePrismaService,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      {} as any,
      movements as any,
      {} as any,
      {} as any,
      {} as any,
      { logCustom: jest.fn() } as any,
    );
    jest.spyOn(service, 'getOrder').mockResolvedValue({
      id: 7,
      store_id: 4,
      grand_total: 4000,
      payments: [{ state: 'succeeded', amount: 4000 }],
      ...order,
    } as any);
    const spies = {
      update: jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({}),
      voidMarkers: jest.spyOn(service as any, 'voidSettlementPendingMarkers').mockResolvedValue(undefined),
      eta: jest.spyOn(service as any, 'computeAndPersistEta').mockResolvedValue(undefined),
      posCompleted: jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined),
      project: jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined),
      append: jest.spyOn(service as any, 'appendFlowMetadata').mockResolvedValue(undefined),
      settleTable: jest.spyOn(service, 'settlePaidTableOrder').mockResolvedValue(undefined),
    };
    return { service, movements, spies };
  };

  it('pay_finish en processing: cierra con el saldo saldado, anula marcadores, escribe el sale diferido y limpia el marcador', async () => {
    const { service, movements, spies } = build({
      state: 'processing',
      internal_notes: notesWith({
        kind: 'pay_finish',
        at: '2026-10-31T12:00:00.000Z',
        payment_ids: [55],
        user_id: 3,
        settled_balance: { total_paid: 4000, remaining_balance: 0 },
        void_marker_ids: [54],
        deferred_cash_signal_id: 81,
        from_state: 'created',
        error: 'deadlock detected',
      }),
    });

    await expect(service.resumeFinishPendingAfterPayment(7)).resolves.toBe('resolved');

    expect(spies.update).toHaveBeenCalledWith(
      7,
      'finished',
      expect.objectContaining({ total_paid: 4000, remaining_balance: 0 }),
      { historyFromState: 'created' },
    );
    expect(spies.voidMarkers).toHaveBeenCalledWith([54]);
    expect(spies.project).toHaveBeenCalledWith(7, 55, false);
    expect(movements.deliverDeferredSaleCashMovement).toHaveBeenCalledWith(81);
    expect(spies.append).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ finish_pending_after_payment: null }),
    );
    expect(spies.settleTable).not.toHaveBeenCalled();
  });

  it('table_settlement: repite la liquidación idempotente de la mesa como el cajero que cobró', async () => {
    const { service, movements, spies } = build({
      state: 'draft',
      internal_notes: notesWith({
        kind: 'table_settlement',
        at: '2026-10-31T12:00:00.000Z',
        payment_ids: [60],
        user_id: 3,
        error: 'connection reset',
      }),
    });

    await expect(service.resumeFinishPendingAfterPayment(7)).resolves.toBe('resolved');

    expect(spies.settleTable).toHaveBeenCalledWith(7, 3);
    expect(spies.update).not.toHaveBeenCalled();
    expect(movements.deliverDeferredSaleCashMovement).not.toHaveBeenCalled();
    expect(spies.append).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ finish_pending_after_payment: null }),
    );
  });

  it('sin marcador abierto (resuelto = null) no hace nada', async () => {
    const { service, spies } = build({ state: 'processing', internal_notes: notesWith(null) });

    await expect(service.resumeFinishPendingAfterPayment(7)).resolves.toBe('skipped');

    expect(spies.update).not.toHaveBeenCalled();
    expect(spies.append).not.toHaveBeenCalled();
  });

  it('si el cierre vuelve a fallar, el marcador sigue abierto para el próximo barrido', async () => {
    const { service, spies } = build({
      state: 'processing',
      internal_notes: notesWith({ kind: 'pay_finish', at: 'x', payment_ids: [55], user_id: null, error: 'e' }),
    });
    spies.update.mockRejectedValueOnce(new Error('still down'));

    await expect(service.resumeFinishPendingAfterPayment(7)).rejects.toThrow('still down');

    expect(spies.append).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelar lo entregado dejó el abono igual al total', 'paid_by_cancel', 1],
    ['el cobro cerró la venta después', 'pay_finish', 1],
    ['la mesa se liquidó: avisa ella al saldarse', 'table_settlement', 0],
  ])('QUI-1458 — avisa a la entrega automática cuando %s', async (_label, kind, notices) => {
    const { service } = build({
      state: 'processing',
      internal_notes: notesWith({ kind, at: 'x', payment_ids: [55], user_id: null, error: '' }),
    });
    jest.spyOn(service as any, 'closeSalePaidByCancel').mockResolvedValue('resolved');

    await expect(service.resumeFinishPendingAfterPayment(7)).resolves.toBe('resolved');

    const sent = (service as any).eventEmitter.emit.mock.calls.filter(
      ([name]: any[]) => name === AUTO_DELIVERY_EVENT,
    );
    expect(sent).toHaveLength(notices);
    for (const [, request] of sent) {
      expect(request).toEqual({
        store_id: 4, order_id: 7, trigger: 'added', whole_order: true, only_if_paid: true,
      });
    }
  });
});

describe('OrderFlowService.isOrderSettled (QUI-1458) — la misma respuesta de «¿la venta quedó pagada?»', () => {
  const settled = (order: Record<string, unknown> | null) => {
    const prisma = { orders: { findFirst: jest.fn().mockResolvedValue(order) } };
    const service = new OrderFlowService(
      prisma as unknown as StorePrismaService,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    return service.isOrderSettled(7);
  };
  const paid = (amount: number, state = 'succeeded') => ({
    id: 1, state, amount, withheld_amount: 0, gateway_response: null,
  });
  const sale = (over: Record<string, unknown>) => ({
    state: 'processing', payment_form: '1', grand_total: 60000, tip_amount: 0,
    total_paid: 0, remaining_balance: 0, payments: [], refunds: [], ...over,
  });

  it.each<[string, Record<string, unknown> | null, boolean]>([
    ['pagada completa, aunque el saldo guardado esté atrasado', sale({ payments: [paid(60000)], remaining_balance: 60000 }), true],
    ['con un abono, aunque el saldo guardado diga cero', sale({ payments: [paid(50000)] }), false],
    ['con un pago que no entró', sale({ payments: [paid(60000, 'failed')] }), false],
    ['con todo el dinero devuelto', sale({ payments: [paid(60000, 'refunded')] }), false],
    ['cancelada', sale({ state: 'cancelled', payments: [paid(60000)] }), false],
    ['a crédito y saldada desde Cuentas por cobrar', sale({ payment_form: '2', total_paid: 60000 }), true],
    ['a crédito y con deuda', sale({ payment_form: '2', total_paid: 20000, remaining_balance: 40000 }), false],
    ['inexistente', null, false],
  ])('%s', async (_label, order, expected) => {
    await expect(settled(order)).resolves.toBe(expected);
  });
});


describe('OrderFlowService.collectDraftReservationDemand — QUI-999 destinos', () => {
  const service = new OrderFlowService(
    {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any,
  );
  const line = (id: number, over: Record<string, unknown>) => ({
    id,
    product_id: id,
    product_variant_id: null,
    quantity: 2,
    stock_units_consumed: null,
    skip_kds: true,
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    cancelled_at: null,
    products: { id, name: `P${id}`, track_inventory: true, product_type: 'prepared' },
    product_variants: null,
    ...over,
  });
  const demand = (items: any[]) =>
    (service as any).collectDraftReservationDemand({ order_items: items }, true) as Array<{
      product_id: number;
      demand: number;
    }>;

  it('no reserva el stock propio de una línea de producción', () => {
    expect(demand([line(1, { fulfillment_destination: 'production' })])).toEqual([]);
  });

  it('una línea stock reserva como hoy', () => {
    expect(demand([line(2, { fulfillment_destination: 'stock' })])).toEqual([
      expect.objectContaining({ product_id: 2, demand: 2 }),
    ]);
  });

  it('una línea anterior (destino NULL, skip_kds) reserva como hoy', () => {
    expect(demand([line(3, { fulfillment_destination: null })])).toEqual([
      expect.objectContaining({ product_id: 3, demand: 2 }),
    ]);
  });

  it('un plato de cocina (kds) sigue sin reservar su stock propio', () => {
    expect(demand([line(4, { skip_kds: false, fulfillment_destination: 'kds' })])).toEqual([]);
  });
});

// S22 (T30 blocker 1) — a direct POS sale already posted `order.completed`
// (keyed by the order) for its stock lines at the till; the production lines
// it commits at delivery are posted as `production.sale_cogs` (keyed by the
// production order), so the second posting is not dropped as a duplicate.
describe('OrderFlowService.emitDeliveryCogs — costo de producción al entregar (S22)', () => {
  const build = () => {
    const emitter = { emit: jest.fn() };
    const service = new OrderFlowService(
      {} as unknown as StorePrismaService,
      emitter as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
    );
    const emit = (commit: { totalCost: number; productionCogs?: Array<{ production_order_id: number; total_cost: number }> }) =>
      (service as any).emitDeliveryCogs({
        order_id: 10,
        order_number: 'ORD-10',
        organization_id: 2,
        store_id: 3,
        user_id: 4,
        commit,
      });
    return { emitter, emit };
  };

  it('venta mixta: order.completed sin la producción y production.sale_cogs por orden de producción', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 8000, productionCogs: [{ production_order_id: 77, total_cost: 3000 }] });

    expect(emitter.emit).toHaveBeenCalledTimes(2);
    expect(emitter.emit).toHaveBeenCalledWith('order.completed', {
      order_id: 10, order_number: 'ORD-10', organization_id: 2, store_id: 3, total_cost: 5000, user_id: 4,
    });
    expect(emitter.emit).toHaveBeenCalledWith('production.sale_cogs', {
      organization_id: 2, store_id: 3, order_id: 10, production_order_id: 77, total_cost: 3000, user_id: 4,
    });
  });

  it('solo producción: no emite order.completed', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 3000, productionCogs: [{ production_order_id: 77, total_cost: 3000 }] });

    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith('production.sale_cogs', expect.objectContaining({ production_order_id: 77, total_cost: 3000 }));
  });

  it('sin producción: un solo order.completed con todo el costo, como antes', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 5000 });

    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith('order.completed', {
      order_id: 10, order_number: 'ORD-10', organization_id: 2, store_id: 3, total_cost: 5000, user_id: 4,
    });
  });

  it('sin costo: no emite nada', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 0 });
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('S4: sin producción order.completed lleva commit.totalCost tal cual, sin redondear a 4 decimales (idéntico a main)', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 1234.56789012 });
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith('order.completed', {
      order_id: 10, order_number: 'ORD-10', organization_id: 2, store_id: 3, total_cost: 1234.56789012, user_id: 4,
    });
  });

  it('S4: con producción la resta sigue igual (redondeada a 4 decimales)', () => {
    const { emitter, emit } = build();
    emit({ totalCost: 8000.1, productionCogs: [{ production_order_id: 77, total_cost: 3000 }] });
    expect(emitter.emit).toHaveBeenCalledWith('order.completed', expect.objectContaining({ total_cost: 5000.1 }));
  });
});
