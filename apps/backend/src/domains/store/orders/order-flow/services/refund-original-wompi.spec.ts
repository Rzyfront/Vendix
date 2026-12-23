import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import { WompiProcessor } from '../../../payments/processors/wompi/wompi.processor';
import { WompiClientFactory } from '../../../payments/processors/wompi/wompi.factory';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { RefundPayoutChannel } from '../dto/resolve-refund.dto';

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

function build() {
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
  const prisma: any = {
    $queryRaw: jest.fn(async () => []),
    orders: {
      findFirst: jest.fn(async (args: any) => ({
        ...db.order,
        order_items: db.items,
        payments: db.payments.map((row: any) => ({ ...row })),
        refunds: db.refunds
          .filter((row: any) => (args?.select?.refunds?.where?.state
            ? row.state === args.select.refunds.where.state : row.state !== 'failed'))
          .map(refundView),
      })),
      update: jest.fn(async ({ data }: any) => Object.assign(db.order, data)),
    },
    order_items: { findMany: jest.fn(async () => db.items), findFirst: jest.fn(async () => null) },
    payments: {
      findFirst: jest.fn(async ({ where }: any) =>
        db.payments.find((row: any) => row.transaction_id === where.transaction_id) ?? null),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.payments.find((row: any) => row.id === where.id), data)),
    },
    ar_payments: { findFirst: jest.fn(async () => null) },
    accounts_receivable: { findMany: jest.fn(async () => []) },
    service_deposits: { findMany: jest.fn(async () => []) },
    stores: { findUnique: jest.fn(async () => ({ default_location_id: 5, organization_id: 1 })) },
    inventory_locations: { findFirst: jest.fn(async () => ({ id: 5 })) },
    withholding_calculations: { findMany: jest.fn(async () => []) },
    refunds: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: 900 + db.refunds.length, ...data };
        db.refunds.push(row);
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = db.refunds.find((r: any) => r.id === where.id && (!where.state || r.state === where.state));
        return row ? refundView(row) : null;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        refundView(Object.assign(
          db.refunds.find((row: any) => row.id === where.id && (!where.state || row.state === where.state)), data,
        ))),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.refunds.filter((row: any) => row.id === where.id && where.state.in.includes(row.state));
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        db.refunds.filter((row: any) => row.state === where.state).map(refundView)),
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
      amount_in_cents: db.payments.find((row: any) => row.transaction_id === TX).amount * 100,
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
  /** «Resolver manualmente» desde el historial de la orden. */
  const resolve = (
    state: 'completed' | 'failed', id = 900, channel = RefundPayoutChannel.GATEWAY,
  ): Promise<any> => service.manuallyResolveRefund(
    1, id, state, 'Revisado en Wompi', 3,
    ...(state === 'completed' ? ['COMP-1', channel] as const : []),
  );
  return {
    resolve, delivery, coverage,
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
    intact(h);

    h.remote.onVoid = accept;
    expect((await h.refund()).state).toBe('completed');
    expect(h.db().stockReturned).toBe(2);
  });

  it('sin confirmar y cerrada como «Completado»: ahí vuelve el producto y se marcan pago y orden', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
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

  it('sin confirmar y cerrada como «Completado», un inventario que nunca se puede mover tampoco la traba', async () => {
    const h = build();
    h.remote.onVoid = () => new TypeError('socket hang up');
    await h.refund();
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
});
