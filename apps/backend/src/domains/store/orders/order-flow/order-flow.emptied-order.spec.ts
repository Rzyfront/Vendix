import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { OrderFlowService } from './order-flow.service';
import {
  canCancel,
  canEditOrder,
  canPay,
  pushEmptiedOrderExits,
} from './order-action-policy.util';
import { getOrderCancellationPolicy } from './order-cancellation-policy.util';
import {
  isClosedCycleRefund,
  isEmptiedOrder,
  remaindersByPayment,
  retainedMoney,
} from '../shared/emptied-order.util';

/**
 * QUI-1311 — una orden cuyos ítems quedaron todos cancelados o reembolsados no
 * se cierra sola: se puede cancelar o modificar para agregarle ítems.
 */
const D = (n: number) => new Prisma.Decimal(n);
const pay = (id: number, state: string, amount: number, type = 'cash') => ({
  id,
  state,
  amount: D(amount),
  withheld_amount: D(0),
  transaction_id: null as string | null,
  store_payment_method: { system_payment_method: { type, processing_mode: 'DIRECT' } },
});
const refund = (payment_id: number | null, amount: number, over: Record<string, unknown> = {}) => ({
  state: 'completed',
  amount: D(amount),
  payment_id,
  withholding_reversed: D(0),
  shipping_refund: D(0),
  ...over,
});
const CANCELLED = { id: 1, quantity: 1, refunded_qty: null, cancelled_at: new Date() };
const REFUNDED = {
  id: 2,
  quantity: 2,
  refunded_qty: 2,
  cancelled_at: null,
  inventory_committed: true,
  delivered_at: new Date(),
};
const ADMIN = { roles: ['owner'] };

const snapshot = (over: Record<string, unknown> = {}): any => ({
  state: 'delivered',
  grand_total: 100,
  order_items: [CANCELLED, REFUNDED],
  payments: [pay(10, 'refunded', 100)],
  refunds: [refund(10, 100)],
  ...over,
});

describe('orden sin ítems activos — reglas puras', () => {
  it.each(['draft', 'created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'delivered', 'refunded'])(
    '%s: mezcla de canceladas y reembolsadas cuenta como vaciada y se puede cancelar',
    (state) => {
      const order = snapshot({ state });
      expect(isEmptiedOrder(order)).toBe(true);
      expect(getOrderCancellationPolicy(order).can_cancel).toBe(true);
      expect(canCancel(order)).toEqual({ enabled: true });
      expect(canEditOrder(order, ADMIN)).toEqual({ enabled: true });
    },
  );

  it.each(['finished', 'cancelled'])('%s: no se reabre ni se cancela', (state) => {
    const order = snapshot({ state });
    expect(isEmptiedOrder(order)).toBe(false);
    expect(canCancel(order).enabled).toBe(false);
    expect(canEditOrder(order, ADMIN).enabled).toBe(false);
  });

  it('con un ítem vigente todo sigue como antes', () => {
    const order = snapshot({
      order_items: [CANCELLED, { ...REFUNDED, refunded_qty: 1 }],
    });
    expect(isEmptiedOrder(order)).toBe(false);
    expect(getOrderCancellationPolicy(order)).toMatchObject({
      can_cancel: false,
      reason_code: 'ORD_CANCEL_STOCK_COMMITTED_001',
    });
    expect(canEditOrder(order, ADMIN)).toEqual({ enabled: false });
  });

  it('dinero retenido: se puede cancelar (lo devuelve) pero no agregar ítems', () => {
    const order = snapshot({ payments: [pay(10, 'refunded', 110)] });
    expect(retainedMoney(order).toNumber()).toBe(10);
    expect(canCancel(order).enabled).toBe(true);
    expect(canEditOrder(order, ADMIN)).toEqual({
      enabled: false,
      reason: 'ORD_EMPTIED_MONEY_RETAINED_001',
    });
  });

  it('una devolución en curso bloquea las dos salidas con su motivo', () => {
    const order = snapshot({ refunds: [refund(10, 100, { state: 'pending_approval' })] });
    const blocked = { enabled: false, reason: 'ORD_EMPTIED_REFUND_PENDING_001' };
    expect(canCancel(order)).toEqual(blocked);
    expect(canEditOrder(order, ADMIN)).toEqual(blocked);
  });

  it('conserva rol, cuentas divididas, factura, folio de hotel y mesa abierta', () => {
    expect(canEditOrder(snapshot(), { roles: ['cashier'] }).reason).toBe('FORBIDDEN');
    expect(canCancel(snapshot({ active_financial_split_id: 3 })).enabled).toBe(false);
    expect(canEditOrder(snapshot({ invoiceLocked: true }), ADMIN).reason).toBe('ORD_INVOICED_LOCKED_001');
    expect(canCancel(snapshot({ lodging_folio: { id: 1 } })).reason).toBe('ORD_RESERVATION_LOCKED_001');
    const table = snapshot({ state: 'draft', payments: [], refunds: [], table_sessions: [{ id: 1, closed_at: null }] });
    expect(canCancel(table).reason).toBe('ORD_CANCEL_OPEN_TABLE_001');
  });

  it('agrega cada botón una sola vez según el estado', () => {
    const codes = (state: string) => {
      const actions: any[] = [];
      pushEmptiedOrderExits(actions, snapshot({ state }), ADMIN);
      return actions.map((a) => a.code);
    };
    expect(codes('refunded')).toEqual(['edit_order', 'cancel']);
    expect(codes('processing')).toEqual(['edit_order']);
    expect(codes('created')).toEqual([]);
  });

  it('el reembolso de un pago anulado no paga los ítems nuevos', () => {
    const order = snapshot({
      state: 'created',
      grand_total: 50,
      order_items: [CANCELLED, { id: 3, quantity: 1, cancelled_at: null }],
      payments: [pay(10, 'cancelled', 100)],
    });
    expect(isClosedCycleRefund(order.refunds[0], order.payments)).toBe(true);
    expect(canPay(order)).toEqual({ enabled: true });
  });

  it('reparte un reembolso sin pago enlazado primero sobre el efectivo', () => {
    const rest = remaindersByPayment(
      [pay(10, 'refunded', 60, 'card'), pay(11, 'refunded', 50, 'cash')],
      [refund(null, 100)],
    );
    expect(rest.get(11)!.cash.toNumber()).toBe(0);
    expect(rest.get(10)!.cash.toNumber()).toBe(10);
  });
});

describe('OrderFlowService — orden sin ítems activos', () => {
  const ORDER_ID = 1311;

  const build = (over: Record<string, any> = {}, refunds: any[] = [refund(10, 100)]) => {
    const order: any = {
      id: ORDER_ID,
      store_id: 4,
      order_number: 'ORD-1311',
      state: 'refunded',
      active_financial_split_id: null,
      service_session_id: null,
      internal_notes: JSON.stringify({ _flow_metadata: { delivered_at: '2026-12-01' } }),
      stores: { id: 4, organization_id: 1 },
      grand_total: D(110),
      tax_amount: D(0),
      shipping_cost: D(10),
      shipping_tax_amount: D(0),
      shipping_tax_type: null,
      tip_amount: null,
      tip_type: null,
      discount_amount: D(0),
      payment_form: '1',
      total_paid: D(110),
      dispatch_fulfillment: 'none',
      lodging_folio: null,
      payments: [pay(10, 'refunded', 100)],
      order_items: [CANCELLED, { ...REFUNDED, inventory_consumed_at_fire: true }],
      ...over,
    };
    const model = () => ({
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    });
    const db: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: order.state }]),
    };
    for (const name of [
      'orders', 'order_items', 'payments', 'refunds', 'invoices', 'accounts_receivable',
      'order_installments', 'kitchen_tickets', 'kitchen_ticket_items', 'order_promotions',
      'promotions', 'cash_register_movements', 'inventory_transactions', 'table_sessions',
    ]) db[name] = model();
    db.orders.update.mockResolvedValue({ ...order, state: 'cancelled' });
    db.orders.findUnique.mockResolvedValue({ internal_notes: order.internal_notes });
    db.refunds.findMany.mockResolvedValue(refunds);
    // Cocina: el plato reembolsado se disparó; no se vuelve a reintegrar.
    db.order_items.findMany.mockImplementation(async (args: any) =>
      args.select?.kitchen_ticket_items
        ? [{
            id: 2, inventory_consumed_at_fire: true, cancelled_at: null,
            products: { product_type: 'prepared' }, kitchen_ticket_items: [],
          }]
        : [],
    );
    db.payments.findMany.mockImplementation(async (args: any) => {
      const wantsNonCash = args.where.OR != null;
      return order.payments.filter(
        (p: any) =>
          args.where.id.in.includes(p.id) &&
          (p.store_payment_method.system_payment_method.type === 'cash') !== wantsNonCash,
      );
    });
    db.$transaction = jest.fn(async (fn: any) => fn(db));
    const stock = { releaseReservationsByReference: jest.fn().mockResolvedValue(undefined), updateStock: jest.fn() };
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const sessions = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    const service = new OrderFlowService(
      db, emitter as any, {} as any, sessions as any, {} as any, stock as any,
      {} as any, {} as any, { logCustom: jest.fn() } as any, undefined as any,
    );
    const refundFlow = {
      recordCancellationCashRefund: jest.fn().mockResolvedValue({ refund: { id: 81 }, breakdown: {} }),
      recordCancellationPendingRefunds: jest.fn().mockResolvedValue([{ refund: { id: 82 } }]),
      completeCancellationCashRefund: jest.fn().mockResolvedValue({}),
      emitCancellationCashRefund: jest.fn().mockResolvedValue(undefined),
      completeCancellationNonCashRefunds: jest.fn().mockResolvedValue(undefined),
    };
    (service as any).refundFlowService = refundFlow;
    const cashOut = jest.spyOn(service as any, 'registerCancelCashOut').mockResolvedValue(true);
    jest.spyOn(service, 'getOrder').mockResolvedValue(order);
    return { service, db, order, stock, refundFlow, emitter, cashOut };
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('cancela una orden reembolsada por completo sin devolver dinero ni insumos otra vez', async () => {
    const { service, db, refundFlow, stock, cashOut } = build();
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ORDER_ID, state: { in: ['refunded'] } } }),
    );
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationPendingRefunds).not.toHaveBeenCalled();
    expect(cashOut).not.toHaveBeenCalled();
    expect(db.payments.update).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    // La línea entregada y reembolsada sale del total.
    expect(db.order_items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [2] }, order_id: ORDER_ID, cancelled_at: null } }),
    );
  });

  it('devuelve solo el efectivo que faltaba (envío) y deja el pago como reembolsado', async () => {
    const { service, db, refundFlow, cashOut } = build({ payments: [pay(10, 'refunded', 110)] });
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    const [, totals, ids, amount] = refundFlow.recordCancellationCashRefund.mock.calls[0];
    expect(ids).toEqual([10]);
    expect(amount.toNumber()).toBe(10);
    expect(totals.retained_remainder.toNumber()).toBe(10);
    expect(totals.shipping_cost.toNumber()).toBe(10);
    expect(totals.tax_amount.toNumber()).toBe(0);
    expect(cashOut).toHaveBeenCalledTimes(1);
    expect(db.payments.update).toHaveBeenCalledTimes(1);
    expect(db.payments.update.mock.calls[0][0]).toMatchObject({ where: { id: 10 }, data: { state: 'refunded' } });
  });

  it('pago con tarjeta reembolsado en parte: una sola pierna por el resto', async () => {
    const { service, refundFlow } = build({
      state: 'delivered',
      payments: [pay(10, 'partially_refunded', 105, 'card')],
      shipping_cost: D(0),
      tip_amount: D(5),
    });
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
    expect(legs).toHaveLength(1);
    expect(legs[0].payment_id).toBe(10);
    expect(legs[0].amount.toNumber()).toBe(5);
    expect(totals.tip_amount.toNumber()).toBe(5);
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('avisa lo que queda facturado sin nota crédito al devolver el resto', async () => {
    const { service, db } = build({ payments: [pay(10, 'refunded', 110)] });
    let credited = 100;
    db.invoices.findFirst.mockResolvedValue({ id: 71 });
    db.invoices.findMany.mockImplementation(async ({ where }: any) =>
      where.invoice_type === 'credit_note'
        ? [{ related_invoice_id: 70, total_amount: D(credited) }]
        : [{ id: 70, invoice_number: 'FE-70', accounting_entity_id: 1, total_amount: D(110) }],
    );
    const partial: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(partial.warnings).toEqual([
      'La factura FE-70 todavía tiene $10 sin nota crédito. Emítela desde Facturación.',
    ]);

    credited = 110;
    const full: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(full.warnings).toBeUndefined();
  });

  it('no cancela mientras haya una devolución en curso', async () => {
    const { service, db } = build({}, [refund(10, 100, { state: 'processing' })]);
    await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
      errorCode: 'ORD_EMPTIED_REFUND_PENDING_001',
    });
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it('una orden entregada con ítems vigentes sigue sin poder cancelarse', async () => {
    const { service, db } = build({ state: 'delivered', order_items: [{ ...REFUNDED, refunded_qty: 0 }] });
    await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
      errorCode: 'ORD_STATUS_001',
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('reabrir: vuelve a creada, sin cobros ni descuento, y no mueve plata ni stock', async () => {
    const { service, db, stock, emitter } = build({ dispatch_fulfillment: 'full' });
    await service.reopenEmptiedOrderInTx(db, ORDER_ID, 'Agregar productos');

    expect(db.payments.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [10] }, order_id: ORDER_ID },
        data: expect.objectContaining({ state: 'cancelled' }),
      }),
    );
    const last = db.orders.update.mock.calls.at(-1)[0].data;
    expect(last).toMatchObject({
      state: 'created', completed_at: null, total_paid: 0, discount_amount: 0,
      tip_amount: null, dispatch_fulfillment: 'partial',
    });
    const notes = db.orders.update.mock.calls
      .map((c: any) => c[0].data.internal_notes)
      .filter(Boolean)
      .at(-1);
    expect(JSON.parse(notes)._flow_metadata).toMatchObject({ delivered_at: null, reopened_from: 'refunded' });
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });
});
