import { Prisma } from '@prisma/client';
import { buildManualRefundFiscalPayload } from '../../../accounting/auto-entries/manual-refund-accounting.util';
import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import { WompiProcessor } from '../../../payments/processors/wompi/wompi.processor';
import { WompiClientFactory } from '../../../payments/processors/wompi/wompi.factory';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { OrderFlowService } from '../order-flow.service';
import { RefundPayoutChannel } from '../dto/resolve-refund.dto';
import { WebhookHandlerService } from '../../../payments/services/webhook-handler.service';
import { GATEWAY_VOID_NOTICED_EVENT, LATE_VOID_WINDOW_MS } from '../../../payments/utils/gateway-refund-claim.util';

/**
 * QUI-1359 — «Pago original» sobre una venta de contado pagada toda por Wompi.
 *
 * Son reales el flujo de reembolso, la calculadora, la validación de la pasarela,
 * el procesador y el cliente de Wompi. Solo se simulan la base (en memoria, con
 * rollback) y la red: aquí nunca se llama a Wompi.
 */
const TX = 'wompi-tx-1';
const TOTAL = 100000;

type Remote = {
  status: string;
  type: string;
  /** Qué hace Wompi al recibir la anulación. */
  onVoid: () => { status: number; body: unknown } | Error;
  offline?: boolean;
  /** Wompi recibe la llamada y nunca contesta: solo la corta el límite de tiempo. */
  hang?: boolean;
};

type Line = { price: number; qty: number; rate: number; type?: string };

/** Venta POS con impuesto incluido: base y cuota redondeadas por unidad, como las guarda la caja. */
function sale(lines: Line[], extra: { shipping?: number; tip?: number; discount?: number; withheld?: number } = {}) {
  const { shipping = 0, tip = 0, discount = 0, withheld = 0 } = extra;
  const round = (value: number) => Math.round(value * 100) / 100;
  const items = lines.map(({ price, qty, rate, type = 'iva' }, index) => {
    const lineDiscount = index === 0 ? discount : 0;
    // El descuento de la línea ya baja la base; la cuota es la de la base neta.
    const unit = round(price / (1 + rate));
    const base = round(unit * qty);
    const tax = lineDiscount > 0 ? round((base - lineDiscount) * rate) : round(round(price - unit) * qty);
    return {
      id: 11 + index, order_id: 1, product_name: `Producto ${index + 1}`, quantity: qty,
      unit_price: unit, total_price: base, discount_amount: lineDiscount,
      tax_rate: rate, tax_amount_item: round(price - unit), cancelled_at: null, delivered_at: new Date(),
      inventory_committed: true, product_variants: null,
      order_item_taxes: [{ tax_type: type, tax_rate: rate, tax_amount: tax, is_inclusive: true, is_compound: false }],
      products: { id: 7 + index, track_inventory: true, product_type: 'physical', is_combo: false },
    };
  });
  const sum = (pick: (item: any) => number) => round(items.reduce((total, item) => total + pick(item), 0));
  const tax = sum((item) => item.order_item_taxes[0].tax_amount);
  const subtotal = sum((item) => item.total_price);
  const total = round(subtotal - discount + tax + shipping + tip);
  return {
    items, paid: round(total - withheld), withheld,
    order: {
      subtotal_amount: subtotal, discount_amount: discount, tax_amount: tax,
      shipping_cost: shipping, tip_amount: tip, grand_total: total,
    },
  };
}

function build(sold?: ReturnType<typeof sale>) {
  let db: any = {
    order: {
      id: 1, store_id: 10, state: 'finished', order_number: 'V-1', customer_id: null, payment_form: '1',
      subtotal_amount: TOTAL, discount_amount: 0, tax_amount: 0, shipping_cost: 0, shipping_tax_amount: 0,
      tip_amount: 0, grand_total: TOTAL, stores: { id: 10, organization_id: 1 },
    },
    items: [{
      id: 11, order_id: 1, product_name: 'Camisa', quantity: 2, unit_price: TOTAL / 2, total_price: TOTAL,
      discount_amount: 0, tax_rate: 0, tax_amount_item: 0, cancelled_at: null, delivered_at: new Date(),
      inventory_committed: true, order_item_taxes: [], product_variants: null,
      products: { id: 7, track_inventory: true, product_type: 'physical', is_combo: false },
    }],
    payments: [{
      id: 100, order_id: 1, store_id: 10, state: 'succeeded', amount: TOTAL, withheld_amount: 0,
      transaction_id: TX, gateway_response: {}, paid_at: new Date(),
      store_payment_method: { custom_config: {}, system_payment_method: { type: 'wompi' } },
    }],
    refunds: [] as any[],
    refundItems: [] as any[],
    stockReturned: 0,
    /** Vacío: el producto no lleva seriales. */
    serials: [] as Array<{ id: number; serial_number: string; status: string }>,
  };
  if (sold) {
    Object.assign(db.order, sold.order);
    db.items = sold.items;
    Object.assign(db.payments[0], { amount: sold.paid, withheld_amount: sold.withheld });
  }
  const remote: Remote = {
    status: 'APPROVED',
    type: 'CARD',
    onVoid: () => {
      remote.status = 'VOIDED';
      return { status: 201, body: { data: { status: 'APPROVED', transaction: { id: TX, status: 'VOIDED' } } } };
    },
  };
  const voids: Array<{ inTransaction: boolean; refund: string; payment: string; order: string }> = [];
  let openTransactions = 0;
  // Todas las transacciones bloquean la misma orden (`FOR UPDATE`): van en fila.
  let queue: Promise<unknown> = Promise.resolve();

  const refundView = (row: any) => ({
    ...row, refund_items: db.refundItems.filter((item: any) => item.refund_id === row.id),
  });
  const matches = (value: any, filter: any) =>
    filter === undefined || (filter?.in ? filter.in.includes(value) : value === filter);
  const prisma: any = {
    $queryRaw: jest.fn(async () => [{ id: 1, state: db.order.state }]),
    orders: {
      findFirst: jest.fn(async (args: any) => ({
        ...db.order,
        order_items: db.items,
        payments: db.payments.map((row: any) => ({ ...row })),
        refunds: db.refunds
          .filter((row: any) => (args?.select?.refunds?.where?.state
            ? row.state === args.select.refunds.where.state : !!args?.select?.refunds || row.state !== 'failed'))
          .map(refundView),
      })),
      findUnique: jest.fn(async () => ({ ...db.order, payments: db.payments, refunds: db.refunds })),
      update: jest.fn(async ({ data }: any) => Object.assign(db.order, data)),
    },
    order_items: { findMany: jest.fn(async () => db.items), findFirst: jest.fn(async () => null) },
    payments: {
      findFirst: jest.fn(async ({ where }: any) => {
        const row = db.payments.find((payment: any) => (where.id
          ? payment.id === where.id
          : where.gateway_reference
            ? payment.gateway_reference === where.gateway_reference
            : payment.transaction_id === where.transaction_id));
        return row ? { ...row, orders: { store_id: db.order.store_id } } : null;
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const row = db.payments.find((payment: any) => payment.id === where.id);
        return row ? { ...row } : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.payments.filter((row: any) => matches(row.state, where.state) && matches(row.id, where.id)
          // La cancelación busca aparte lo pagado en efectivo; aquí todo es de Wompi.
          && !where.store_payment_method).map((row: any) => ({ ...row }))),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.payments.find((row: any) => row.id === where.id), data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.payments.filter((row: any) => row.id === where.id
          && (where.transaction_id === undefined || row.transaction_id === where.transaction_id)
          && (!where.state?.notIn || !where.state.notIn.includes(row.state)));
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
    table_sessions: { findFirst: jest.fn(async () => null) },
    ar_payments: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    accounts_receivable: { findMany: jest.fn(async () => []) },
    service_deposits: { findMany: jest.fn(async () => []) },
    inventory_transactions: {
      findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0),
    },
    dispatch_notes: {
      findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null),
      update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 0 })),
    },
    stores: { findUnique: jest.fn(async () => ({ default_location_id: 5, organization_id: 1 })) },
    inventory_locations: { findFirst: jest.fn(async () => ({ id: 5 })) },
    withholding_calculations: { findMany: jest.fn(async () => []) },
    refunds: {
      create: jest.fn(async ({ data }: any) => {
        // Como en la base: montos sin métodos, para poder copiar el estado en cada transacción.
        const plain = Object.fromEntries(Object.entries(data).map(
          ([key, value]) => [key, Prisma.Decimal.isDecimal(value) ? Number(value) : value],
        ));
        const row = { id: 900 + db.refunds.length, ...plain } as any;
        db.refunds.push(row);
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = where.refund_transaction_id !== undefined
          ? db.refunds.find((r: any) => r.refund_transaction_id === where.refund_transaction_id)
          : db.refunds.find((r: any) => matches(r.id, where.id) && matches(r.payment_id, where.payment_id)
            && matches(r.state, where.state));
        return row ? refundView(row) : null;
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const row = db.refunds.find((r: any) => r.id === where.id);
        return row ? refundView(row) : null;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        refundView(Object.assign(
          db.refunds.find((row: any) => row.id === where.id && (!where.state || row.state === where.state)), data,
        ))),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.refunds.filter((row: any) => row.id === where.id && matches(row.state, where.state));
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.refunds.filter((row: any) => matches(row.state, where.state)).map(refundView)),
    },
    sales_document_serials: {
      findMany: jest.fn(async () => db.serials.map((serial: any) => ({ serial_number_id: serial.id, serial }))),
      create: jest.fn(async () => ({})),
    },
    inventory_serial_numbers: {
      findFirst: jest.fn(async ({ where }: any) => db.serials.find((row: any) => row.id === where.id) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.serials.find((row: any) => row.id === where.id), data)),
    },
    accounting_entry_failures: { create: jest.fn(async () => ({ id: 1 })) },
    refund_items: {
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: 700 + db.refundItems.length, ...data };
        db.refundItems.push(row);
        return { ...row };
      }),
    },
    $transaction: jest.fn((work: any) => {
      const turn = queue.then(() => runTransaction(work));
      queue = turn.catch(() => undefined);
      return turn;
    }),
  };
  prisma.withoutScope = () => prisma;
  const runTransaction = async (work: any) => {
    const before = structuredClone(db);
    openTransactions += 1;
    try {
      return await work(prisma);
    } catch (error) {
      db = before;
      throw error;
    } finally {
      openTransactions -= 1;
    }
  };

  global.fetch = jest.fn(async (_url: string, init: any) => {
    if (remote.offline) throw new TypeError('fetch failed');
    if (remote.hang) {
      if (!init.signal) throw new Error('llamada sin límite de tiempo');
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    const reply = (status: number, body: unknown) => ({
      ok: status < 400, status,
      json: async () => {
        if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
        return body;
      },
    });
    if (init.method === 'POST') {
      voids.push({
        inTransaction: openTransactions > 0,
        refund: db.refunds.at(-1)?.state,
        payment: db.payments[0].state,
        order: db.order.state,
      });
      const result = remote.onVoid();
      if (result instanceof Error) throw result;
      return reply(result.status, result.body);
    }
    return reply(200, { data: {
      id: TX, status: remote.status, payment_method_type: remote.type,
      amount_in_cents: Math.round(db.payments.find((row: any) => row.transaction_id === TX).amount * 100),
    } });
  }) as any;

  const processor = new WompiProcessor(
    new WompiClientFactory(), prisma, { decryptConfig: () => ({ private_key: 'prv_test_x' }) } as any,
  );
  (processor as any).voidConfirmDelayMs = 0;
  const gateway = new PaymentGatewayService(prisma, {} as any, {} as any);
  gateway.registerProcessor('wompi', processor);

  const emitter = { emit: jest.fn() };
  const history = { record: jest.fn() };
  const stock = { updateStock: jest.fn(async ({ quantity_change }: any) => { db.stockReturned += quantity_change; }) };
  const delivery = { deliver: jest.fn(), enqueue: jest.fn() };
  const coverage = { recomputeLineCache: jest.fn() };
  const service = new RefundFlowService(
    prisma, emitter as any, new RefundCalculationService(prisma), stock as any, {} as any,
    { assertSessionForSales: jest.fn() } as any,
    { resolveSaleActor: jest.fn(async () => null) } as any,
    { isSerialized: async () => db.serials.length > 0 } as any,
    new InventorySerialNumbersService(prisma), {} as any, {} as any,
    gateway, delivery as any, undefined, undefined,
    coverage as any, history as any,
  );
  const refund = (quantity = 2, method = 'original_payment', inventory_action = 'restock'): Promise<any> => service.createRefund(1, {
    items: [{ order_item_id: 11, quantity, inventory_action }],
    include_shipping: false, refund_method: method, reason: 'No le quedó',
  } as any);
  const everything = (over: Record<string, unknown> = {}) => ({
    items: db.items.map((item: any) => ({
      order_item_id: item.id, quantity: item.quantity, inventory_action: 'restock',
    })),
    include_shipping: true, tip_mode: 'full', refund_method: 'original_payment', reason: 'No le quedó', ...over,
  }) as any;
  /** Toda la venta: productos, envío y propina. */
  const refundAll = (over: Record<string, unknown> = {}): Promise<any> => service.createRefund(1, everything(over));
  const preview = (over: Record<string, unknown> = {}) => service.previewRefund(1, everything(over));
  /** La otra ruta: `POST /store/payments/:id/refund`, la que usa Vexi. */
  const direct = (amount?: number) => gateway.refundPayment(TX, amount, 'Vexi');
  /** «Resolver manualmente» desde el historial de la orden, sin esperar. */
  const resolveNow = (
    state: 'completed' | 'failed', id = 900, channel = RefundPayoutChannel.GATEWAY,
  ): Promise<any> => service.manuallyResolveRefund(
    1, id, state, 'Revisado en Wompi', 3,
    ...(state === 'completed' ? ['COMP-1', channel] as const : []),
  );
  /** Pasa el plazo de espera de una devolución sin confirmar. */
  const waitOver = () => db.refunds.forEach((row: any) => {
    if (row.gateway_response?.late_void_until) {
      row.gateway_response = { ...row.gateway_response, late_void_until: new Date(Date.now() - 1).toISOString() };
    }
  });
  /** Lo mismo, con el plazo ya vencido. */
  const resolve = (...args: Parameters<typeof resolveNow>): Promise<any> => {
    waitOver();
    return resolveNow(...args);
  };
  const webhook = new WebhookHandlerService(
    prisma, emitter as any, { runInStoreContext: (_store: number, work: any) => work() } as any,
    { recordGatewayVoid: (input: any) => service.recordGatewayVoid(input) } as any,
    {} as any, {} as any, {} as any,
  );
  /** Aviso `transaction.updated` de Wompi con el pago anulado. */
  const notice = (id = TX, reference?: string) =>
    webhook.applyWompiTransaction({ id, status: 'VOIDED', reference }, db.order.store_id);
  /** Aviso `transaction.updated` de Wompi con cualquier estado. */
  const gatewayNotice = (status: string, id: string, reference: string) =>
    webhook.applyWompiTransaction({
      id, status, reference, amount_in_cents: db.payments[0].amount * 100, payment_method_type: remote.type,
    }, db.order.store_id);
  const alerts = () => emitter.emit.mock.calls
    .filter((call) => call[0] === GATEWAY_VOID_NOTICED_EVENT).map((call) => call[1]);
  return {
    service, emitter, notice, gatewayNotice, alerts, waitOver, resolveNow,
    resolve, delivery, coverage, refundAll, preview, direct,
    db: () => db, remote, voids, refund, prisma, stock, history,
    events: (name: string) => emitter.emit.mock.calls.filter((call) => call[0] === name),
  };
}

const intact = (h: ReturnType<typeof build>) => {
  expect(h.db().order.state).toBe('finished');
  expect(h.db().payments[0].state).toBe('succeeded');
  expect(h.events('refund.completed')).toHaveLength(0);
  expect(h.events('order.status_changed')).toHaveLength(0);
};

/** `cancelOrder` real, con el flujo de reembolso y la pasarela reales de `build`. */
const cancel = (h: ReturnType<typeof build>): Promise<any> => {
  const { prisma } = h;
  const none = () => ({
    findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null),
    findMany: jest.fn(async () => []), update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 0 })), create: jest.fn(async () => ({})),
  });
  for (const name of [
    'invoices', 'order_installments', 'kitchen_tickets', 'kitchen_ticket_items', 'order_promotions', 'promotions',
    'cash_register_movements', 'inventory_transactions', 'dispatch_route_stops', 'dispatch_notes', 'order_events',
    'audit_logs', 'stock_reservations',
  ]) prisma[name] ??= none();
  prisma.orders.updateMany ??= jest.fn(async ({ where, data }: any) => {
    if (!where.state.in.includes(h.db().order.state)) return { count: 0 };
    Object.assign(h.db().order, data);
    return { count: 1 };
  });
  prisma.order_items.updateMany ??= jest.fn(async () => ({ count: 0 }));
  prisma.order_items.findMany = jest.fn(async ({ select }: any = {}) => h.db().items.map((item: any) => ({
    ...item, ...(select?.kitchen_ticket_items ? { kitchen_ticket_items: [] } : {}),
  })));
  const emitter = { ...h.emitter, emitAsync: jest.fn(async () => []) };
  const flow = new OrderFlowService(
    prisma, emitter as any, {} as any, {} as any, {} as any,
    { releaseReservationsByReference: jest.fn(async () => undefined) } as any,
    {} as any, {} as any, { logCustom: jest.fn() } as any, undefined as any,
  );
  (flow as any).refundFlowService = h.service;
  jest.spyOn(flow, 'getOrder').mockImplementation(async () => ({
    ...h.db().order, shipping_tax_type: null, internal_notes: null, order_items: h.db().items,
    payments: h.db().payments.map((row: any) => ({ ...row })),
  }) as any);
  return flow.cancelOrder(1, { reason: 'Sin productos' } as any);
};

describe('QUI-1359 — «Pago original» de una venta pagada toda por Wompi', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it('le pide la devolución a Wompi antes de dar el pago por devuelto y queda completada', async () => {
    const h = build();
    const result = await h.refund();

    // Al hablar con Wompi no hay transacción abierta y nada figura devuelto.
    expect(h.voids).toEqual([
      { inTransaction: false, refund: 'processing', payment: 'succeeded', order: 'finished' },
    ]);
    expect(result.state).toBe('completed');
    expect(h.db().refunds).toHaveLength(1);
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_transaction_id: `void_${TX}`, payment_id: 100 });
    expect(h.db().refundItems).toHaveLength(1);
    expect(h.db().payments[0].state).toBe('refunded');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(2);
    expect(h.events('refund.completed')).toHaveLength(1);
    expect(h.events('order.status_changed')).toHaveLength(1);
  });

  it('un clic mientras Wompi responde no pide otra devolución', async () => {
    const h = build();
    let second: Promise<any> | undefined;
    const accept = h.remote.onVoid;
    h.remote.onVoid = () => {
      second ??= h.refund().catch((error) => error);
      return accept();
    };
    await h.refund();
    expect((await second).errorCode).toBe('REFUND_GATEWAY_IN_PROGRESS_001');
    expect(h.voids).toHaveLength(1);
    expect(h.db().refunds).toHaveLength(1);
    expect(h.db().stockReturned).toBe(2);
  });

  it('dos clics a la vez: solo uno llega a Wompi', async () => {
    const h = build();
    // Los dos leyeron la orden antes de que existiera el reembolso; el bloqueo los ordena.
    const results = await Promise.allSettled([h.refund(), h.refund()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.voids).toHaveLength(1);
    expect(h.db().refunds).toHaveLength(1);
  });

  it.each([
    ['responde con un error', () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } }), 'No se puede anular'],
    ['acepta la llamada pero la anulación sale en ERROR', () => ({
      status: 201, body: { data: { status: 'ERROR', status_message: 'Original no Encontrado' } },
    }), 'Original no Encontrado'],
  ])('si Wompi rechaza (%s), nada queda devuelto y se puede reintentar', async (_name, onVoid, reason) => {
    const h = build();
    const accept = h.remote.onVoid;
    h.remote.onVoid = onVoid as any;

    const error = await h.refund().catch((e) => e);
    expect(error.errorCode).toBe('REFUND_GATEWAY_REJECTED_001');
    expect(error.message).toContain('El pago sigue vigente');
    expect(error.message).toContain(reason);
    intact(h);
    expect(h.db().stockReturned).toBe(0);
    expect(h.db().refunds[0].state).toBe('failed');
    expect(h.db().refunds[0].refund_transaction_id ?? null).toBeNull();
    expect(h.history.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'refund_resolved', payload: expect.objectContaining({ target_state: 'failed' }),
    }));
    // QUI-1383: la nota de una entrega parcial que esperaba este reembolso se aplica.
    expect(h.events('refund.failed')).toHaveLength(1);

    h.remote.onVoid = accept;
    expect((await h.refund()).state).toBe('completed');
    expect(h.db().order.state).toBe('refunded');
    // El producto vuelve al inventario una sola vez, no una por intento.
    expect(h.db().stockReturned).toBe(2);
  });

  it('tras un rechazo se puede devolver por otro medio', async () => {
    const h = build();
    h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REJECTED_001' });
    expect((await h.refund(2, 'bank_transfer')).state).toBe('completed');
    expect(h.voids).toHaveLength(1);
    expect(h.db().order.state).toBe('refunded');
  });

  it('un pago que no es con tarjeta se rechaza sin pedir la anulación', async () => {
    const h = build();
    h.remote.type = 'PSE';
    const error = await h.refund().catch((e) => e);
    expect(error.message).toContain('Wompi solo devuelve pagos hechos con tarjeta');
    expect(h.voids).toHaveLength(0);
    intact(h);
  });

  it('si ya consta que pagó con PSE, se rechaza sin dejar un reembolso fallido', async () => {
    const h = build();
    h.db().payments[0].gateway_response = { transaction: { id: TX, payment_method_type: 'PSE' } };
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CARD_ONLY_001' });
    expect(h.db().refunds).toHaveLength(0);
    expect((await h.refund(2, 'bank_transfer')).state).toBe('completed');
  });

  it('sin conexión antes de pedirla queda fallida: no salió dinero', async () => {
    const h = build();
    h.remote.offline = true;
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REJECTED_001' });
    expect(h.voids).toHaveLength(0);
    intact(h);
  });

  it.each([
    ['la respuesta llega vacía', () => ({ status: 201, body: undefined })],
    ['la respuesta se pierde', () => new TypeError('socket hang up')],
    ['Wompi responde 500', () => ({ status: 500, body: { error: { reason: 'boom' } } })],
  ])('si %s pero Wompi sí anuló, queda completada', async (_name, reply) => {
    const h = build();
    h.remote.onVoid = () => { h.remote.status = 'VOIDED'; return reply() as any; };
    expect((await h.refund()).state).toBe('completed');
    expect(h.voids).toHaveLength(1);
  });

  it('si Wompi no confirma queda «En proceso», sin dar nada por devuelto ni dejar pedirla otra vez', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    const result = await h.refund();

    expect(result).toMatchObject({
      state: 'processing',
      gateway_response: { awaiting_gateway: true, stock_pending: true },
    });
    intact(h);
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
    await expect(h.refund(2, 'cash')).rejects.toThrow();
    expect(h.voids).toHaveLength(1);
    expect(result.refund_transaction_id ?? null).toBeNull();
    expect(result.processed_at ?? null).toBeNull();
    // Sin confirmación el producto tampoco vuelve al inventario.
    expect(h.db().stockReturned).toBe(0);
  });

  it('sin confirmar y cerrada como «Fallido»: el inventario no se mueve y el reintento lo repone una vez', async () => {
    const h = build();
    const accept = h.remote.onVoid;
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    await h.resolve('failed');
    expect(h.db().refunds[0].state).toBe('failed');
    expect(h.db().stockReturned).toBe(0);
    expect(h.events('refund.failed')).toHaveLength(1);
    intact(h);

    h.remote.onVoid = accept;
    expect((await h.refund()).state).toBe('completed');
    expect(h.db().stockReturned).toBe(2);
  });

  it('sin confirmar y cerrada como «Completado»: ahí vuelve el producto y se marcan pago y orden', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    await h.resolve('completed');
    expect(h.db().refunds[0]).toMatchObject({
      state: 'completed', refund_transaction_id: 'COMP-1',
      gateway_response: { awaiting_gateway: false, stock_pending: false },
    });
    expect(h.db().payments[0].state).toBe('refunded');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(2);
    expect(h.events('refund.completed')).toHaveLength(1);

    await expect(h.resolve('completed')).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
    expect(h.db().stockReturned).toBe(2);
  });

  /** Se pierde la respuesta y Wompi anula después: el reembolso quedó «En proceso». */
  const voidedLate = async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    return h;
  };

  it('si Wompi confirmó tarde, «Fallido» se rechaza y solo se completa por la pasarela', async () => {
    const h = await voidedLate();
    await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
    expect(h.db().refunds[0]).toMatchObject({
      state: 'processing', gateway_response: { gateway_reversed: true, awaiting_gateway: false, stock_pending: true },
    });
    await expect(h.refund(2, 'cash')).rejects.toThrow();
    intact(h);

    await h.resolve('completed');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(2);
    expect(h.voids).toHaveLength(1);
  });

  it('si Wompi confirmó tarde, tampoco se completa como devuelto por otro medio', async () => {
    const h = await voidedLate();
    await expect(h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER))
      .rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
    expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
    expect(h.delivery.deliver).not.toHaveBeenCalled();
    intact(h);
  });

  it.each(['offline', 'hang'] as const)('si no se puede consultar a Wompi (%s), «Fallido» espera y queda la salida por otro medio', async (down) => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote[down] = true;
    await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_UNCHECKED_001' });
    expect(h.db().refunds[0].state).toBe('processing');
    await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'bank_transfer' });
  });

  it('si Wompi dice que el pago sigue aprobado, no se completa por «Pasarela de pago»', async () => {
    const h = build();
    const accept = h.remote.onVoid;
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    const error = await h.resolve('completed').catch((e) => e);
    expect(error.errorCode).toBe('REFUND_GATEWAY_STILL_APPROVED_001');
    expect(error.message).toContain('sigue aprobado');
    expect(h.db().refunds[0].state).toBe('processing');
    expect(h.db().stockReturned).toBe(0);
    expect(h.delivery.deliver).not.toHaveBeenCalled();
    intact(h);

    // Quedan las dos salidas: «Fallido» y reintentar, u otro canal.
    await h.resolve('failed');
    h.remote.onVoid = accept;
    expect((await h.refund()).state).toBe('completed');
  });

  it.each(['offline', 'hang'] as const)('si no se puede consultar a Wompi (%s), completar por «Pasarela de pago» se permite', async (down) => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote[down] = true;
    await h.resolve('completed');
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'gateway' });
    expect(h.db().order.state).toBe('refunded');
  });

  it('el reembolso de Vexi sin confirmar tampoco se completa por la pasarela si el pago sigue aprobado', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.direct();
    await expect(h.resolve('completed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_STILL_APPROVED_001' });
    intact(h);
  });

  describe('aviso VOIDED de Wompi sobre un pago ya recibido', () => {
    /** El aviso solo deja constancia: pago, orden, inventario y asientos siguen igual. */
    const untouched = (h: ReturnType<typeof build>) => {
      intact(h);
      expect(h.db().stockReturned).toBe(0);
      expect(h.delivery.deliver).not.toHaveBeenCalled();
    };
    const unconfirmed = async (ask: 'refund' | 'direct' = 'refund') => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h[ask]();
      return h;
    };

    it.each(['refund', 'direct'] as const)('con el reembolso «En proceso» (%s): deja constancia, avisa una vez y solo se cierra por la pasarela', async (ask) => {
      const h = await unconfirmed(ask);
      await h.notice();
      await h.notice();
      untouched(h);
      expect(h.db().refunds[0]).toMatchObject({
        state: 'processing', gateway_response: { gateway_reversed: true, awaiting_gateway: false },
      });
      expect(h.alerts()).toEqual([expect.objectContaining({
        store_id: 10, order_id: 1, payment_id: 100, refund_id: 900, amount: TOTAL, outcome: 'to_close',
      })]);
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
      await expect(h.resolve('completed', 900, RefundPayoutChannel.CASH))
        .rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolve('completed');
      expect(h.db().order.state).toBe('refunded');
      expect(h.db().stockReturned).toBe(ask === 'refund' ? 2 : 0);
    });

    it.each(['refund', 'direct'] as const)('después de marcarlo «Fallido» (%s): lo reabre y no cabe un segundo reembolso', async (ask) => {
      const h = await unconfirmed(ask);
      await h.resolve('failed');
      h.remote.status = 'VOIDED';
      await h.notice();
      await h.notice();
      untouched(h);
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'to_close' })]);

      for (const method of ['cash', 'bank_transfer', 'store_credit']) {
        await expect(h.refund(2, method)).rejects.toThrow();
      }
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      expect(h.db().refunds).toHaveLength(1);

      await h.resolve('completed');
      expect(h.db().order.state).toBe('refunded');
      expect(h.db().stockReturned).toBe(ask === 'refund' ? 2 : 0);
    });

    it('tras un rechazo de Wompi, si la anulan después también se reabre', async () => {
      const h = build();
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      await h.refund().catch(() => undefined);
      await h.notice();
      expect(h.db().refunds[0]).toMatchObject({
        state: 'processing', gateway_response: { gateway_reversed: true, stock_pending: true },
      });
      untouched(h);
    });

    it('si ya se devolvió por otro medio, no reabre nada y avisa la posible devolución doble', async () => {
      const h = await unconfirmed();
      await h.resolve('failed');
      await h.refund(2, 'bank_transfer');
      const before = structuredClone({ order: h.db().order, payments: h.db().payments });
      await h.notice();
      await h.notice();
      expect(h.db().refunds.map((r: any) => r.state)).toEqual(['failed', 'completed']);
      expect({ order: h.db().order, payments: h.db().payments }).toEqual(before);
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'paid_twice' })]);
    });

    it('si una parte ya salió por otro medio, el pago parcial tampoco pasa a cancelado', async () => {
      const h = await unconfirmed();
      await h.resolve('failed');
      await h.refund(1, 'cash');
      expect(h.db().payments[0].state).toBe('partially_refunded');
      await h.notice();
      expect(h.db().payments[0].state).toBe('partially_refunded');
      expect(h.db().order.state).toBe('finished');
      expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'paid_twice' })]);
    });

    it('completado a mano por otro canal y anulado después: también avisa', async () => {
      const h = await unconfirmed();
      await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
      await h.notice();
      expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'bank_transfer' });
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'paid_twice' })]);
    });

    it.each(['refund', 'direct'] as const)('la devolución normal (%s) no genera alerta, llegue el aviso durante o después', async (ask) => {
      const h = build();
      const accept = h.remote.onVoid;
      let during: Promise<unknown> | undefined;
      h.remote.onVoid = () => { during = h.notice(); return accept(); };
      await h[ask]();
      await during;
      await h.notice();
      expect(h.db().refunds).toEqual([expect.objectContaining({ state: 'completed' })]);
      expect(h.db().order.state).toBe('refunded');
      expect(h.alerts()).toEqual([]);
    });

    it('rechazada, reintentada y devuelta por Wompi: el intento «Fallido» no genera alerta', async () => {
      const h = build();
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No' } } });
      await h.refund().catch(() => undefined);
      h.remote.onVoid = accept;
      await h.refund();
      await h.notice();
      expect(h.db().refunds.map((r: any) => r.state)).toEqual(['failed', 'completed']);
      expect(h.alerts()).toEqual([]);
    });

    it.each([
      ['Wompi no confirma', () => new TypeError('socket hang up')],
      ['Wompi responde un rechazo', () => ({ status: 422, body: { error: { reason: 'Ya anulada' } } })],
    ])('si llega durante la devolución y %s, la constancia no se pierde', async (_name, reply) => {
      const h = build();
      h.remote.onVoid = () => { void h.notice(); return reply() as any; };
      expect((await h.refund()).state).toBe('processing');
      expect(h.db().refunds[0].gateway_response).toMatchObject({ gateway_reversed: true, stock_pending: true });
      expect(h.db().refunds[0].gateway_response).not.toHaveProperty('answer_due_at');
      expect(h.alerts()).toHaveLength(1);
      untouched(h);
      await h.resolve('completed');
      expect(h.db().stockReturned).toBe(2);
    });

    it.each([
      ['no confirma', () => new TypeError('socket hang up')],
      ['responde un rechazo', () => ({ status: 422, body: { error: { reason: 'Ya anulada' } } })],
    ])('lo mismo por la ruta de Vexi si Wompi %s', async (_name, reply) => {
      const h = build();
      h.remote.onVoid = () => { void h.notice(); return reply() as any; };
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
      await h.resolve('completed');
      expect(h.db().order.state).toBe('refunded');
    });

    it('si llega mientras la persona marca «Fallido», no se libera el saldo', async () => {
      const h = await unconfirmed();
      const read = h.prisma.refunds.findFirst.getMockImplementation();
      // La persona ya leyó el reembolso cuando entra el aviso.
      h.prisma.refunds.findFirst.mockImplementationOnce(async (args: any) => {
        const row = await read(args);
        const stale = structuredClone(row);
        await h.notice();
        return stale;
      });
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
      expect(h.db().refunds[0].state).toBe('processing');
    });

    it('con dos pagos en la orden, solo cuenta el reembolso del pago anulado', async () => {
      const h = await unconfirmed();
      await h.resolve('failed');
      h.db().payments.push({ ...h.db().payments[0], id: 101, transaction_id: 'wompi-tx-2' });
      await h.notice('wompi-tx-2');
      expect(h.db().refunds[0].state).toBe('failed');
      expect(h.alerts()).toEqual([
        expect.objectContaining({ payment_id: 101, refund_id: null, outcome: 'no_refund' }),
      ]);

      await h.notice();
      expect(h.db().refunds[0].state).toBe('processing');
      expect(h.alerts()[1]).toMatchObject({ payment_id: 100, refund_id: 900, outcome: 'to_close' });
      untouched(h);
    });

    it('el aviso de otro intento con la misma referencia no toca nada', async () => {
      const h = await unconfirmed();
      h.db().payments[0].gateway_reference = 'vendix_10_1_100';
      await h.notice('intento-duplicado', 'vendix_10_1_100');
      expect(h.db().refunds[0].gateway_response.gateway_reversed).toBeUndefined();
      expect(h.alerts()).toEqual([]);
      untouched(h);
    });

    it('sin ningún reembolso: avisa una vez, deja constancia y no cambia nada más', async () => {
      const h = build();
      h.db().payments[0].gateway_response = { recognized_sale: { amount: TOTAL } };
      await h.notice();
      await h.notice();
      untouched(h);
      expect(h.db().refunds).toEqual([]);
      expect(h.db().payments[0].gateway_response).toEqual({
        recognized_sale: { amount: TOTAL }, void_noticed_at: expect.any(String),
      });
      expect(h.alerts()).toEqual([expect.objectContaining({
        store_id: 10, order_id: 1, payment_id: 100, refund_id: null, amount: TOTAL, outcome: 'no_refund',
      })]);

      // Reembolsarla por «Pago original» la registra sin pedirla otra vez.
      h.remote.status = 'VOIDED';
      expect((await h.refund()).state).toBe('completed');
      expect(h.voids).toEqual([]);
      expect(h.db().order.state).toBe('refunded');
    });

    it.each([
      ['devolvió toda la venta', TOTAL * 2, 'paid_twice'],
      ['solo devolvió el otro pago', TOTAL, 'no_refund'],
    ])('si el reembolso está enlazado a otro pago y %s, avisa según lo que ya salió', async (_name, amount, outcome) => {
      const h = build();
      h.db().payments.push({ ...h.db().payments[0], id: 101, transaction_id: 'efectivo-1' });
      h.db().refunds.push({ id: 900, order_id: 1, payment_id: 101, amount, state: 'completed', refund_method: 'cash' });
      await h.notice();
      expect(h.db().refunds[0]).not.toHaveProperty('gateway_response');
      expect(h.alerts()).toEqual([expect.objectContaining({ payment_id: 100, refund_id: null, outcome })]);
      untouched(h);
    });
  });

  describe('plazo de espera de una devolución sin confirmar', () => {
    const unconfirmed = async (ask: 'refund' | 'direct' = 'refund') => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h[ask]();
      return h;
    };
    const { CASH, BANK_TRANSFER, STORE_CREDIT } = RefundPayoutChannel;

    it.each(['refund', 'direct'] as const)('(%s) no se libera como «Fallido» ni por otro canal, y dice cuánto falta', async (ask) => {
      const h = await unconfirmed(ask);
      const error = await h.resolveNow('failed').catch((e) => e);
      expect(error.errorCode).toBe('REFUND_GATEWAY_WAIT_001');
      expect(error.message).toContain(`Faltan ${LATE_VOID_WINDOW_MS / 60_000} minutos.`);
      for (const channel of [CASH, BANK_TRANSFER, STORE_CREDIT]) {
        await expect(h.resolveNow('completed', 900, channel)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_WAIT_001' });
      }
      expect(h.db().refunds[0].state).toBe('processing');
      expect(h.delivery.deliver).not.toHaveBeenCalled();
      intact(h);

      h.waitOver();
      await h.resolveNow('failed');
      expect(h.db().refunds[0].state).toBe('failed');
    });

    it('en el último minuto dice que falta 1 minuto', async () => {
      const h = await unconfirmed();
      h.db().refunds[0].gateway_response.late_void_until = new Date(Date.now() + 20_000).toISOString();
      expect((await h.resolveNow('failed').catch((e) => e)).message).toContain('Falta 1 minuto.');
    });

    it.each(['offline', 'hang'] as const)('sin poder consultar a Wompi (%s) también espera, y después no queda trabada', async (down) => {
      const h = await unconfirmed();
      h.remote[down] = true;
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_WAIT_001' });
      h.waitOver();
      await h.resolveNow('completed', 900, CASH);
      expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'cash' });
    });

    it('si Wompi la anula durante la espera, al consultarla solo se cierra por la pasarela, sin esperar', async () => {
      const h = await unconfirmed();
      h.remote.status = 'VOIDED';
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolveNow('completed');
      expect(h.db().refunds).toEqual([expect.objectContaining({ state: 'completed', refund_method: 'gateway' })]);
      expect(h.db().order.state).toBe('refunded');
    });

    it('el aviso que llega durante la espera alerta una vez y deja cerrarla de inmediato', async () => {
      const h = await unconfirmed();
      await h.notice();
      await h.notice();
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'to_close' })]);
      h.waitOver();
      await expect(h.resolveNow('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
      await h.resolveNow('completed');
      expect(h.db().order.state).toBe('refunded');
    });

    it('el reintento después de «Fallido» tiene su propia espera', async () => {
      const h = await unconfirmed();
      await h.resolve('failed');
      await h.refund();
      expect(h.db().refunds.map((r: any) => r.state)).toEqual(['failed', 'processing']);
      await expect(h.resolveNow('failed', 901)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_WAIT_001' });
      await h.resolve('failed', 901);
      expect(h.db().refunds.map((r: any) => r.state)).toEqual(['failed', 'failed']);
    });

    it('si el proceso murió sin respuesta, la espera ya había quedado guardada', async () => {
      const h = build();
      let claimed: any;
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => { claimed = structuredClone(h.db().refunds[0].gateway_response); return accept(); };
      await h.refund();
      expect(Date.parse(claimed.late_void_until) - Date.parse(claimed.answer_due_at)).toBe(LATE_VOID_WINDOW_MS);
    });

    it('dos personas la cierran a la vez por canales distintos: queda una sola salida', async () => {
      const h = await unconfirmed();
      h.waitOver();
      const results = await Promise.allSettled([
        h.resolveNow('completed', 900, CASH), h.resolveNow('completed', 900, BANK_TRANSFER),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(h.delivery.deliver).toHaveBeenCalledTimes(1);
      expect(h.db().stockReturned).toBe(2);
    });
  });

  describe('reembolsar por otro medio un pago que Wompi ya anuló', () => {
    const VOIDED = { errorCode: 'REFUND_PAYMENT_VOIDED_001' };
    const byCash = (h: ReturnType<typeof build>, over: Record<string, unknown> = {}) =>
      h.refundAll({ refund_method: 'cash', ...over });
    const oneUnit = { items: [{ order_item_id: 11, quantity: 1, inventory_action: 'restock' }], include_shipping: false };

    it.each(['cash', 'bank_transfer', 'store_credit'])('por «%s» exige confirmarlo y sin eso no registra nada', async (refund_method) => {
      const h = build();
      await h.notice();
      await expect(byCash(h, { refund_method })).rejects.toMatchObject(VOIDED);
      await expect(byCash(h, { refund_method, confirm_voided_payment: false })).rejects.toMatchObject(VOIDED);
      expect(h.db().refunds).toEqual([]);
      expect(h.db().stockReturned).toBe(0);
      intact(h);

      expect((await byCash(h, { refund_method, confirm_voided_payment: true })).state).toBe('completed');
      expect(h.history.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        type: 'refund_created', payload: expect.objectContaining({ voided_payment_confirmed: true }),
      }));
    });

    it('el resumen lo avisa antes de enviar, con el valor del pago', async () => {
      const h = build();
      expect(await h.preview({ refund_method: 'cash' })).not.toHaveProperty('voided_payment');
      await h.notice();
      expect((await h.preview({ refund_method: 'cash' })).voided_payment)
        .toMatchObject({ amount: TOTAL, code: 'REFUND_PAYMENT_VOIDED_001' });
    });

    it('sin la constancia nada cambia', async () => {
      const h = build();
      expect((await byCash(h)).state).toBe('completed');
      const created = h.history.record.mock.calls.find((call) => call[1].type === 'refund_created');
      expect(created[1].payload).not.toHaveProperty('voided_payment_confirmed');
    });

    it('por «Pago original» no hay nada que confirmar: Wompi no devuelve dos veces', async () => {
      const h = build();
      await h.notice();
      h.remote.status = 'VOIDED';
      expect((await h.refund()).state).toBe('completed');
      expect(h.voids).toEqual([]);
    });

    it('si el aviso entra mientras la persona envía, el servidor también lo rechaza', async () => {
      const h = build();
      const [, refund] = await Promise.allSettled([h.notice(), byCash(h)]);
      expect(refund).toMatchObject({ status: 'rejected', reason: VOIDED });
      expect(h.db().refunds).toEqual([]);
    });

    it('una parte en efectivo también lo exige', async () => {
      const h = build();
      await h.notice();
      await expect(byCash(h, oneUnit)).rejects.toMatchObject(VOIDED);
      expect((await byCash(h, { ...oneUnit, confirm_voided_payment: true })).state).toBe('completed');
    });

    it('si una parte ya había salido y luego Wompi anula, devolver el resto exige confirmarlo', async () => {
      const h = build();
      await byCash(h, oneUnit);
      await h.notice();
      await h.notice();
      expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'paid_twice' })]);
      await expect(byCash(h, oneUnit)).rejects.toMatchObject(VOIDED);
      expect((await byCash(h, { ...oneUnit, confirm_voided_payment: true })).state).toBe('completed');
      expect(h.db().order.state).toBe('refunded');
    });

    it('el aviso repetido después de confirmarlo no vuelve a alertar', async () => {
      const h = build();
      await h.notice();
      await byCash(h, { confirm_voided_payment: true });
      await h.notice();
      expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'no_refund' })]);
    });

    it('con dos pagos y uno solo anulado, avisa por el valor de ese pago', async () => {
      const h = build();
      h.db().payments[0].amount = 60000;
      h.db().payments.push({
        ...h.db().payments[0], id: 101, transaction_id: 'efectivo-1', amount: 40000,
        store_payment_method: { system_payment_method: { type: 'cash' } },
      });
      await h.notice();
      expect((await h.preview({ refund_method: 'cash' })).voided_payment?.amount).toBe(60000);
      await expect(byCash(h, oneUnit)).rejects.toMatchObject(VOIDED);

      // Cuando ese pago ya tiene su reembolso por la pasarela, el otro no pregunta.
      h.db().refunds.push({
        id: 900, order_id: 1, payment_id: 100, amount: 60000, state: 'completed', refund_method: 'gateway',
      });
      expect(await h.preview({ ...oneUnit, items: [], refund_method: 'cash' })).not.toHaveProperty('voided_payment');
    });

    it('dos personas a la vez: cada una necesita su propia confirmación', async () => {
      const h = build();
      await h.notice();
      const results = await Promise.allSettled([
        byCash(h, { ...oneUnit, confirm_voided_payment: true }), byCash(h, oneUnit),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect(results[1]).toMatchObject({ reason: VOIDED });
      expect(h.db().refunds).toHaveLength(1);
    });

    it('un reembolso abierto de ese pago no se cierra por otro medio aunque Wompi no responda', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
      h.db().payments[0].gateway_response = { void_noticed_at: new Date().toISOString() };
      h.remote.offline = true;
      await expect(h.resolve('completed', 900, RefundPayoutChannel.CASH))
        .rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolve('completed');
      expect(h.db().order.state).toBe('refunded');
    });
  });

  it('al completarla a mano, un intento en línea que sigue pendiente no queda «Reembolsado»', async () => {
    const h = build();
    h.db().payments.unshift({
      ...h.db().payments[0], id: 99, state: 'pending', transaction_id: 'intento-viejo', paid_at: null, amount: 0,
    });
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    await h.resolve('completed');
    expect(h.db().payments.map((p: any) => [p.id, p.state])).toEqual([[99, 'pending'], [100, 'refunded']]);
  });

  it('un reembolso antiguo en proceso, que ya había movido inventario, no lo repone otra vez', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.db().refunds[0].gateway_response = null;
    await h.resolve('completed');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(0);
  });

  it('no se puede cerrar a mano mientras Wompi responde', async () => {
    const h = build();
    const accept = h.remote.onVoid;
    let manual: Promise<any> | undefined;
    h.remote.onVoid = () => {
      manual = h.resolve('failed').catch((error) => error);
      return accept();
    };
    expect((await h.refund()).state).toBe('completed');
    expect((await manual).errorCode).toBe('REFUND_GATEWAY_ANSWERING_001');
    expect(h.db().stockReturned).toBe(2);
  });

  it('si el proceso murió tras reservar, vencido el plazo se cierra a mano y el producto vuelve', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    const claimed = (answer_due_at: number) => {
      h.db().refunds[0].gateway_response = {
        awaiting_gateway: true, stock_pending: true, answer_due_at: new Date(answer_due_at).toISOString(),
      };
    };
    claimed(Date.now() + 60_000);
    await expect(h.resolve('completed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_ANSWERING_001' });
    claimed(Date.now() - 1);
    h.remote.status = 'VOIDED';
    await h.resolve('completed');
    expect(h.db().stockReturned).toBe(2);
  });

  it('si Wompi no contesta, la llamada se corta por tiempo y no queda esperando', async () => {
    const h = build();
    h.remote.hang = true;
    const error = await h.refund().catch((e) => e);
    expect(error.errorCode).toBe('REFUND_GATEWAY_REJECTED_001');
    expect(error.message).toContain('timeout');
    intact(h);
  });

  it('si la anulación se corta por tiempo no se da por fallida', async () => {
    const h = build();
    h.remote.onVoid = () => {
      h.remote.hang = true;
      return new DOMException('The operation was aborted due to timeout', 'TimeoutError') as any;
    };
    expect((await h.refund()).state).toBe('processing');
  });

  it('si el pago ya estaba anulado en Wompi, se registra sin pedirlo otra vez', async () => {
    const h = build();
    h.remote.status = 'VOIDED';
    expect((await h.refund()).state).toBe('completed');
    expect(h.voids).toHaveLength(0);
    expect(h.db().order.state).toBe('refunded');
  });

  it('una devolución parcial no llega a Wompi: anularía la venta completa', async () => {
    const h = build();
    const error = await h.refund(1).catch((e) => e);
    expect(error.errorCode).toBe('REFUND_GATEWAY_FULL_ONLY_001');
    expect(h.voids).toHaveLength(0);
    expect(h.db().refunds).toHaveLength(0);
    intact(h);

    // La misma parte sí sale por otro medio, y lo que queda tampoco va a Wompi.
    expect((await h.refund(1, 'bank_transfer')).state).toBe('completed');
    expect(h.db().payments[0].state).toBe('partially_refunded');
    await expect(h.refund(1)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });
    expect(h.voids).toHaveLength(0);
  });

  it('una venta con dos pagos por Wompi no se devuelve anulando solo uno', async () => {
    const h = build();
    h.db().payments[0].amount = 60000;
    h.db().payments.push({ ...h.db().payments[0], id: 101, transaction_id: 'wompi-tx-2', amount: 40000 });
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });
    expect(h.voids).toHaveLength(0);
  });

  it('un intento en línea anterior sin aprobar ni se devuelve ni se marca', async () => {
    const h = build();
    h.db().payments.unshift({
      ...h.db().payments[0], id: 99, state: 'pending', transaction_id: 'intento-viejo', paid_at: null, amount: 0,
    });
    await h.refund();
    expect(h.db().payments.map((p: any) => [p.id, p.state])).toEqual([[99, 'pending'], [100, 'refunded']]);
    expect(h.db().refunds[0].payment_id).toBe(100);
  });

  it('si Wompi devolvió pero no se pudo cerrar, queda «En proceso» y no se pide otra vez', async () => {
    const h = build();
    h.prisma.orders.update.mockRejectedValueOnce(new Error('orden bloqueada'));
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
    expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
    intact(h);
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
    expect(h.voids).toHaveLength(1);

    // Al completarla a mano, el producto que no alcanzó a volver sí vuelve.
    expect(h.db().stockReturned).toBe(0);
    await h.resolve('completed');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(2);
  });

  it('si Wompi ya devolvió no se puede marcar «Fallido»: liberaría el saldo para devolver otra vez', async () => {
    const h = build();
    h.prisma.orders.update.mockRejectedValueOnce(new Error('orden bloqueada'));
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
    await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
    expect(h.db().refunds[0].state).toBe('processing');
    await expect(h.refund(2, 'bank_transfer')).rejects.toThrow();
  });

  it.each([RefundPayoutChannel.CASH, RefundPayoutChannel.BANK_TRANSFER, RefundPayoutChannel.STORE_CREDIT])(
    'si Wompi ya devolvió no se puede completar por «%s»: registraría una salida que no ocurrió',
    async (channel) => {
      const h = build();
      h.prisma.orders.update.mockRejectedValueOnce(new Error('orden bloqueada'));
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      await expect(h.resolve('completed', 900, channel)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      expect(h.db().refunds[0].state).toBe('processing');
      expect(h.delivery.deliver).not.toHaveBeenCalled();
      intact(h);

      await h.resolve('completed');
      expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'gateway' });
    },
  );

  it('si Wompi no confirmó, se puede completar por el canal con que se devolvió', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'bank_transfer' });
  });

  it('cerrar a mano tiene el mismo plazo que el cierre normal: mueve el mismo inventario', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    await h.resolve('completed');
    expect(h.prisma.$transaction).toHaveBeenLastCalledWith(
      expect.any(Function), { timeout: 20_000, maxWait: 5_000 },
    );
  });

  const stockAlwaysFails = (h: ReturnType<typeof build>) =>
    h.stock.updateStock.mockRejectedValue(new Error('bodega eliminada'));
  const closedWithoutStock = (h: ReturnType<typeof build>) => {
    expect(h.db().refunds).toHaveLength(1);
    expect(h.db().refunds[0]).toMatchObject({
      state: 'completed', gateway_response: { stock_pending: true, stock_error: 'bodega eliminada' },
    });
    expect(h.db().payments[0].state).toBe('refunded');
    expect(h.db().order.state).toBe('refunded');
    expect(h.db().stockReturned).toBe(0);
    expect(h.events('refund.completed')).toHaveLength(1);
    expect(h.voids).toHaveLength(1);
  };

  it('si Wompi devolvió y el inventario nunca se puede mover, el dinero se cierra y el inventario queda avisado', async () => {
    const h = build();
    stockAlwaysFails(h);
    expect(await h.refund()).toMatchObject({ state: 'completed', gateway_response: { gateway_reversed: true } });
    closedWithoutStock(h);
    await expect(h.refund(2, 'bank_transfer')).rejects.toThrow();
  });

  it('un fallo pasajero del inventario se reintenta: los productos vuelven una sola vez', async () => {
    const h = build();
    h.stock.updateStock.mockRejectedValueOnce(new Error('deadlock detected'));
    await h.refund();
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed' });
    expect(h.db().refunds[0].gateway_response).not.toHaveProperty('stock_pending');
    expect(h.db().stockReturned).toBe(2);
    expect(h.voids).toHaveLength(1);
    expect(h.events('refund.completed')).toHaveLength(1);
  });

  it('al cerrarla a mano, un fallo pasajero del inventario también se reintenta', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    h.stock.updateStock.mockRejectedValueOnce(new Error('deadlock detected'));
    await h.resolve('completed');
    expect(h.db().refunds[0]).toMatchObject({ state: 'completed', gateway_response: { stock_pending: false } });
    expect(h.db().stockReturned).toBe(2);
    expect(h.delivery.deliver).toHaveBeenCalledTimes(1);
  });

  it('sin confirmar y cerrada como «Completado», un inventario que nunca se puede mover tampoco la traba', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
    h.remote.status = 'VOIDED';
    stockAlwaysFails(h);
    expect(await h.resolve('completed')).toMatchObject({
      state: 'completed', gateway_response: { awaiting_gateway: false, stock_pending: true },
    });
    closedWithoutStock(h);
    expect(h.delivery.deliver).toHaveBeenCalledTimes(1);
  });

  describe('producto con serial', () => {
    const withSerials = (status: string) => {
      const h = build();
      h.db().serials = [1, 2].map((id) => ({ id, serial_number: `SN-${id}`, status: id === 1 ? status : 'sold' }));
      return h;
    };

    it.each(['in_stock', 'damaged'])('si un serial figura «%s» se avisa antes de pedir el dinero a Wompi', async (status) => {
      const h = withSerials(status);
      const error = await h.refund().catch((e) => e);
      expect(error.errorCode).toBe('REFUND_GATEWAY_SERIAL_001');
      expect(error.message).toContain('SN-1');
      expect(error.message).not.toContain('SN-2');
      expect(h.voids).toHaveLength(0);
      expect(h.db().refunds).toHaveLength(0);
      intact(h);

      // La salida que propone el mensaje sí funciona.
      expect((await h.refund(2, 'original_payment', 'no_return')).state).toBe('completed');
      expect(h.db().order.state).toBe('refunded');
    });

    it('vendido: vuelve a estar en stock', async () => {
      const h = withSerials('sold');
      expect((await h.refund()).gateway_response).not.toHaveProperty('stock_pending');
      expect(h.db().serials.map((serial: any) => serial.status)).toEqual(['in_stock', 'in_stock']);
      expect(h.db().stockReturned).toBe(2);
    });

    it('si el serial cambia mientras Wompi responde, el dinero se cierra igual y nada queda a medias', async () => {
      const h = withSerials('sold');
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => { h.db().serials[1].status = 'damaged'; return accept(); };
      expect(await h.refund()).toMatchObject({ state: 'completed', gateway_response: { stock_pending: true } });
      expect(h.db().order.state).toBe('refunded');
      expect(h.db().stockReturned).toBe(0);
      expect(h.db().serials.map((serial: any) => serial.status)).toEqual(['sold', 'damaged']);
    });
  });

  it('un pago que ya tuvo una devolución se rechaza sin dejar un reembolso fallido', async () => {
    const h = build();
    h.db().payments[0].state = 'partially_refunded';
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_PAYMENT_STATE_001' });
    expect(h.db().refunds).toHaveLength(0);
    expect(h.voids).toHaveLength(0);
  });

  it('en el peor caso las llamadas a Wompi terminan antes de los 60 s del proxy', async () => {
    const limits: number[] = [];
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms);
      return new AbortController().signal;
    });
    try {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
    } finally {
      timeout.mockRestore();
    }
    expect(limits).toHaveLength(6);
    const pauses = 3 * 1500;
    expect(limits.reduce((sum, ms) => sum + ms, pauses)).toBeLessThan(50_000);
  });

  it('si quedó «Fallido» pero Wompi sí devolvió, se reabre para no devolver dos veces', async () => {
    const h = build();
    const accept = h.remote.onVoid;
    h.remote.onVoid = () => { h.db().refunds[0].state = 'failed'; return accept(); };
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
    expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
    await expect(h.refund(2, 'cash')).rejects.toThrow();
    expect(h.db().stockReturned).toBe(0);
  });

  it('si alguien la cerró a mano mientras Wompi respondía, no se cierra dos veces', async () => {
    const h = build();
    const accept = h.remote.onVoid;
    h.remote.onVoid = () => { h.db().refunds[0].state = 'completed'; return accept(); };
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
    expect(h.db().stockReturned).toBe(0);
    expect(h.events('refund.completed')).toHaveLength(0);
  });

  describe('devolución total con impuesto incluido: el redondeo no la vuelve parcial', () => {
    const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
    const CASES: Array<[string, ReturnType<typeof sale>, number]> = [
      ['2 × 9.000 al 19 %', sale([{ price: 9000, qty: 2, rate: 0.19 }]), 1],
      ['3 × 12.000 al 19 %', sale([{ price: 12000, qty: 3, rate: 0.19 }]), 2],
      ['2 × 11.000 al 8 %', sale([{ price: 11000, qty: 2, rate: 0.08, type: 'inc' }]), 1],
      ['2 × 38.000 al 8 %', sale([{ price: 38000, qty: 2, rate: 0.08, type: 'inc' }]), 1],
      ['2 × 2.000 al 5 %', sale([{ price: 2000, qty: 2, rate: 0.05 }]), 1],
      ['100 × 2.000 al 19 % (varios centavos)', sale([{ price: 2000, qty: 100, rate: 0.19 }]), 27],
      ['372 × 2.000 al 19 % (más de un peso)', sale([{ price: 2000, qty: 372, rate: 0.19 }]), 101],
      ['varias líneas al 19, 8, 5 y 0 %', sale([
        { price: 9000, qty: 2, rate: 0.19 }, { price: 11000, qty: 2, rate: 0.08, type: 'inc' },
        { price: 12000, qty: 3, rate: 0.19 }, { price: 7000, qty: 3, rate: 0.05 }, { price: 4810, qty: 1, rate: 0 },
      ]), 4],
      ['con envío y propina', sale([{ price: 9000, qty: 2, rate: 0.19 }], { shipping: 8000, tip: 1800 }), 1],
      ['con descuento', sale([{ price: 9000, qty: 2, rate: 0.19 }], { discount: 1512.61 }), 1],
      ['con retención del cliente', sale([{ price: 9000, qty: 2, rate: 0.19 }], { withheld: 378.15 }), 1],
    ];

    it.each(CASES)('%s: Wompi recibe el pago completo y todo queda por lo que devolvió', async (_name, sold, gap) => {
      const h = build(sold);
      // Lo que calculan las líneas: es lo que hacía rechazar la devolución.
      const byLines = await h.preview({ refund_method: 'bank_transfer' });
      expect(cents(sold.order.grand_total) - cents(byLines.total_refund)).toBe(gap);

      const result = await h.refundAll();
      expect(result.state).toBe('completed');
      expect(h.voids).toHaveLength(1);
      expect(h.db().payments[0].state).toBe('refunded');
      expect(h.db().order.state).toBe('refunded');

      // Lo registrado = lo que devolvió Wompi, más la retención que se reversa.
      const row = h.db().refunds[0];
      expect(cents(row.amount) - cents(row.withholding_reversed)).toBe(cents(sold.paid));
      expect(cents(row.withholding_reversed)).toBe(cents(sold.withheld));
      // Base + impuesto + envío + propina cuadran al centavo: el redondeo va a la base.
      expect(cents(row.subtotal_refund) + cents(row.tax_refund) + cents(row.shipping_refund))
        .toBe(cents(row.amount) - cents(sold.order.tip_amount));
      expect(cents(row.tax_refund)).toBe(cents(byLines.tax_refund));
      // Las líneas no cambian: son las que recalcula la nota crédito.
      expect(h.db().refundItems.map((item: any) => cents(item.refund_amount)))
        .toEqual(byLines.items.map((item) => cents(item.refund_amount)));

      const [event] = h.events('refund.completed').map((call) => call[1]);
      const reversed = (event.withholding_reversal ?? [])
        .reduce((total: number, line: any) => total + cents(line.amount), 0);
      expect(cents(event.amount)).toBe(cents(sold.paid));
      expect(cents(event.subtotal) + cents(event.tax_amount) + cents(event.shipping) + cents(event.tip_amount))
        .toBe(cents(event.amount) + reversed);

      // No queda saldo que devolver por otro medio.
      h.db().order.state = 'finished';
      await expect(h.refundAll({ refund_method: 'cash' })).rejects.toThrow();
    });

    it('si se cierra a mano, el asiento también cuadra por lo que devolvió Wompi', async () => {
      const sold = sale([{ price: 9000, qty: 2, rate: 0.19 }], { shipping: 8000, tip: 1800 });
      const h = build(sold);
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refundAll();
      const d = (value: unknown) => new Prisma.Decimal(value as any);
      const row = h.db().refunds[0];
      const fiscal = buildManualRefundFiscalPayload(
        {
          grand_total: d(sold.order.grand_total), tip_amount: d(1800), tax_amount: d(sold.order.tax_amount),
          shipping_cost: d(8000), shipping_tax_amount: d(0), shipping_tax_type: null, order_items: sold.items as any,
        },
        {
          id: row.id, amount: d(row.amount), subtotal_refund: d(row.subtotal_refund), tax_refund: d(row.tax_refund),
          shipping_refund: d(row.shipping_refund), notes: null,
          refund_items: h.db().refundItems.map((item: any) => ({
            tax_amount: d(item.tax_amount), order_items: sold.items.find((line) => line.id === item.order_item_id) as any,
          })),
        },
        [],
      );
      expect(fiscal).toMatchObject({ amount: sold.paid, tip_amount: 1800, shipping: 8000, is_full_refund: true });
      expect(cents(fiscal.subtotal) + cents(fiscal.tax_amount) + 800000 + 180000).toBe(cents(sold.paid));
    });

    it('una parte real de 1 centavo menos no pasa por total', async () => {
      const withCent = sale([{ price: 9000, qty: 2, rate: 0.19 }, { price: 0.01, qty: 1, rate: 0 }]);
      const h = build(withCent);
      const onlyFirst = [{ order_item_id: 11, quantity: 2, inventory_action: 'restock' }];
      await expect(h.refundAll({ items: onlyFirst })).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });

      const tip = build(sale([{ price: 9000, qty: 2, rate: 0.19 }], { tip: 0.01 }));
      await expect(tip.refundAll({ tip_mode: 'none' })).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });

      const shipping = build(sale([{ price: 9000, qty: 2, rate: 0.19 }], { shipping: 0.01 }));
      await expect(shipping.refundAll({ include_shipping: false })).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });
      for (const each of [h, tip, shipping]) {
        expect(each.voids).toHaveLength(0);
        expect(each.db().refunds).toHaveLength(0);
      }
    });

    it('si el pago es mayor que la venta vigente (línea cancelada sin devolver), no se da por total', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }]));
      h.db().payments[0].amount = 18500;
      await expect(h.refundAll()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });
      expect(h.voids).toHaveLength(0);
    });

    it('tras devolver una unidad por transferencia, el resto no va a Wompi', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }]));
      const one = [{ order_item_id: 11, quantity: 1, inventory_action: 'restock' }];
      await h.refundAll({ items: one, refund_method: 'bank_transfer' });
      await expect(h.refundAll({ items: one })).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });
      expect(h.voids).toHaveLength(0);
    });

    it('tras un rechazo, reintentar la total vuelve a pedir el pago completo', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }]));
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      await expect(h.refundAll()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REJECTED_001' });
      h.remote.onVoid = accept;
      expect((await h.refundAll()).state).toBe('completed');
      expect(h.db().refunds.map((row: any) => [row.state, row.amount])).toEqual([['failed', 18000], ['completed', 18000]]);
    });

    it('por otro medio, la total sigue saliendo por lo que calculan las líneas', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }]));
      await h.refundAll({ refund_method: 'bank_transfer' });
      expect(h.db().refunds[0].amount).toBe(17999.99);
    });

    it('el resumen avisa antes de enviar que «Pago original» no sirve para una parte', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }], { shipping: 8000 }));
      const whole = await h.preview();
      expect(whole.total_refund).toBe(26000);
      expect(whole.original_payment_block).toBeUndefined();
      const code = async (over: Record<string, unknown>) => (await h.preview(over)).original_payment_block?.code;
      expect(await code({ include_shipping: false })).toBe('REFUND_GATEWAY_FULL_ONLY_001');
      // También si el resumen se pidió con otro método elegido.
      expect(await code({ include_shipping: false, refund_method: 'cash' })).toBe('REFUND_GATEWAY_FULL_ONLY_001');
      expect(await code({ refund_method: 'cash' })).toBeUndefined();
      // Sin entregar se rechaza al enviar: el resumen también lo dice antes.
      h.db().order.state = 'processing';
      expect(await code({})).toBeUndefined();
      h.db().items[0].delivered_at = null;
      expect(await code({})).toBe('REFUND_PRE_DELIVERY_GATEWAY_001');
      h.db().order.state = 'finished';
      h.db().payments[0].store_payment_method = { system_payment_method: { type: 'cash' } };
      expect(await code({ include_shipping: false })).toBeUndefined();
    });
  });

  describe('pago de la tienda en línea: el checkout lo crea sin identificador', () => {
    const REF = 'vendix_10_1_1766000000000';
    /** Como lo crea el checkout: pendiente, sin `transaction_id`, con la referencia del widget. */
    const checkout = () => {
      const h = build();
      Object.assign(h.db().payments[0], {
        state: 'pending', transaction_id: null, gateway_reference: REF, gateway_response: null, paid_at: null,
      });
      return h;
    };
    /** Ya aprobado antes de esta corrección: el identificador solo quedó en la respuesta. */
    const approvedBefore = (transaction_id: string | null = null, gateway_response: unknown = {
      transaction: { id: TX, status: 'APPROVED', reference: REF, payment_method_type: 'CARD' },
      recognized_sale: { amount: TOTAL },
    }) => {
      const h = build();
      Object.assign(h.db().payments[0], { transaction_id, gateway_reference: REF, gateway_response });
      return h;
    };

    it('al aprobarse guarda el identificador y «Pago original» le pide la devolución a Wompi', async () => {
      const h = checkout();
      await h.gatewayNotice('APPROVED', TX, REF);
      expect(h.db().payments[0]).toMatchObject({ state: 'succeeded', transaction_id: TX });
      expect((await h.preview()).original_payment_block).toBeUndefined();
      expect((await h.refund()).state).toBe('completed');
      expect(h.voids).toHaveLength(1);
      expect(h.db().order.state).toBe('refunded');
    });

    it('un intento rechazado no le deja su identificador', async () => {
      const h = checkout();
      h.db().order.state = 'created';
      await h.gatewayNotice('DECLINED', 'rechazada-1', REF).catch(() => undefined);
      expect(h.db().payments[0]).toMatchObject({ state: 'failed', transaction_id: null });
    });

    it.each([
      ['sin identificador', null],
      ['con uno provisional', 'TXN-1766000000000-AB12CD34E'],
    ])('aprobado antes de la corrección, %s: el resumen no lo bloquea y Wompi lo devuelve', async (_name, id) => {
      const h = approvedBefore(id);
      expect((await h.preview()).original_payment_block).toBeUndefined();
      expect(h.db().payments[0].transaction_id).toBe(id);
      expect((await h.refund()).state).toBe('completed');
      expect(h.voids).toHaveLength(1);
      expect(h.db().payments[0]).toMatchObject({ transaction_id: TX, state: 'refunded' });
    });

    it('dos clics a la vez sobre un pago sin identificador: solo uno llega a Wompi', async () => {
      const h = approvedBefore();
      const results = await Promise.allSettled([h.refund(), h.refund()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(h.voids).toHaveLength(1);
    });

    it.each([
      ['el identificador está en la respuesta', undefined],
      ['no consta en ninguna parte', {}],
    ])('si lo anulan desde Wompi y %s: avisa, lo guarda y en efectivo exige confirmarlo', async (_name, response) => {
      const h = approvedBefore(null, response);
      await h.notice(TX, REF);
      await h.notice(TX, REF);
      intact(h);
      expect(h.alerts()).toEqual([expect.objectContaining({ payment_id: 100, outcome: 'no_refund' })]);
      expect(h.db().payments[0]).toMatchObject({
        transaction_id: TX, gateway_response: { void_noticed_at: expect.any(String) },
      });
      await expect(h.refund(2, 'cash')).rejects.toMatchObject({ errorCode: 'REFUND_PAYMENT_VOIDED_001' });
      h.remote.status = 'VOIDED';
      expect((await h.refund()).state).toBe('completed');
      expect(h.voids).toEqual([]);
    });

    it('la anulación de otro intento se sigue ignorando', async () => {
      const h = approvedBefore();
      await h.notice('intento-duplicado', REF);
      expect(h.alerts()).toEqual([]);
      expect(h.db().payments[0].transaction_id).toBeNull();
    });

    it('si el personal lo registró en efectivo, anular el intento en línea no avisa nada', async () => {
      const h = approvedBefore(null, {});
      h.db().payments[0].store_payment_method.system_payment_method.type = 'cash';
      await h.notice(TX, REF);
      expect(h.alerts()).toEqual([]);
      expect(h.db().payments[0].transaction_id).toBeNull();
    });

    it.each([
      ['no consta', {}],
      ['es de un intento rechazado', { transaction: { id: TX, status: 'DECLINED', reference: REF } }],
      ['es de otra referencia', { transaction: { id: TX, status: 'APPROVED', reference: 'vendix_10_2_1' } }],
    ])('si el identificador %s, lo dice antes de enviar y no culpa a la pasarela', async (_name, response) => {
      const h = approvedBefore(null, response);
      expect((await h.preview()).original_payment_block).toMatchObject({ code: 'REFUND_GATEWAY_NOT_FOUND_001' });
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_FOUND_001' });
      expect(h.db().refunds).toEqual([]);
      expect(h.voids).toEqual([]);
      intact(h);
    });

    it('si ese identificador ya es de otro pago, no lo toma ni registra nada', async () => {
      const h = approvedBefore();
      h.prisma.payments.findFirst.mockResolvedValueOnce({ id: 101 });
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_FOUND_001' });
      expect(h.db().refunds).toEqual([]);
    });
  });

  describe('cancelar una orden sin ítems activos pagada por Wompi (QUI-1311)', () => {
    const CASH = RefundPayoutChannel.CASH;
    /** Todos los productos quitados después de pagar: el dinero sigue en la tienda. */
    const emptied = (state = 'processing') => {
      const h = build();
      // Wompi no la anula: solo así queda por devolver por otro medio.
      if (state === 'processing') {
        h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      }
      h.db().order.state = state;
      h.db().items[0].cancelled_at = new Date();
      return h;
    };
    const left = (h: ReturnType<typeof build>) =>
      h.db().refunds.map((row: any) => [Number(row.amount), row.state]);

    it('si Wompi la rechaza queda por devolver a mano y se cierra una sola vez', async () => {
      const h = emptied();
      const result = await cancel(h);
      expect(h.db().order.state).toBe('cancelled');
      expect(h.db().payments[0].state).toBe('cancelled');
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect(result.warnings.join(' ')).toContain('no devolvió');
      expect(h.voids).toHaveLength(1);
      expect(h.events('refund.completed')).toHaveLength(0);

      // Ni la orden ni Vexi pueden pedirla después; cancelar otra vez tampoco la repite.
      await expect(h.refund()).rejects.toBeDefined();
      await expect(h.direct()).rejects.toBeDefined();
      await expect(cancel(h)).rejects.toBeDefined();
      expect(h.voids).toHaveLength(1);

      expect((await h.resolve('completed', 900, CASH)).state).toBe('completed');
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.events('refund.completed')).toHaveLength(1);
      expect(h.db().order.state).toBe('cancelled');
      expect(h.db().stockReturned).toBe(0);
    });

    it('no se completa por «Pasarela de pago» si Wompi no ha devuelto nada, y queda la otra salida', async () => {
      const h = emptied();
      await cancel(h);
      await expect(h.resolve('completed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_STILL_APPROVED_002' });
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect((await h.resolve('completed', 900, CASH)).state).toBe('completed');
    });

    it('si Wompi no responde, se cierra por el medio con que se devolvió', async () => {
      const h = emptied();
      await cancel(h);
      h.remote.offline = true;
      expect((await h.resolve('completed', 900, CASH)).state).toBe('completed');
    });

    it.each([
      ['con el aviso de Wompi', true],
      ['sin que llegue el aviso', false],
    ])('anulada después en el panel de Wompi (%s): solo se cierra por la pasarela', async (_name, noticed) => {
      const h = emptied();
      await cancel(h);
      h.remote.status = 'VOIDED';
      if (noticed) {
        await h.notice();
        await h.notice();
        expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'to_close', refund_id: 900 })]);
      }
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      expect(h.db().refunds[0].gateway_response).toMatchObject({ gateway_reversed: true, manual_payout_required: true });
      expect((await h.resolve('completed')).state).toBe('completed');
      expect(h.events('refund.completed')).toHaveLength(1);
    });

    it('un pago en línea sin identificador también se consulta antes de cerrarlo', async () => {
      const h = emptied();
      Object.assign(h.db().payments[0], {
        transaction_id: null, gateway_reference: 'ref-1',
        gateway_response: { data: { transaction: { id: TX, status: 'APPROVED', reference: 'ref-1' } } },
      });
      await cancel(h);
      h.remote.status = 'VOIDED';
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
    });

    it('anulada en Wompi antes de cancelar: queda completada, sin pedir que la devuelvan a mano', async () => {
      const h = emptied();
      await h.notice();
      const result = await cancel(h);
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(result.warnings ?? []).toEqual([]);
      expect(h.voids).toHaveLength(0);
      expect(h.events('refund.completed')).toHaveLength(1);
    });

    it('devuelta a mano y anulada después en Wompi: avisa la posible devolución doble', async () => {
      const h = emptied();
      await cancel(h);
      await h.resolve('completed', 900, CASH);
      await h.notice();
      expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'paid_twice' })]);
    });

    it('con una devolución a Wompi sin confirmar no se cancela; al cerrarla, sí y sin otra salida', async () => {
      const h = emptied('delivered');
      h.remote.onVoid = () => new Error('se cortó');
      await h.direct().catch(() => undefined);
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      await expect(cancel(h)).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_REFUND_PENDING_001' });
      expect(h.db().order.state).toBe('delivered');

      h.remote.status = 'VOIDED';
      await h.resolve('completed');
      await cancel(h);
      expect(h.db().order.state).toBe('cancelled');
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.voids).toHaveLength(1);
    });

    describe('con los productos ya devueltos en efectivo y un pago por Wompi que entró tarde', () => {
      const late = () => {
        const h = emptied('refunded');
        const [online] = h.db().payments;
        Object.assign(online, { state: 'refunded', gateway_response: { reconciliation_required: true } });
        h.db().payments.push({
          ...online, id: 101, transaction_id: null, gateway_response: {},
          store_payment_method: { system_payment_method: { type: 'cash' } },
        });
        h.db().refunds.push({
          id: 800, order_id: 1, payment_id: 100, amount: TOTAL, subtotal_refund: TOTAL,
          state: 'completed', refund_method: 'cash',
        });
        return h;
      };
      const last = (h: ReturnType<typeof build>) => h.db().refunds.at(-1);
      const retry = (h: ReturnType<typeof build>): Promise<any> =>
        h.service.retryCancellationGatewayRefund(1, last(h).id, 3);

      it('cancelar le pide a Wompi el pago completo, una vez', async () => {
        const h = late();
        const result = await cancel(h);
        expect(h.voids).toHaveLength(1);
        expect(last(h)).toMatchObject({ payment_id: 100, amount: TOTAL, state: 'completed' });
        expect(h.db().refunds).toHaveLength(2);
        expect(result.warnings ?? []).toEqual([]);
        expect(h.db().payments[0].state).toBe('refunded');
      });

      it('si Wompi la rechaza, pedirla otra vez sí llega a Wompi y se cierra una vez', async () => {
        const h = late();
        const accept = h.remote.onVoid;
        h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
        await cancel(h);
        expect(last(h)).toMatchObject({ state: 'processing', gateway_response: { manual_payout_required: true } });
        h.remote.onVoid = accept;
        expect((await retry(h)).state).toBe('completed');
        expect(h.voids).toHaveLength(2);
        await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
        expect(h.voids).toHaveLength(2);
        expect(h.db().payments[0].state).toBe('refunded');
        expect(h.db().order.state).toBe('cancelled');
      });

      it('si solo falta devolver una parte, no llega a Wompi y consta que no se le puede pedir', async () => {
        const h = late();
        h.db().payments.pop();
        h.db().refunds[0].amount = h.db().refunds[0].subtotal_refund = TOTAL / 2;
        await cancel(h);
        expect(h.voids).toHaveLength(0);
        expect(last(h)).toMatchObject({
          amount: TOTAL / 2, state: 'processing',
          gateway_response: { manual_payout_required: true, gateway_cannot_return: true },
        });
        await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_REJECTED_001' });
        expect(h.voids).toHaveLength(0);
      });
    });

    it('ya devuelta por Wompi, cancelar solo cierra la orden', async () => {
      const h = emptied('delivered');
      await h.direct();
      await cancel(h);
      expect(h.db().order.state).toBe('cancelled');
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.voids).toHaveLength(1);
    });
  });

  /**
   * QUI-1360 — Como administrador, quiero que Vendix me diga cuando falta devolverle
   * al cliente lo que abonó con su saldo a favor, para no darlo por devuelto.
   */
  describe('cancelar una venta a crédito que se abonó con saldo a favor', () => {
    const credit = (abono: Record<string, unknown> = {}) => {
      const h = build();
      Object.assign(h.db().order, { state: 'processing', payment_form: '2', total_paid: 20000, remaining_balance: TOTAL - 20000 });
      Object.assign(h.db().items[0], { delivered_at: null, inventory_committed: false });
      h.db().payments = [];
      const receivable = {
        id: 90, status: 'partial', balance: TOTAL - 20000, cancelled_amount: 0,
        ar_payments: [{
          id: 31, payment_id: null, amount: 20000, payment_method: null,
          reference: 'Saldo a favor · pago en línea #77', refunds: null, ...abono,
        }],
      };
      h.prisma.accounts_receivable.findMany = jest.fn(async () => [receivable]);
      h.prisma.accounts_receivable.update = jest.fn(async ({ data }: any) => Object.assign(receivable, data));
      return h;
    };

    it('queda pendiente y avisado, y se cierra una vez con el medio real', async () => {
      const h = credit();
      const result = await cancel(h);
      expect(h.db().order.state).toBe('cancelled');
      expect(h.db().refunds).toEqual([expect.objectContaining({
        ar_payment_id: 31, amount: 20000, state: 'processing',
        gateway_response: expect.objectContaining({ manual_payout_required: true, customer_credit: true }),
      })]);
      expect(h.events('refund.completed')).toHaveLength(0);
      expect(h.events('refund.cancellation_unreturned').map((call) => call[1])).toEqual([
        expect.objectContaining({ amount: 20000, awaiting_gateway: false, customer_credit: true }),
      ]);
      expect(result.warnings).toEqual([expect.stringContaining('falta devolverle al cliente $20.000')]);

      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_UNRETURNED_001' });
      expect((await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER)).state).toBe('completed');
      expect(h.db().refunds[0].refund_method).toBe('bank_transfer');
      expect(h.events('refund.completed')).toHaveLength(1);
      await expect(h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER)).rejects.toBeDefined();
    });

    it('si la venta se reactivó y se volvió a cobrar, cerrarlo no la da por reembolsada', async () => {
      const h = credit({ amount: TOTAL });
      await cancel(h);
      Object.assign(h.db().order, { state: 'finished', total_paid: TOTAL, remaining_balance: 0 });
      h.db().payments = [{
        id: 101, order_id: 1, store_id: 10, state: 'succeeded', amount: TOTAL, paid_at: new Date(), gateway_response: {},
        store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
      }];
      await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
      expect(h.db().refunds[0].state).toBe('completed');
      expect(h.db().order.state).toBe('finished');
      expect(h.db().payments[0].state).toBe('succeeded');
    });

    it('un abono recibido por un medio de pago se cierra como siempre', async () => {
      const h = credit({ payment_method: 'bank_transfer', reference: 'TR-1' });
      const result = await cancel(h);
      expect(h.db().refunds[0].state).toBe('completed');
      expect(h.events('refund.completed')).toHaveLength(1);
      expect(result.warnings ?? []).toEqual([]);
    });
  });

  describe('cancelar antes de entregar una venta de contado pagada por Wompi', () => {
    /** Pagada en línea y todavía sin entregar. */
    const undelivered = () => {
      const h = build();
      h.db().order.state = 'processing';
      Object.assign(h.db().items[0], { delivered_at: null, inventory_committed: false });
      return h;
    };
    const left = (h: ReturnType<typeof build>) =>
      h.db().refunds.map((row: any) => [Number(row.amount), row.state]);

    it('le pide a Wompi la devolución completa y solo entonces queda devuelta', async () => {
      const h = undelivered();
      const result = await cancel(h);
      expect(h.voids).toHaveLength(1);
      expect(h.voids[0]).toMatchObject({ inTransaction: false, refund: 'processing', order: 'cancelled' });
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.db().refunds[0].refund_transaction_id).toBe(`void_${TX}`);
      expect(result.warnings ?? []).toEqual([]);
      expect(h.events('refund.completed')).toHaveLength(1);
    });

    it('si Wompi la rechaza, no queda como devuelta', async () => {
      const h = undelivered();
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      const result = await cancel(h);
      expect(h.voids).toHaveLength(1);
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect(h.events('refund.completed')).toHaveLength(0);
      expect(result.warnings.join(' ')).toContain('no devolvió');
    });

    const CASH = RefundPayoutChannel.CASH;
    const reject = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
    const retry = (h: ReturnType<typeof build>): Promise<any> =>
      h.service.retryCancellationGatewayRefund(1, 900, 3);
    const accepted = (h: ReturnType<typeof build>) => () => {
      h.remote.status = 'VOIDED';
      return { status: 201, body: { data: { status: 'APPROVED', transaction: { id: TX, status: 'VOIDED' } } } };
    };
    /** Cancelada con Wompi negándose: la devolución quedó abierta. */
    const refused = async () => {
      const h = undelivered();
      h.remote.onVoid = reject;
      await cancel(h);
      return h;
    };
    /** Una sola salida de dinero, un solo asiento y nada devuelto al inventario otra vez. */
    const returnedOnce = (h: ReturnType<typeof build>, asked: number) => {
      expect(h.voids).toHaveLength(asked);
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.events('refund.completed')).toHaveLength(1);
      expect(h.db().order.state).toBe('cancelled');
      expect(h.db().stockReturned).toBe(0);
    };

    it('un pago con PSE no se pide como anulado: queda abierto y se devuelve por otro medio una vez', async () => {
      const h = undelivered();
      h.remote.type = 'PSE';
      const result = await cancel(h);
      expect(h.voids).toHaveLength(0);
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect(result.warnings.join(' ')).toContain('no devolvió');
      await h.resolve('completed', 900, CASH);
      returnedOnce(h, 0);
    });

    it.each(['offline', 'hang'] as const)('sin conexión con Wompi (%s) no queda como devuelta', async (down) => {
      const h = undelivered();
      h.remote[down] = true;
      await cancel(h);
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect(h.events('refund.completed')).toHaveLength(0);
    });

    it('si Wompi no confirma, espera; al preguntar otra vez y constar anulada, no la pide de nuevo', async () => {
      const h = undelivered();
      h.remote.onVoid = () => new TypeError('socket hang up');
      const result = await cancel(h);
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect(h.db().refunds[0].gateway_response).toMatchObject({ awaiting_gateway: true });
      expect(result.warnings.join(' ')).toContain('no confirma');
      // Todavía puede salir por Wompi: no se deja pagar por otro medio.
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toBeDefined();
      h.remote.status = 'VOIDED';
      expect((await retry(h)).state).toBe('completed');
      returnedOnce(h, 1);
    });

    it('pedirla otra vez tras un rechazo: si Wompi acepta, queda devuelta una sola vez', async () => {
      const h = await refused();
      h.remote.onVoid = accepted(h);
      expect((await retry(h)).state).toBe('completed');
      returnedOnce(h, 2);
      expect(h.voids[1].inTransaction).toBe(false);
      await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
      returnedOnce(h, 2);
    });

    it('si Wompi la rechaza otra vez, lo dice y queda la salida por otro medio', async () => {
      const h = await refused();
      await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_REJECTED_001' });
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      await h.resolve('completed', 900, CASH);
      returnedOnce(h, 2);
    });

    it.each(['aprobado', 'sin conexión'])('con Wompi %s no se cierra como «Fallido»: nadie lo devolvería después', async (how) => {
      const h = await refused();
      h.remote.offline = how === 'sin conexión';
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_UNRETURNED_001' });
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      expect((await h.resolve('completed', 900, CASH)).state).toBe('completed');
      returnedOnce(h, 1);
    });

    it('si ya quedó devuelta y falla algo después, no avisa que falta por confirmar', async () => {
      const h = undelivered();
      h.history.record.mockImplementation(async (_tx: unknown, event: any) => {
        if (event.type === 'refund_resolved') throw new Error('base caída');
      });
      const result = await cancel(h);
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(result.warnings ?? []).toEqual([]);
      expect(h.events('refund.cancellation_unreturned')).toHaveLength(0);
    });

    it('dos personas la piden a la vez: solo una llega a Wompi', async () => {
      const h = await refused();
      h.remote.onVoid = accepted(h);
      const answers = await Promise.allSettled([retry(h), retry(h)]);
      expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      returnedOnce(h, 2);
    });

    it('mientras Wompi responde, nadie la puede pagar por otro medio', async () => {
      const h = await refused();
      let other: Promise<any> | undefined;
      h.remote.onVoid = () => {
        other ??= h.resolve('completed', 900, CASH).catch((error: unknown) => error);
        return accepted(h)();
      };
      await retry(h);
      expect((await other).errorCode).toBe('REFUND_GATEWAY_ANSWERING_001');
      returnedOnce(h, 2);
    });

    /** Ana cierra en efectivo; mientras Wompi le contesta que sigue aprobada, pasa `meanwhile`. */
    const payWhile = async (h: ReturnType<typeof build>, meanwhile: () => Promise<unknown>) => {
      const real = global.fetch;
      let first = true;
      global.fetch = jest.fn(async (url: any, init: any) => {
        const answer = await real(url, init);
        if (first) {
          first = false;
          await meanwhile();
        }
        return answer;
      }) as any;
      return h.resolve('completed', 900, CASH).catch((error: unknown) => error);
    };

    it('la pagan en efectivo y, durante la consulta a Wompi, otra persona la pide otra vez: no sale dos veces', async () => {
      const h = await refused();
      let release: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => { release = resolve; });
      let asked: Promise<any> | undefined;
      const ana = await payWhile(h, async () => {
        // La petición de Beto llega a Wompi y queda sin respuesta hasta que Ana termina.
        const reached = new Promise<void>((resolve) => {
          const real = global.fetch;
          global.fetch = jest.fn(async (url: any, init: any) => {
            if (init.method === 'POST') { resolve(); await answered; }
            return real(url, init);
          }) as any;
        });
        h.remote.onVoid = accepted(h);
        asked = retry(h);
        await reached;
      });
      expect(ana.errorCode).toBe('REFUND_GATEWAY_ANSWERING_001');
      release();
      expect((await asked).state).toBe('completed');
      expect(h.db().refunds[0].refund_method).toBe('gateway');
      expect(h.alerts()).toEqual([]);
      returnedOnce(h, 2);
    });

    it('si esa otra petición ya terminó sin confirmar, tampoco se paga en efectivo', async () => {
      const h = await refused();
      h.remote.onVoid = () => new TypeError('socket hang up');
      const ana = await payWhile(h, () => retry(h));
      expect(ana.errorCode).toBe('REF_RESOLUTION_CONFLICT_001');
      expect(left(h)).toEqual([[TOTAL, 'processing']]);
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_WAIT_001' });
    });

    it.each(['sin conexión', 'rechazo'])('un reintento fallido (%s) no borra la espera de una anulación sin respuesta', async (how) => {
      const h = undelivered();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await cancel(h);
      const { late_void_until } = h.db().refunds[0].gateway_response;
      if (how === 'rechazo') h.remote.onVoid = reject;
      else h.remote.offline = true;
      expect((await retry(h)).state).toBe('processing');
      expect(h.db().refunds[0].gateway_response).toMatchObject({ awaiting_gateway: true, late_void_until });
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_WAIT_001' });
      await expect(h.resolveNow('failed')).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_UNRETURNED_001' });

      // La primera anulación se confirma tarde: se cierra por la pasarela, una vez.
      h.remote.offline = false;
      h.remote.status = 'VOIDED';
      await h.notice();
      await expect(h.resolveNow('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolveNow('completed');
      expect(h.alerts().some(({ outcome }: any) => outcome === 'paid_twice')).toBe(false);
      returnedOnce(h, how === 'rechazo' ? 2 : 1);
    });

    it('vencida la espera, un reintento rechazado deja la salida por otro medio', async () => {
      const h = undelivered();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await cancel(h);
      h.waitOver();
      h.remote.onVoid = reject;
      await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REFUND_CANCELLED_REJECTED_001' });
      await h.resolveNow('completed', 900, CASH);
      returnedOnce(h, 2);
    });

    it('doble clic en cancelar: una sola orden cancelada y una sola devolución', async () => {
      const h = undelivered();
      const answers = await Promise.allSettled([cancel(h), cancel(h)]);
      expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      returnedOnce(h, 1);
    });

    it.each([true, false])('anulada en el panel de Wompi después del rechazo (aviso: %s): no se paga por otro medio', async (noticed) => {
      const h = await refused();
      h.remote.status = 'VOIDED';
      if (noticed) await h.notice();
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolve('completed');
      returnedOnce(h, 1);
    });

    it('anulada en el panel de Wompi antes de cancelar: queda devuelta sin pedirla', async () => {
      const h = undelivered();
      h.remote.status = 'VOIDED';
      await cancel(h);
      returnedOnce(h, 0);
    });

    it('el aviso de Wompi que llega después de devolverla no repite nada', async () => {
      const h = undelivered();
      await cancel(h);
      await h.notice();
      expect(h.alerts()).toEqual([]);
      returnedOnce(h, 1);
    });

    it('pago mixto: Wompi devuelve su parte y la transferencia queda por la suya', async () => {
      const h = undelivered();
      Object.assign(h.db().payments[0], { amount: 60000 });
      h.db().payments.push({
        ...h.db().payments[0], id: 101, amount: 40000, transaction_id: 'TRF-1',
        store_payment_method: { custom_config: {}, system_payment_method: { type: 'bank_transfer' } },
      });
      h.remote.onVoid = reject;
      await cancel(h);
      const byPayment = () => h.db().refunds.map((row: any) => [row.payment_id, Number(row.amount), row.state]);
      expect(byPayment()).toEqual([[100, 60000, 'processing'], [101, 40000, 'completed']]);
      expect(h.events('refund.completed')).toHaveLength(1);
      h.remote.onVoid = accepted(h);
      await retry(h);
      expect(byPayment()).toEqual([[100, 60000, 'completed'], [101, 40000, 'completed']]);
      expect(h.events('refund.completed')).toHaveLength(2);
    });

    it('si Wompi devolvió pero no se pudo guardar, consta y solo se cierra por la pasarela', async () => {
      const h = undelivered();
      const write = h.prisma.refunds.updateMany.getMockImplementation();
      let broken = true;
      h.prisma.refunds.updateMany.mockImplementation(async (args: any) => {
        if (broken && args.data.state === 'completed') { broken = false; throw new Error('base caída'); }
        return write(args);
      });
      await cancel(h);
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      expect(h.events('refund.cancellation_unreturned')).toHaveLength(1);
      await expect(retry(h)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await expect(h.resolve('completed', 900, CASH)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_CHANNEL_001' });
      await h.resolve('completed');
      returnedOnce(h, 1);
    });

    it('si la orden se reactivó y se cobró de nuevo, cerrar la devolución vieja no toca el cobro nuevo', async () => {
      const h = await refused();
      h.db().order.state = 'processing';
      h.db().payments.push({ ...h.db().payments[0], id: 101, state: 'succeeded', transaction_id: 'wompi-tx-2' });
      await h.resolve('completed', 900, CASH);
      expect(left(h)).toEqual([[TOTAL, 'completed']]);
      expect(h.db().order.state).toBe('processing');
      expect(h.db().payments[1].state).toBe('succeeded');
    });
  });

  describe('venta a crédito con un abono pagado por Wompi (unión con QUI-1361)', () => {
    const ABONO = 40000;
    /** Venta de $100.000 a dos cuotas: $40.000 abonados por Wompi y $60.000 por cobrar. */
    const credit = () => {
      const h = build();
      const db = h.db();
      Object.assign(db.order, {
        state: 'processing', payment_form: '2', total_paid: ABONO, remaining_balance: TOTAL - ABONO,
      });
      Object.assign(db.items[0], { delivered_at: null, inventory_committed: false });
      Object.assign(db.payments[0], {
        amount: ABONO,
        gateway_response: { payment_type: 'online', credit_payment_leg: true, credit_installment_id: 1, applied_amount: ABONO },
      });
      db.installments = [
        { id: 1, order_id: 1, installment_number: 1, amount: 50000, amount_paid: ABONO, remaining_balance: 10000, state: 'partial' },
        { id: 2, order_id: 1, installment_number: 2, amount: 50000, amount_paid: 0, remaining_balance: 50000, state: 'pending' },
      ];
      db.receivables = [{
        id: 30, source_id: 1, store_id: 10, source_type: 'credit_sale', original_amount: TOTAL,
        paid_amount: ABONO, balance: TOTAL - ABONO, cancelled_amount: 0, status: 'partial',
      }];
      const number = (data: any) => Object.fromEntries(Object.entries(data).map(
        ([key, value]) => [key, Prisma.Decimal.isDecimal(value) ? Number(value) : value],
      ));
      h.prisma.order_installments = {
        findMany: jest.fn(async () => h.db().installments.map((row: any) => ({ ...row }))),
        updateMany: jest.fn(async ({ data }: any) => {
          h.db().installments.forEach((row: any) => Object.assign(row, number(data)));
          return { count: h.db().installments.length };
        }),
      };
      h.prisma.accounts_receivable = {
        findMany: jest.fn(async () => h.db().receivables.map((row: any) => ({
          ...row, ar_payments: [{ id: 40, payment_id: 100, amount: ABONO, payment_method: 'wompi', refunds: null }],
        }))),
        update: jest.fn(async ({ data }: any) => Object.assign(h.db().receivables[0], number(data))),
      };
      return h;
    };
    /** Orden, cuotas, Cartera y pago, como los ve la tienda. */
    const books = (h: ReturnType<typeof build>) => {
      const { order, installments, receivables, payments } = h.db();
      return structuredClone({
        order: [order.state, order.total_paid, order.remaining_balance],
        installments: installments.map((row: any) => [row.amount_paid, row.remaining_balance, row.state]),
        receivable: [receivables[0].paid_amount, receivables[0].balance, receivables[0].status],
        payment: payments[0].state,
      });
    };
    const refunds = (h: ReturnType<typeof build>) =>
      h.db().refunds.map((row: any) => [Number(row.amount), row.state]);
    const accounting = (h: ReturnType<typeof build>) =>
      [...h.events('refund.completed'), ...h.events('credit_sale.voided')].length + h.delivery.deliver.mock.calls.length;
    /** La devuelta: la venta sigue activa debiendo lo mismo y solo cambia ese pago. */
    const expectReturnedOnce = (h: ReturnType<typeof build>, before: ReturnType<typeof books>) => {
      expect(books(h)).toEqual({ ...before, payment: 'refunded' });
      expect(refunds(h)).toEqual([[ABONO, 'completed']]);
    };
    /** Cancelar después cierra la deuda y no devuelve el abono otra vez. */
    const expectCancelsWithoutReturningAgain = async (h: ReturnType<typeof build>) => {
      await cancel(h);
      expect(books(h)).toMatchObject({ order: ['cancelled', ABONO, TOTAL - ABONO], payment: 'refunded' });
      expect(h.db().receivables[0]).toMatchObject({ balance: 0, status: 'cancelled' });
      expect(h.db().installments.map((row: any) => row.state)).toEqual(['cancelled', 'cancelled']);
      expect(refunds(h)).toEqual([[ABONO, 'completed']]);
      expect(h.events('credit_sale.voided')).toHaveLength(1);
      expect(h.voids).toHaveLength(1);
    };

    it('Wompi confirma al momento: se devuelve una vez y la venta sigue debiendo lo mismo', async () => {
      const h = credit();
      const before = books(h);
      expect(await h.direct()).toMatchObject({ success: true, status: 'succeeded' });
      expect(h.voids).toEqual([expect.objectContaining({ inTransaction: false, payment: 'succeeded', order: 'processing' })]);
      expectReturnedOnce(h, before);
      await expect(h.direct()).rejects.toBeDefined();
      await expectCancelsWithoutReturningAgain(h);
    });

    it('sin confirmar no cambia nada ni se puede cancelar; al confirmar se aplica una sola vez', async () => {
      const h = credit();
      const before = books(h);
      h.remote.onVoid = () => new TypeError('socket hang up');
      expect(await h.direct()).toMatchObject({ success: false, status: 'pending' });
      expect(books(h)).toEqual(before);
      expect(refunds(h)).toEqual([[ABONO, 'processing']]);

      await expect(cancel(h)).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_GATEWAY_REFUND_001' });
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      expect(books(h)).toEqual(before);
      expect(refunds(h)).toEqual([[ABONO, 'processing']]);
      expect(accounting(h)).toBe(0);

      // El aviso de Wompi solo deja constancia: lo cierra una persona.
      h.remote.status = 'VOIDED';
      await h.notice();
      expect(books(h)).toEqual(before);
      expect(accounting(h)).toBe(0);

      await h.resolve('completed');
      expectReturnedOnce(h, before);
      expect(h.delivery.deliver).toHaveBeenCalledTimes(1);
      await expect(h.resolve('completed')).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
      expect(h.delivery.deliver).toHaveBeenCalledTimes(1);
      expect(h.events('order.status_changed')).toHaveLength(0);
      await expectCancelsWithoutReturningAgain(h);
    });

    it('sin confirmar y devuelto por transferencia: queda igual y tampoco se devuelve otra vez', async () => {
      const h = credit();
      const before = books(h);
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.direct();
      await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
      expectReturnedOnce(h, before);
      await expectCancelsWithoutReturningAgain(h);
    });

    describe('QUI-1360: el pago devuelto traía dinero de más', () => {
      const SOBRANTE = 20000;
      /** Pagó $60.000 por Wompi y solo $40.000 cupieron en la deuda. */
      const withSurplus = () => {
        const h = credit();
        Object.assign(h.db().payments[0], {
          amount: ABONO + SOBRANTE, store_payment_method_id: 8,
          gateway_response: { credit_payment_leg: true, reconciliation_required: true, applied_amount: ABONO },
        });
        return h;
      };
      const surplusOut = (h: ReturnType<typeof build>) =>
        h.events('credit.surplus_resolved').map(([, event]: any) => [event.resolution.amount, event.resolution.method]);

      it.each([
        ['por la pasarela', RefundPayoutChannel.GATEWAY, 'original_payment'],
        ['por transferencia', RefundPayoutChannel.BANK_TRANSFER, 'bank_transfer'],
      ])('Wompi no confirma y se cierra a mano %s: el sobrante sale del saldo a favor una vez', async (_name, channel, method) => {
        const h = withSurplus();
        h.remote.onVoid = () => new TypeError('socket hang up');
        await h.direct();
        expect(surplusOut(h)).toEqual([]);
        if (channel === RefundPayoutChannel.GATEWAY) h.remote.status = 'VOIDED';
        await h.resolve('completed', 900, channel);
        expect(surplusOut(h)).toEqual([[SOBRANTE, method]]);
        expect(h.events('credit.surplus_resolved')[0][1]).toMatchObject({
          payment_id: 100, order_id: 1, store_id: 10, organization_id: 1, store_payment_method_id: 8,
          user_id: 3, surplus_amount: SOBRANTE,
        });
        await expect(h.resolve('completed', 900, channel)).rejects.toBeDefined();
        expect(surplusOut(h)).toHaveLength(1);
      });

      it('si se cierra como «Fallido», el sobrante sigue siendo del cliente', async () => {
        const h = withSurplus();
        h.remote.onVoid = () => new TypeError('socket hang up');
        await h.direct();
        await h.resolve('failed');
        expect(surplusOut(h)).toEqual([]);
      });

      it.each([
        ['Wompi lo anuló', RefundPayoutChannel.GATEWAY, [[SOBRANTE, 'original_payment']]],
        ['se le dio en efectivo solo lo que abonó', RefundPayoutChannel.CASH, []],
      ])('venta cancelada con el abono por devolver: %s', async (_name, channel, expected) => {
        const h = withSurplus();
        await cancel(h);
        expect(refunds(h)).toEqual([[ABONO, 'processing']]);
        expect(surplusOut(h)).toEqual([]);
        if (channel === RefundPayoutChannel.GATEWAY) h.remote.status = 'VOIDED';
        await h.resolve('completed', 900, channel);
        expect(surplusOut(h)).toEqual(expected);
      });

      it('anulado desde el panel de Wompi, sin reembolso en Vendix: el sobrante sale una vez y lo demás no cambia', async () => {
        const h = withSurplus();
        const before = books(h);
        await h.notice();
        await h.notice();
        expect(surplusOut(h)).toEqual([[SOBRANTE, 'original_payment']]);
        expect(h.events('credit.surplus_resolved')[0][1]).toMatchObject({
          payment_id: 100, order_id: 1, store_id: 10, organization_id: 1, store_payment_method_id: 8,
          user_id: null, surplus_amount: SOBRANTE,
        });
        expect(books(h)).toEqual(before);
        expect(refunds(h)).toEqual([]);
        expect(accounting(h)).toBe(0);
      });

      it('si ese sobrante ya se había devuelto en la tienda, el aviso no lo saca otra vez', async () => {
        const h = withSurplus();
        h.db().payments[0].gateway_response.surplus_resolutions = [{ kind: 'returned', amount: SOBRANTE, method: 'cash' }];
        await h.notice();
        expect(h.alerts()).toHaveLength(1);
        expect(surplusOut(h)).toEqual([]);
      });

      it('con el reembolso todavía abierto, el aviso espera a que se cierre', async () => {
        const h = withSurplus();
        h.remote.onVoid = () => new TypeError('socket hang up');
        await h.direct();
        h.remote.status = 'VOIDED';
        await h.notice();
        expect(surplusOut(h)).toEqual([]);
        await h.resolve('completed');
        expect(surplusOut(h)).toEqual([[SOBRANTE, 'original_payment']]);
      });

      it('cancelar una venta cuyo pago Wompi ya anuló también saca el sobrante', async () => {
        const h = withSurplus();
        h.db().payments[0].gateway_response.void_noticed_at = new Date().toISOString();
        await cancel(h);
        expect(refunds(h)).toEqual([[ABONO, 'completed']]);
        expect(surplusOut(h)).toEqual([[SOBRANTE, 'original_payment']]);
      });
    });

    it('si Wompi la rechaza, o se cierra como «Fallido», todo queda como estaba y se puede reintentar', async () => {
      const h = credit();
      const before = books(h);
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      expect(await h.direct()).toMatchObject({ success: false, status: 'failed' });
      expect(books(h)).toEqual(before);

      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.direct();
      await h.resolve('failed', 901);
      expect(books(h)).toEqual(before);
      expect(accounting(h)).toBe(0);

      h.remote.onVoid = accept;
      await h.direct();
      expect(books(h)).toEqual({ ...before, payment: 'refunded' });
      expect(refunds(h).map(([, state]: any) => state)).toEqual(['failed', 'failed', 'completed']);
    });

    it('cancelada, reactivada y vuelta a cancelar con el abono por devolver a mano: sigue siendo una sola devolución', async () => {
      const h = credit();
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      await cancel(h);
      expect(refunds(h)).toEqual([[ABONO, 'processing']]);
      expect(h.db().payments[0].state).toBe('cancelled');
      h.db().order.state = 'processing';
      await cancel(h);
      expect(h.db().order.state).toBe('cancelled');
      expect(refunds(h)).toEqual([[ABONO, 'processing']]);
      expect(h.voids).toHaveLength(1);
    });

    it('cancelar el crédito le pide el abono a Wompi una vez y lo deja devuelto', async () => {
      const h = credit();
      await cancel(h);
      expect(h.voids).toHaveLength(1);
      expect(refunds(h)).toEqual([[ABONO, 'completed']]);
      expect(h.db().receivables[0]).toMatchObject({ balance: 0, status: 'cancelled' });
      expect(h.events('credit_sale.voided')).toHaveLength(1);
    });

    it('desde la orden, «Pago original» avisa y no registra ni pide nada', async () => {
      const h = credit();
      h.db().order.state = 'delivered';
      h.db().items[0].delivered_at = new Date();
      const before = books(h);
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_ORIGINAL_MIXED_ONLINE_001' });
      expect(books(h)).toEqual(before);
      expect(h.db().refunds).toEqual([]);
      expect(h.voids).toHaveLength(0);
    });

    it('un crédito ya pagado del todo por Wompi pasa a «Reembolsada» solo al confirmarse', async () => {
      const h = credit();
      Object.assign(h.db().order, { state: 'delivered', total_paid: TOTAL, remaining_balance: 0 });
      Object.assign(h.db().payments[0], { amount: TOTAL });
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.direct();
      expect(h.db().order.state).toBe('delivered');
      h.remote.status = 'VOIDED';
      await h.resolve('completed');
      expect(h.db().order.state).toBe('refunded');
      expect(h.db().payments[0].state).toBe('refunded');
      expect(refunds(h)).toEqual([[TOTAL, 'completed']]);
    });
  });

  it('una respuesta sin confirmar espera el mismo bloqueo que el aviso de Wompi: la alerta no se pierde', async () => {
    const h = build();
    h.remote.onVoid = () => {
      h.prisma.$queryRaw.mockClear();
      return new TypeError('socket hang up');
    };
    await h.refund();
    const locks = h.prisma.$queryRaw.mock.calls.map(([sql]: any) => /FROM (\w+)/.exec(sql.join('?'))?.[1]);
    expect(locks[0]).toBe('orders');
    expect(locks.at(-1)).toBe('refunds');
    h.remote.status = 'VOIDED';
    await h.notice();
    expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'to_close', refund_id: 900 })]);
  });

  describe('el aviso de Wompi se cruza con otra escritura del mismo reembolso', () => {
    const rejected = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
    const lockedTables = (h: ReturnType<typeof build>) =>
      h.prisma.$queryRaw.mock.calls.map(([sql]: any) => /FROM (\w+)/.exec(sql.join('?'))?.[1]);
    /** Quien escribe sin el bloqueo gana justo antes de la escritura número `nth`. */
    const beforeWrite = (h: ReturnType<typeof build>, change: () => void, nth = 1) => {
      const write = h.prisma.refunds.updateMany.getMockImplementation();
      let calls = 0;
      h.prisma.refunds.updateMany.mockImplementation(async (args: any) => {
        calls += 1;
        if (calls === nth) change();
        return write(args);
      });
    };

    it.each(['refund', 'direct'] as const)('guardar un rechazo (%s) bloquea la orden y luego el reembolso', async (ask) => {
      const h = build();
      h.remote.onVoid = () => { h.prisma.$queryRaw.mockClear(); return rejected() as any; };
      await h[ask]().catch(() => undefined);
      expect(h.db().refunds[0].state).toBe('failed');
      expect(lockedTables(h).slice(0, 3)).toEqual(['orders', 'payments', 'refunds']);
    });

    it('primero el rechazo y luego el aviso: se reabre, avisa y no cabe devolverlo en efectivo', async () => {
      const h = build();
      h.remote.onVoid = rejected as any;
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REJECTED_001' });
      await h.notice();
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'to_close' })]);
      await expect(h.refund(2, 'cash')).rejects.toThrow();
    });

    it('primero el aviso y luego el rechazo: el rechazo no lo pisa y avisa una vez', async () => {
      const h = build();
      let notice: Promise<unknown> | undefined;
      h.remote.onVoid = () => { notice = h.notice(); return rejected() as any; };
      expect((await h.refund()).state).toBe('processing');
      await notice;
      expect(h.db().refunds[0].gateway_response).toMatchObject({ gateway_reversed: true });
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'to_close' })]);
      await expect(h.refund(2, 'cash')).rejects.toThrow();
    });

    it('si el reembolso cambia mientras se guarda el aviso, vuelve a leerlo y lo reabre', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
      beforeWrite(h, () => { h.db().refunds[0].state = 'failed'; });
      await h.notice();
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      expect(h.alerts()).toEqual([expect.objectContaining({ refund_id: 900, outcome: 'to_close' })]);
    });

    it('si nunca logra guardarlo en el reembolso, queda en el pago y avisa', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
      h.prisma.refunds.updateMany.mockImplementation(async () => ({ count: 0 }));
      await h.notice();
      expect(h.db().payments[0].gateway_response.void_noticed_at).toEqual(expect.any(String));
      expect(h.alerts()).toHaveLength(1);
    });

    it('si alguien cerró el reembolso mientras Wompi lo rechazaba, el rechazo no lo cambia', async () => {
      const h = build();
      h.remote.onVoid = () => {
        Object.assign(h.db().refunds[0], { state: 'completed', refund_method: 'cash' });
        return rejected() as any;
      };
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'completed', refund_method: 'cash' });
    });

    it.each(['refund', 'direct'] as const)('Wompi devolvió (%s) y alguien ya lo había pagado en efectivo: no pasa callado', async (ask) => {
      const h = build();
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => {
        Object.assign(h.db().refunds[0], { state: 'completed', refund_method: 'cash' });
        return accept();
      };
      await expect(h[ask]()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({
        state: 'completed', refund_method: 'cash', gateway_response: { gateway_reversed: true },
      });
      if (ask === 'refund') expect(h.alerts()).toEqual([expect.objectContaining({ outcome: 'paid_twice' })]);
    });

    it('por Vexi, si quedó «Fallido» pero Wompi sí devolvió, se reabre', async () => {
      const h = build();
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => { h.db().refunds[0].state = 'failed'; return accept(); };
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
    });

    it('cerrar a mano: si el aviso entra mientras se consulta a Wompi, no se borra ni se repite la alerta', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
      h.remote.status = 'VOIDED';
      const read = h.prisma.refunds.findFirst.getMockImplementation();
      h.prisma.refunds.findFirst.mockImplementationOnce(async (args: any) => {
        const stale = structuredClone(await read(args));
        await h.notice();
        return stale;
      });
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_REVERSED_001' });
      await h.notice();
      expect(h.alerts()).toHaveLength(1);
    });

    it('cerrar a mano: si otra persona lo cerró mientras se consultaba a Wompi, lo dice', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      await h.refund();
      h.remote.status = 'VOIDED';
      beforeWrite(h, () => { h.db().refunds[0].state = 'completed'; });
      await expect(h.resolve('failed')).rejects.toMatchObject({ errorCode: 'REF_RESOLUTION_CONFLICT_001' });
    });

    it('cancelar sin ítems: si el aviso entra mientras tanto, no pide devolverlo a mano', async () => {
      const h = build();
      h.db().order.state = 'processing';
      h.db().items[0].cancelled_at = new Date();
      let notice: Promise<unknown> | undefined;
      h.remote.onVoid = () => { notice ??= h.notice(); return rejected(); };
      const result = await cancel(h);
      await notice;
      expect(notice).toBeDefined();
      expect(h.db().refunds[0]).toMatchObject({ state: 'completed', gateway_response: { gateway_reversed: true } });
      expect(result.warnings ?? []).toEqual([]);
      expect(h.events('refund.completed')).toHaveLength(1);
    });
  });

  it('un cobro por retención (`GR-…`) no es una transacción de Wompi: no se consulta ni queda fallido', async () => {
    const h = build();
    h.db().payments[0].transaction_id = 'GR-10-21';
    await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_FOUND_001' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(h.db().refunds).toHaveLength(0);
    intact(h);
  });

  describe('la ruta de Vexi y la de la orden comparten la reserva', () => {
    it('Vexi reserva antes de llamar a Wompi, sin transacción abierta', async () => {
      const h = build();
      expect(await h.direct()).toMatchObject({ success: true, status: 'succeeded' });
      expect(h.voids).toEqual([
        { inTransaction: false, refund: 'processing', payment: 'succeeded', order: 'finished' },
      ]);
      expect(h.db().refunds).toEqual([expect.objectContaining({
        state: 'completed', amount: TOTAL, payment_id: 100,
        refund_method: 'original_payment', refund_transaction_id: `void_${TX}`,
      })]);
      expect(h.db().order.state).toBe('refunded');
    });

    it.each([
      ['Vexi primero', (h: any) => [h.direct(), h.refund()]],
      ['la orden primero', (h: any) => [h.refund(), h.direct()]],
      ['Vexi dos veces', (h: any) => [h.direct(), h.direct()]],
    ])('a la vez (%s): una sola llega a Wompi y queda un solo reembolso', async (_name, run) => {
      const h = build();
      const results = await Promise.allSettled<any>(run(h));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(h.voids).toHaveLength(1);
      expect(h.db().refunds.map((row: any) => row.state)).toEqual(['completed']);
    });

    it.each(['refund', 'direct'] as const)('mientras Wompi responde a una, la otra (%s) avisa que ya hay una en proceso', async (second) => {
      const h = build();
      const accept = h.remote.onVoid;
      let other: Promise<any> | undefined;
      h.remote.onVoid = () => {
        other ??= h[second]().catch((error: unknown) => error);
        return accept();
      };
      await (second === 'refund' ? h.direct() : h.refund());
      expect((await other).errorCode).toBe('REFUND_GATEWAY_IN_PROGRESS_001');
      expect(h.voids).toHaveLength(1);
      expect(h.db().refunds).toHaveLength(1);
    });

    it('sin confirmar queda «En proceso» y ninguna de las dos la pide otra vez', async () => {
      const h = build();
      h.remote.onVoid = () => new TypeError('socket hang up');
      expect(await h.direct()).toMatchObject({ success: false, status: 'pending' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { awaiting_gateway: true } });
      expect(h.db().refunds[0].gateway_response).not.toHaveProperty('answer_due_at');
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      await expect(h.refund()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      // Tampoco por otro medio: el saldo está reservado.
      await expect(h.refund(2, 'cash')).rejects.toThrow();
      intact(h);
    });

    it('si Wompi rechaza la de Vexi, queda «Fallido» y la orden puede reintentarla', async () => {
      const h = build();
      const accept = h.remote.onVoid;
      h.remote.onVoid = () => ({ status: 422, body: { error: { reason: 'No se puede anular' } } });
      expect(await h.direct()).toMatchObject({ success: false, status: 'failed' });
      intact(h);
      h.remote.onVoid = accept;
      expect((await h.refund()).state).toBe('completed');
      expect(h.db().refunds.map((row: any) => row.state)).toEqual(['failed', 'completed']);
    });

    it('si Wompi devolvió pero no se pudo guardar, queda constancia y no se pide otra vez', async () => {
      const h = build();
      h.prisma.refunds.updateMany.mockRejectedValueOnce(new Error('base caída'));
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_IN_PROGRESS_001' });
      expect(h.voids).toHaveLength(1);
    });

    it('si la orden no se puede marcar, el reembolso de Vexi no queda «Completado» y se cierra a mano', async () => {
      const h = build();
      h.prisma.orders.update.mockRejectedValueOnce(new Error('orden bloqueada'));
      await expect(h.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_NOT_CLOSED_001' });
      expect(h.db().refunds[0]).toMatchObject({ state: 'processing', gateway_response: { gateway_reversed: true } });
      intact(h);
      await h.resolve('completed');
      expect(h.db().refunds[0].state).toBe('completed');
      expect(h.db().order.state).toBe('refunded');
      expect(h.voids).toHaveLength(1);
    });

    it('una parte, un pago ya devuelto o una venta ya devuelta por otro medio no llegan a Wompi', async () => {
      const part = build();
      await expect(part.direct(TOTAL - 0.01)).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_FULL_ONLY_001' });

      const other = build();
      await other.refund(2, 'bank_transfer');
      await expect(other.direct()).rejects.toBeDefined();

      // Dos pagos: lo devuelto quedó enlazado al otro, pero ya cubrió la venta.
      const two = build();
      two.db().payments.push({ ...two.db().payments[0], id: 101, transaction_id: 'efectivo-1', amount: 1000 });
      two.db().refunds.push({ id: 900, order_id: 1, payment_id: 101, state: 'completed', amount: 50000, refund_method: 'cash' });
      await expect(two.direct()).rejects.toMatchObject({ errorCode: 'REFUND_GATEWAY_PAYMENT_STATE_001' });
      for (const h of [part, other, two]) expect(h.voids).toHaveLength(0);
    });

    it('con retención, el reembolso guarda el valor documental y reserva todo el saldo', async () => {
      const h = build(sale([{ price: 9000, qty: 2, rate: 0.19 }], { withheld: 378.15 }));
      await h.direct();
      expect(h.db().refunds[0]).toMatchObject({ amount: 18000, withholding_reversed: 378.15 });
    });
  });
});
