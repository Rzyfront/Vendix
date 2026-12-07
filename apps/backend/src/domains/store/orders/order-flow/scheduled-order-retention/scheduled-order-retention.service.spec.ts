import { ErrorCodes, VendixHttpException } from '@common/errors';

// Heavy collaborators are only DI tokens here: stub their modules so the spec stays light.
jest.mock('../order-flow.service', () => ({ OrderFlowService: class OrderFlowService {} }));
jest.mock('../../../settings/settings.service', () => ({ SettingsService: class SettingsService {} }));
jest.mock('../../../shipping/services/shipping-tax.service', () => ({ ShippingTaxService: class ShippingTaxService {} }));
jest.mock('../../../cash-registers/sessions/sessions.service', () => ({ SessionsService: class SessionsService {} }));
jest.mock('../../../cash-registers/movements/movements.service', () => ({ MovementsService: class MovementsService {} }));
jest.mock('../../order-history/order-history.service', () => ({ OrderHistoryService: class OrderHistoryService {} }));
jest.mock('../../../../../prisma/services/store-prisma.service', () => ({ StorePrismaService: class StorePrismaService {} }));
jest.mock('../../../reservations/reservation-deposits.service', () => ({
  RESERVATION_FEE_LINE_NAME: 'Gastos de reserva',
  RESERVATION_FEE_LINE_KIND: 'reservation_fee',
}));
jest.mock('../../../service-sessions/utils/session-order-lines.util', () => ({
  ...jest.requireActual('../../../service-sessions/utils/session-order-lines.util'),
  writeSessionOrderTotals: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../../payments/utils/payment-sale-share.util', () => ({
  ...jest.requireActual('../../../payments/utils/payment-sale-share.util'),
  resolvePaymentReceivedSaleFields: jest.fn(),
}));

import { ScheduledOrderRetentionService } from './scheduled-order-retention.service';
import { resolvePaymentReceivedSaleFields } from '../../../payments/utils/payment-sale-share.util';

const OVERRIDE = 'store:scheduled_orders:override_retention';
const ownerUser = { id: 7, roles: ['owner'], permissions: [{ name: OVERRIDE, status: 'active' }] };
const cashierUser = { id: 8, roles: ['cashier'], permissions: [] };

const cashLeg = (id: number, amount: number, state = 'succeeded', bank_account_id: number | null = null) => ({
  id,
  amount,
  state,
  bank_account_id,
  store_payment_method_id: 40 + id,
  store_payment_method: { system_payment_method: { type: 'cash', display_name: 'Efectivo', processing_mode: 'DIRECT' } },
});
const walletLeg = (id: number, amount: number) => ({
  id,
  amount,
  state: 'succeeded',
  store_payment_method_id: 90,
  store_payment_method: { system_payment_method: { type: 'wallet', display_name: 'Saldo a favor', processing_mode: 'DIRECT' } },
});
const gatewayLeg = (id: number, amount: number) => ({
  id,
  amount,
  state: 'succeeded',
  store_payment_method_id: 95,
  store_payment_method: { system_payment_method: { type: 'wompi', display_name: 'Wompi', processing_mode: 'ONLINE' } },
});

describe('ScheduledOrderRetentionService (QUI-1015)', () => {
  let policy: any;
  let order: any;
  let schedule: any;
  let payments: any[];
  let drawerPaymentIds: number[];
  let tx: any;
  let prisma: any;
  let orderFlow: any;
  let sessions: any;
  let movements: any;
  let history: any;
  let events: any;
  let taxes: any;
  let service: ScheduledOrderRetentionService;
  let cancelledNotes: string;

  beforeEach(() => {
    policy = { mode: 'retain_percent', percent: 30, fixed_amount: null, tax_category_id: 5 };
    order = { id: 10, order_number: 'ORD-10', store_id: 1, customer_id: 3, currency: 'COP', state: 'processing' };
    schedule = { id: 1 };
    payments = [cashLeg(21, 100000)];
    drawerPaymentIds = [21];
    cancelledNotes = JSON.stringify({ _flow_metadata: { cancelled_at: 'x', previous_state: 'processing', keep: 1 }, notes: '' });

    tx = {
      orders: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 500 }),
        findUnique: jest.fn().mockImplementation(async () => ({ internal_notes: cancelledNotes })),
        update: jest.fn().mockResolvedValue({}),
      },
      order_items: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      payments: { create: jest.fn().mockImplementation(async () => ({ id: 900 + tx.payments.create.mock.calls.length })) },
      refunds: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    prisma = {
      orders: {
        findFirst: jest.fn().mockImplementation(async (args: any) =>
          args?.where?.id === 500
            ? { id: 500, order_number: 'GR-10', store_id: 1, customer_id: 3, subtotal_amount: 30000, tip_amount: 0 }
            : order,
        ),
      },
      payments: { findMany: jest.fn().mockImplementation(async () => payments) },
      cash_register_movements: {
        findMany: jest.fn().mockImplementation(async () => drawerPaymentIds.map((payment_id) => ({ payment_id }))),
      },
      order_fulfillment_schedules: { findFirst: jest.fn().mockImplementation(async () => schedule) },
      order_items: { findMany: jest.fn().mockResolvedValue([{ total_price: 30000, quantity: 1, tax_amount_item: 0, order_item_taxes: [] }]) },
    };
    orderFlow = {
      cancelOrder: jest.fn().mockImplementation(async (_id: number, _dto: any, _force?: boolean, opts?: any) => {
        if (opts?.afterStateWrite) await opts.afterStateWrite(tx);
        return { id: 10, state: 'cancelled' };
      }),
      invoicePaidReservationFeeOrder: jest.fn().mockResolvedValue(undefined),
    };
    sessions = { getActiveSession: jest.fn().mockResolvedValue({ id: 77 }) };
    movements = { recordSaleMovement: jest.fn().mockResolvedValue({ id: 1 }) };
    history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    events = { emit: jest.fn() };
    taxes = { taxRowsForCategory: jest.fn().mockResolvedValue([]) };
    (resolvePaymentReceivedSaleFields as jest.Mock).mockReset().mockResolvedValue({
      subtotal_amount: 30000,
      tax_amount: 0,
      shipping_amount: 0,
      tax_breakdown: [],
      discount_amount: 0,
    });
    const settings = { getSettings: jest.fn().mockImplementation(async () => ({ scheduled_orders: { cancellation_policy: policy } })) };
    service = new ScheduledOrderRetentionService(
      prisma, orderFlow, settings as any, taxes, sessions, movements, history, events,
    );
  });

  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return (e as VendixHttpException).getResponse?.() as any;
    }
    return null;
  };

  it('(a) no schedule: plain cancelOrder with the DTO stripped of retention fields and no options', async () => {
    schedule = null;
    const result = await service.cancel(10, { reason: 'cliente canceló', retention_reason: '  ' } as any, ownerUser);
    expect(orderFlow.cancelOrder).toHaveBeenCalledTimes(1);
    expect(orderFlow.cancelOrder.mock.calls[0]).toEqual([10, { reason: 'cliente canceló' }]);
    expect(result).toEqual({ id: 10, state: 'cancelled' });
    expect(tx.orders.create).not.toHaveBeenCalled();
  });

  it('P1-2: an applicable order cancelled WITHOUT retention_amount (POS, mobile, list) refunds everything as today', async () => {
    const result = await service.cancel(10, { reason: 'cliente canceló' } as any, cashierUser);
    expect(orderFlow.cancelOrder).toHaveBeenCalledTimes(1);
    expect(orderFlow.cancelOrder.mock.calls[0]).toEqual([10, { reason: 'cliente canceló' }]);
    expect(result).toEqual({ id: 10, state: 'cancelled' });
    expect(sessions.getActiveSession).not.toHaveBeenCalled();
    expect(tx.orders.create).not.toHaveBeenCalled();
    expect(tx.payments.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('(b) refund_all with retention_amount > 0 is rejected', async () => {
    policy = { mode: 'refund_all', percent: null, fixed_amount: null, tax_category_id: null };
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 5 } as any, ownerUser));
    expect(res?.error_code ?? res?.code).toBe(ErrorCodes.SCHED_RETENTION_NOT_APPLICABLE.code);
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();

    // zero or absent retention on refund_all is the plain cancel
    await service.cancel(10, { reason: 'abc', retention_amount: 0 } as any, ownerUser);
    expect(orderFlow.cancelOrder.mock.calls[0]).toEqual([10, { reason: 'abc' }]);
  });

  it('a store saved before the change (no policy in settings) reads refund_all', async () => {
    const legacy = new ScheduledOrderRetentionService(
      prisma, orderFlow, { getSettings: async () => ({ scheduled_orders: { enabled: true } }) } as any,
      taxes, sessions, movements, history, events,
    );
    const preview = await legacy.preview(10, ownerUser);
    expect(preview).toMatchObject({ applies: false, mode: 'refund_all', paid_amount: 100000, suggested_retention: 0, refund_amount: 100000 });
  });

  it('(c) an override without the permission is forbidden', async () => {
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 0, retention_reason: 'cortesía' } as any, cashierUser));
    expect(res?.error_code ?? res?.code).toBe(ErrorCodes.SCHED_RETENTION_OVERRIDE_FORBIDDEN.code);
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
  });

  it('(d) an override without a reason is rejected', async () => {
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 10000, retention_reason: '   ' } as any, ownerUser));
    expect(res?.error_code ?? res?.code).toBe(ErrorCodes.SCHED_RETENTION_REASON_REQUIRED.code);
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
  });

  it('(e) retaining more than the retainable base is rejected', async () => {
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 100000.01, retention_reason: 'x' } as any, ownerUser));
    expect(res?.error_code ?? res?.code).toBe(ErrorCodes.SCHED_RETENTION_EXCEEDS.code);
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
  });

  it('(f) 30 % of a 100000 cash advance that entered the drawer creates the GR order, payment, drawer row and events', async () => {
    payments = [cashLeg(21, 100000, 'succeeded', 12)];
    // The detail sends the previewed suggestion: no permission needed.
    const result: any = await service.cancel(10, { reason: 'cliente canceló', retention_amount: 30000 } as any, cashierUser);

    expect(orderFlow.cancelOrder).toHaveBeenCalledTimes(1);
    const call = orderFlow.cancelOrder.mock.calls[0];
    expect(call[1]).toEqual({ reason: 'cliente canceló' });
    expect(call[2]).toBe(false);
    expect(typeof call[3].afterStateWrite).toBe('function');

    expect(tx.orders.create.mock.calls[0][0].data).toMatchObject({
      order_number: 'GR-10', state: 'finished', channel: 'pos', delivery_type: 'direct_delivery', customer_id: 3, store_id: 1,
    });
    expect(taxes.taxRowsForCategory).toHaveBeenCalledWith(tx, { tax_category_id: 5, tax_is_inclusive: true, store_id: 1 });
    expect(tx.order_items.create).toHaveBeenCalledTimes(1);
    expect(tx.order_items.create.mock.calls[0][0].data).toMatchObject({
      product_id: null, product_name: 'Gastos de reserva', quantity: 1, item_type: 'service', service_line_kind: 'reservation_fee',
    });
    expect(Number(tx.order_items.create.mock.calls[0][0].data.total_price)).toBe(30000);

    expect(tx.payments.create).toHaveBeenCalledTimes(1);
    expect(tx.payments.create.mock.calls[0][0].data).toMatchObject({
      order_id: 500, amount: 30000, state: 'succeeded', store_payment_method_id: 61, transaction_id: 'GR-10-21',
      // P2-1 — debited to the same bank account as the advance.
      bank_account_id: 12,
    });
    expect(resolvePaymentReceivedSaleFields).toHaveBeenCalledTimes(1);
    expect(movements.recordSaleMovement).toHaveBeenCalledTimes(1);
    expect(movements.recordSaleMovement).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ store_id: 1, user_id: 8, amount: 30000, payment_method: 'cash', order_id: 500, payment_id: 901 }),
      tx,
    );

    // metadata merged, other keys kept
    const written = tx.orders.update.mock.calls.map((c: any) => c[0]).find((a: any) => a.where.id === 10 && a.data.internal_notes);
    const notes = JSON.parse(written.data.internal_notes);
    expect(notes._flow_metadata.keep).toBe(1);
    expect(notes._flow_metadata.previous_state).toBe('processing');
    expect(notes._flow_metadata.retention).toMatchObject({
      amount: 30000, suggested: 30000, refund_amount: 70000, mode: 'retain_percent', overridden: false,
      reason: null, user_id: 8, fee_order_id: 500, fee_order_number: 'GR-10',
    });

    // after commit
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith('payment.received', expect.objectContaining({ payment_id: 901, order_id: 500, payment_method: 'Efectivo' }));
    expect(orderFlow.invoicePaidReservationFeeOrder).toHaveBeenCalledWith(500);

    expect(result).toMatchObject({ id: 10, state: 'cancelled' });
    expect(result.retention).toEqual({ amount: 30000, refund_amount: 70000, fee_order_id: 500, fee_order_number: 'GR-10', overridden: false });
  });

  it('(g) a cash leg that never entered the drawer needs no session and records no movement', async () => {
    drawerPaymentIds = [];
    sessions.getActiveSession.mockResolvedValue(null);
    const result: any = await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(sessions.getActiveSession).not.toHaveBeenCalled();
    expect(movements.recordSaleMovement).not.toHaveBeenCalled();
    expect(tx.payments.create).toHaveBeenCalledTimes(1);
    expect(result.retention.amount).toBe(30000);
  });

  it('P2-1: a retained non-cash leg annotates its pending refund with the net to return, amounts untouched', async () => {
    drawerPaymentIds = []; // transfer: never entered the drawer
    tx.refunds.findMany.mockResolvedValue([{ id: 70, amount: 100000, notes: 'Cancelación' }]);
    await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(tx.refunds.findMany).toHaveBeenCalledWith({
      where: { order_id: 10, payment_id: 21, state: { in: ['requested', 'processing'] } },
      select: { id: true, amount: true, notes: true },
    });
    const data = tx.refunds.update.mock.calls[0][0].data;
    expect(tx.refunds.update.mock.calls[0][0].where).toEqual({ id: 70 });
    expect(data.amount).toBeUndefined();
    expect(data.notes).toBe(
      'Cancelación\nRetención del anticipo: 30000 de este pago se cobró como gastos de reserva (orden GR-10). Devolver al cliente 70000.',
    );
  });

  it('a drawer (cash) portion leaves refunds alone: the cash refund already left the drawer', async () => {
    await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(tx.refunds.findMany).not.toHaveBeenCalled();
    expect(tx.refunds.update).not.toHaveBeenCalled();
  });

  it('(h) a wallet leg is excluded from the retainable base', async () => {
    payments = [walletLeg(20, 50000), cashLeg(21, 100000)];
    const preview = await service.preview(10, ownerUser);
    expect(preview).toMatchObject({
      applies: true, paid_amount: 150000, retainable_amount: 100000, suggested_retention: 30000, refund_amount: 120000, can_override: true,
    });
    await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(tx.payments.create).toHaveBeenCalledTimes(1);
    expect(tx.payments.create.mock.calls[0][0].data.transaction_id).toBe('GR-10-21');
  });

  it('a gateway leg the cancellation reverses by API is never retained', async () => {
    payments = [gatewayLeg(19, 40000), cashLeg(21, 100000)];
    const preview = await service.preview(10, ownerUser);
    expect(preview).toMatchObject({
      applies: true, paid_amount: 140000, retainable_amount: 100000, suggested_retention: 30000, refund_amount: 110000,
    });
    await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(tx.payments.create).toHaveBeenCalledTimes(1);
    expect(tx.payments.create.mock.calls[0][0].data.transaction_id).toBe('GR-10-21');
  });

  it('a partially refunded payment is never retained (only a gateway/refunded advance: not applicable)', async () => {
    payments = [cashLeg(21, 100000, 'partially_refunded')];
    const preview = await service.preview(10, ownerUser);
    expect(preview).toMatchObject({ applies: false, retainable_amount: 0, suggested_retention: 0 });
    await service.cancel(10, { reason: 'abc' } as any, cashierUser);
    expect(orderFlow.cancelOrder).toHaveBeenCalledWith(10, { reason: 'abc' });
    expect(tx.orders.create).not.toHaveBeenCalled();
  });

  it('a second cancellation after a reactivation numbers the fee order GR-<id>-2 (exact prefix match)', async () => {
    tx.orders.count.mockResolvedValue(1);
    await service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser);
    expect(tx.orders.count.mock.calls[0][0].where.OR).toEqual([
      { order_number: 'GR-10' },
      { order_number: { startsWith: 'GR-10-' } },
    ]);
    expect(tx.orders.create.mock.calls[0][0].data.order_number).toBe('GR-10-2');
    expect(tx.payments.create.mock.calls[0][0].data.transaction_id).toBe('GR-10-21-2');
  });

  it('(i) a drawer portion without an active session throws CASH_SESSION_REQUIRED_001 and nothing is cancelled', async () => {
    sessions.getActiveSession.mockResolvedValue(null);
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, cashierUser));
    expect(res?.error_code ?? res?.code).toBe('CASH_SESSION_REQUIRED_001');
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
  });

  it('a drawer portion without an acting user never borrows another open session', async () => {
    const res = await code(service.cancel(10, { reason: 'abc', retention_amount: 30000 } as any, { roles: ['cashier'], permissions: [] }));
    expect(res?.error_code ?? res?.code).toBe('CASH_SESSION_REQUIRED_001');
    expect(sessions.getActiveSession).not.toHaveBeenCalled();
    expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
  });

  it('a waived retention (0) with permission and reason cancels plainly and records the decision', async () => {
    const result: any = await service.cancel(10, { reason: 'abc', retention_amount: 0, retention_reason: 'cliente frecuente' } as any, ownerUser);
    expect(tx.orders.create).not.toHaveBeenCalled();
    expect(tx.payments.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    expect(orderFlow.invoicePaidReservationFeeOrder).not.toHaveBeenCalled();
    const written = tx.orders.update.mock.calls.map((c: any) => c[0]).find((a: any) => a.where.id === 10);
    expect(JSON.parse(written.data.internal_notes)._flow_metadata.retention).toMatchObject({
      amount: 0, suggested: 30000, refund_amount: 100000, overridden: true, reason: 'cliente frecuente', user_id: 7, fee_order_id: null,
    });
    expect(result.retention).toEqual({ amount: 0, refund_amount: 100000, fee_order_id: null, fee_order_number: null, overridden: true });
  });

  it('preview is not applicable for a non-cancelable state', async () => {
    order = { ...order, state: 'delivered' };
    const preview = await service.preview(10, cashierUser);
    expect(preview).toMatchObject({ applies: false, suggested_retention: 0, refund_amount: 100000, can_override: false });
  });
});
