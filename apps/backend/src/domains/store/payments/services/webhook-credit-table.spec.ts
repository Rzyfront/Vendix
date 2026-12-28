import { WebhookHandlerService } from './webhook-handler.service';
import { GATEWAY_TABLE_PAYMENT_EVENT } from '../../tables/gateway-table-payment.event';
import { TableSessionsService } from '../../tables/table-sessions.service';

/**
 * QUI-1360 — como cajero, quiero que un pago en línea del comensal en una mesa a
 * crédito con abonos en Cuentas por cobrar deje la orden debiendo lo correcto,
 * para no cobrarle dos veces.
 */
const SETTLED = ['succeeded', 'captured', 'partially_refunded', 'refunded'];

function build(input: { amount: number; order?: Record<string, any>; abono?: number; payment?: Record<string, any>; others?: Array<Record<string, any>>; receivables?: Array<Record<string, any>> }) {
  const abono = input.abono ?? 40000;
  const others = input.others ?? [];
  const order: Record<string, any> = {
    id: 12, store_id: 3, order_number: 'M-12', customer_id: 5, state: 'delivered', payment_form: '2',
    active_financial_split_id: null, grand_total: 100000, subtotal_amount: 100000, discount_amount: 0, tax_amount: 0,
    shipping_cost: 0, shipping_tax_amount: 0, tip_amount: 0, order_items: [], currency: 'COP',
    stores: { organization_id: 2 }, total_paid: abono, remaining_balance: 100000 - abono, ...input.order,
  };
  const payment: Record<string, any> = {
    id: 77, order_id: 12, state: 'pending', amount: input.amount, withheld_amount: 0, paid_at: null,
    store_payment_method_id: 8, gateway_reference: 'vendix_3_12_1700000000000', gateway_response: {}, ...input.payment,
  };
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: 12, state: order.state }]),
    orders: {
      findUnique: jest.fn(async () => ({ ...order, payments: [...others, { ...payment }] })),
      update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    payments: {
      findFirst: jest.fn(async () => ({ ...payment })),
      findUnique: jest.fn(async () => ({
        ...payment, orders: { ...order }, store_payment_method: { system_payment_method: { type: 'wompi' } },
      })),
      findMany: jest.fn(async ({ where }: any) =>
        [...others, payment].filter((row) => SETTLED.includes(row.state) && where.id?.not !== row.id).map((row) => ({ ...row }))),
      update: jest.fn(async ({ data }: any) => Object.assign(payment, data)),
      updateMany: jest.fn(async ({ data }: any) => {
        Object.assign(payment, data);
        return { count: 1 };
      }),
    },
    accounts_receivable: { findMany: jest.fn(async () => input.receivables ?? []) },
    ar_payments: { findMany: jest.fn(async () => (abono ? [{ amount: abono }] : [])) },
    order_installments: { findMany: jest.fn(async () => []), update: jest.fn() },
    order_items: { findMany: jest.fn(async () => []) },
    table_sessions: { findFirst: jest.fn(async () => ({ id: 6 })) },
    order_events: { findFirst: jest.fn(async () => null) },
  };
  const events = { emit: jest.fn() };
  const handler = new WebhookHandlerService(
    { withoutScope: () => tx, $transaction: jest.fn((fn: any) => fn(tx)) } as any,
    events as any,
    { runInStoreContext: jest.fn((_store: number, fn: any) => fn()) } as any,
    {} as any, {} as any, {} as any, {} as any,
  );
  const cancelOrder = jest.fn();
  (handler as any).orderFlowService = { cancelOrder };
  const confirm = jest.spyOn(handler as any, 'confirmOrderPaid').mockResolvedValue(undefined);
  return {
    order, payment, confirm, cancelOrder,
    decline: () => (handler as any).updatePaymentStatus(payment.gateway_reference, 'failed',
      { transaction: { id: 'w-1', status: 'DECLINED' } }),
    approve: () => (handler as any).updatePaymentStatus(payment.gateway_reference, 'succeeded',
      { transaction: { id: 'w-1', status: 'APPROVED' } }),
    events: (name: string) => events.emit.mock.calls.filter(([event]) => event === name).map(([, data]) => data),
  };
}

describe('Pago en línea de lo que falta en una venta de contado (QUI-1360)', () => {
  const kept = { id: 70, order_id: 12, state: 'partially_refunded', amount: 60000, withheld_amount: 0 };
  const voided = { id: 71, order_id: 12, state: 'cancelled', amount: 40000, withheld_amount: 0 };
  const sale = {
    state: 'processing', payment_form: '1', grand_total: 50000, total_paid: 10000, remaining_balance: 40000,
    refunds: [{
      state: 'completed', amount: 50000,
      refund_items: [{ refund_amount: 50000, tax_amount: 0, order_items: { cancelled_at: new Date() } }],
    }],
  };

  it.each([[40000, 1], [30000, 0]])(
    '60.000 con 50.000 devueltos sin entregar y 40.000 anulados: %d en línea confirma solo si salda',
    async (amount, times) => {
      const h = build({ amount, abono: 0, order: sale, others: [kept, voided] });
      await h.approve();
      expect(h.confirm).toHaveBeenCalledTimes(times);
    },
  );
});

describe('Entregas automáticas: la mesa pagada en línea desde su QR (QUI-1458)', () => {
  const NOTICE = 'order.auto_delivery_requested';
  const check = (state: string) => ({ state, payment_form: '1', total_paid: 0, remaining_balance: 100000 });

  it('la cuenta abierta sigue en borrador: avisa una vez y solo entrega si ya no debe', async () => {
    const h = build({ amount: 100000, abono: 0, order: check('draft') });
    await h.approve();
    await h.approve(); // la pasarela repite su aviso
    expect(h.events(NOTICE)).toEqual([
      { store_id: 3, order_id: 12, trigger: 'added', whole_order: true, only_if_paid: true },
    ]);
    expect(h.order.remaining_balance).toBe(0);
  });

  it('un pago parcial deja saldo: el aviso no entrega nada', async () => {
    const h = build({ amount: 40000, abono: 0, order: check('draft') });
    await h.approve();
    expect(h.events(NOTICE)).toEqual([expect.objectContaining({ only_if_paid: true })]);
    expect(h.order.remaining_balance).toBe(60000);
  });

  it('si la orden se confirma con el pago, avisa la confirmación; un rechazo no avisa', async () => {
    const paid = build({ amount: 100000, abono: 0, order: check('pending_payment') });
    await paid.approve();
    expect(paid.confirm).toHaveBeenCalledTimes(1);
    expect(paid.events(NOTICE)).toEqual([]);

    const declined = build({ amount: 100000, abono: 0, order: check('draft') });
    await declined.decline();
    expect(declined.events(NOTICE)).toEqual([]);
  });
});

describe('Un cobro devuelto sin quitar productos no paga la venta (QUI-1360)', () => {
  const online = (id: number, amount: number, state = 'succeeded') =>
    ({ id, order_id: 12, state, amount, withheld_amount: 0 });
  const sale = (returned: number, refund: Record<string, unknown> = {}) => ({
    state: 'processing', payment_form: '1', total_paid: 0, remaining_balance: 100000,
    refunds: [{
      state: 'completed', amount: returned, payment_id: 70, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      refund_items: [], ...refund,
    }],
  });
  const shippingOnly = { shipping_refund: 5000 };

  it.each([
    ['30.000 + 30.000 con uno devuelto: entrar 10.000 no la paga', 10000, [online(70, 30000), online(71, 30000)], 30000, 0],
    ['cancelada, devuelta y reactivada: entrar 10.000 no la paga', 10000, [online(70, 100000, 'cancelled')], 100000, 0],
    ['cancelada, devuelta y reactivada: entrar los 100.000 sí la paga', 100000, [online(70, 100000, 'cancelled')], 100000, 1],
    ['cancelada por Wompi, devuelta y reactivada: entrar 10.000 no la paga', 10000, [online(70, 100000, 'refunded')], 100000, 0],
    ['cancelada por Wompi, devuelta y reactivada: entrar los 100.000 sí la paga', 100000, [online(70, 100000, 'refunded')], 100000, 1],
    ...['succeeded', 'partially_refunded', 'refunded'].flatMap((state) => [
      [`30.000 + 30.000 con uno devuelto (${state}): entrar 40.000 deja 70.000 y no la paga`, 40000, [online(70, 30000, state), online(71, 30000)], 30000, 0],
      [`30.000 + 30.000 con uno devuelto (${state}): entrar los 70.000 que faltan sí la paga`, 70000, [online(70, 30000, state), online(71, 30000)], 30000, 1],
    ] as Array<[string, number, Array<Record<string, any>>, number, number]>),
  ] as Array<[string, number, Array<Record<string, any>>, number, number]>)('%s', async (_name, amount, others, returned, times) => {
    const h = build({ amount, abono: 0, order: sale(returned), others });
    await h.approve();
    expect(h.payment.state).toBe('succeeded');
    expect(h.confirm).toHaveBeenCalledTimes(times);
  });

  it('mesa de contado que debe 70.000: pagar 70.000 en línea no avisa que sobró dinero', async () => {
    const h = build({ amount: 70000, abono: 0, order: sale(30000), others: [online(70, 30000), online(71, 30000)] });
    await h.approve();
    expect(h.events(GATEWAY_TABLE_PAYMENT_EVENT)).toEqual([expect.objectContaining({ overpaid: false })]);
  });

  // Lo devuelto deja de deberse, o no salió de un cobro: el resto sí la paga.
  it.each([
    ['solo el envío', sale(5000, shippingOnly)],
    ['solo la propina', { ...sale(5000), tip_amount: 5000 }],
    ['el vuelto de una ruta, que no sale de un cobro', sale(5000, { payment_id: null, subtotal_refund: 5000 })],
  ])('pagada completa después de devolver %s', async (_name, order) => {
    const h = build({ amount: 60000, abono: 0, order, others: [online(70, 40000, 'partially_refunded')] });
    await h.approve();
    expect(h.confirm).toHaveBeenCalledTimes(1);
  });

  it('un intento rechazado no cancela una venta pagada a la que se le devolvió una parte', async () => {
    const h = build({
      amount: 20000, abono: 0, order: { ...sale(20000), order_items: [{ quantity: 1, refunded_qty: 0, cancelled_at: null }] },
      others: [online(70, 100000, 'partially_refunded')],
    });
    await h.decline();
    expect(h.cancelOrder).not.toHaveBeenCalled();
  });
});

describe('Pago en línea en una mesa a crédito con abono en Cartera (QUI-1360)', () => {
  it('cuenta de 100.000 con 40.000 abonados: pagar 60.000 la deja en cero', async () => {
    const h = build({ amount: 60000 });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(h.events('payment.received')).toEqual([expect.objectContaining({ payment_id: 77, amount: 60000 })]);
    expect(h.events('credit.online_payment_unapplied')).toEqual([]);

    // Repetido por la pasarela: nada cambia.
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(h.events('payment.received')).toHaveLength(1);
  });

  it('un pago parcial baja solo su parte', async () => {
    const h = build({ amount: 30000 });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });

  it.each([[60000, 1], [30000, 0]])(
    'en una orden en proceso, %d confirma la venta solo si la salda',
    async (amount, times) => {
      const h = build({ amount, order: { state: 'processing' } });
      await h.approve();
      expect(h.order.remaining_balance).toBe(60000 - amount);
      expect(h.confirm).toHaveBeenCalledTimes(times);
    },
  );

  it('si paga el total anterior al abono, solo se aplica lo que debía y el resto queda a su favor', async () => {
    const h = build({ amount: 100000 });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(h.payment.gateway_response).toMatchObject({
      reconciliation_required: true, applied_amount: 60000, overpaid_amount: 40000,
    });
    expect(h.events('payment.received')).toEqual([expect.objectContaining({ amount: 60000 })]);
    expect(h.events('credit.online_payment_unapplied')).toEqual([
      expect.objectContaining({ payment_id: 77, order_id: 12, customer_id: 5, amount: 100000, unapplied_amount: 40000 }),
    ]);
    // Un solo aviso al personal: el del saldo a favor.
    expect(h.events(GATEWAY_TABLE_PAYMENT_EVENT)).toEqual([expect.objectContaining({ overpaid: false })]);
  });

  it('si la cuenta ya no debía nada, todo queda a favor del cliente', async () => {
    const h = build({ amount: 50000, abono: 100000 });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(h.events('payment.received')).toEqual([]);
    expect(h.events('credit.online_payment_unapplied')).toEqual([expect.objectContaining({ unapplied_amount: 50000 })]);
  });

  it('pagada, devuelta al cancelar y reactivada: no debe nada y un pago en línea queda entero a su favor', async () => {
    const h = build({
      amount: 100000, abono: 0, order: { total_paid: 0, remaining_balance: 0 },
      receivables: [{ paid_amount: 100000, balance: 0 }],
    });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 0, remaining_balance: 0 });
    expect(h.payment.gateway_response).toMatchObject({ reconciliation_required: true, applied_amount: 0 });
    expect(h.events('payment.received')).toEqual([]);
    expect(h.events('credit.online_payment_unapplied')).toEqual([expect.objectContaining({ unapplied_amount: 100000 })]);
  });

  describe('un cobro anulado que Wompi aprueba después', () => {
    const open = { total_paid: 0, remaining_balance: 100000 };

    it('queda recibido y por conciliar, sin bajar la deuda ni registrar una venta', async () => {
      const h = build({ amount: 60000, abono: 0, order: { ...open }, payment: { state: 'cancelled' } });
      await h.approve();
      expect(h.payment).toMatchObject({
        state: 'succeeded',
        gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' },
      });
      // Entra a los libros como saldo a favor del cliente, para devolverlo o aplicarlo.
      expect(h.payment.gateway_response).toMatchObject({ applied_amount: 0 });
      expect(h.order).toMatchObject(open);
      await h.approve();
      expect(h.order).toMatchObject(open);
      expect(h.events('payment.received')).toEqual([]);
      expect(h.events('credit.online_payment_unapplied')).toEqual([
        expect.objectContaining({ payment_id: 77, unapplied_amount: 60000, already_noticed: true }),
      ]);
      expect(h.events(GATEWAY_TABLE_PAYMENT_EVENT)).toHaveLength(1);
    });

    /** Lo que lee el personal, desde la aprobación de Wompi hasta el texto del aviso. */
    const noticeText = async (order: Record<string, any>) => {
      const h = build({ amount: 60000, abono: 0, order: { ...open, ...order }, payment: { state: 'cancelled' } });
      await h.approve();
      const createAndBroadcast = jest.fn();
      const tables = Object.assign(Object.create(TableSessionsService.prototype), {
        notificationsSseService: { push: jest.fn() }, notificationsService: { createAndBroadcast },
        logger: { warn: jest.fn() },
      });
      for (const event of h.events(GATEWAY_TABLE_PAYMENT_EVENT)) await tables.handleGatewayTablePayment(event);
      expect(createAndBroadcast).toHaveBeenCalledTimes(1);
      return createAndBroadcast.mock.calls[0][3] as string;
    };

    it.each([
      ['la cuenta sigue abierta', {}, 'después de anularse o rechazarse ese cobro.'],
      ['la cuenta ya no debía tanto', { total_paid: 90000, remaining_balance: 10000 }, 'ese cobro.'],
      ['la orden está cancelada', { state: 'cancelled' }, 'que ya estaba cancelada o reembolsada.'],
    ])('a crédito y %s: el aviso dice que quedó a favor, no que falta registrarlo', async (_name, order, text) => {
      const body = await noticeText(order);
      expect(body).toContain(`${text} Quedó como saldo a favor del cliente: devuélvelo o abónalo desde la orden.`);
      expect(body).not.toMatch(/contabilidad|sobran|Revisa/);
    });

    it('de contado el dinero sí falta por registrar y el aviso lo sigue diciendo', async () => {
      expect(await noticeText({ payment_form: '1' })).toMatch(/En contabilidad faltan .*60\.000.* por registrar\./);
    });

    it.each([[100000, 0], [40000, 60000]])(
      'un segundo pago por Wompi de %d se aplica entero y deja %d por cobrar',
      async (amount, remaining_balance) => {
        const h = build({
          amount, abono: 0, order: { ...open },
          others: [{
            id: 70, state: 'succeeded', amount: 60000, withheld_amount: 0, paid_at: new Date(),
            gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' },
          }],
        });
        await h.approve();
        expect(h.order).toMatchObject({ total_paid: amount, remaining_balance });
        // Cartera baja con este aviso: el mismo monto que la orden, sin sobrante.
        expect(h.events('payment.received')).toEqual([expect.objectContaining({ payment_id: 77, amount })]);
        expect(h.events('credit.online_payment_unapplied')).toEqual([]);
      },
    );
  });

  describe('QUI-1361: Wompi repite la aprobación de un pago que ya se había recibido', () => {
    const paid_at = new Date('2026-12-20T10:00:00Z');
    const returned = [
      ['anulado al cancelar la venta', { state: 'cancelled', gateway_response: {} }, 'cancelled'],
      ['anulado con la venta abierta', { state: 'cancelled', gateway_response: {} }, 'delivered'],
      ['con sobrante, devuelto al cancelar', {
        state: 'cancelled',
        gateway_response: { reconciliation_required: true, reconciliation_reason: 'table_overpaid', applied_amount: 60000 },
      }, 'cancelled'],
      ['reembolsado', { state: 'refunded', gateway_response: {} }, 'refunded'],
      ['reembolsado en parte', { state: 'partially_refunded', gateway_response: {} }, 'delivered'],
    ] as const;

    it.each(returned.flatMap(([name, row, state]) => ['1', '2'].map((form) => [name, form, row, state] as const)))(
      '%s (forma de pago %s): no vuelve a quedar recibido ni avisa a nadie',
      async (_name, payment_form, row, state) => {
        const h = build({
          amount: 100000, order: { state, payment_form },
          payment: { ...row, gateway_response: { ...row.gateway_response }, paid_at },
        });
        const before = structuredClone({ order: h.order, payment: h.payment });
        await h.approve();
        await h.approve();
        expect({ order: h.order, payment: h.payment }).toEqual(before);
        expect(h.confirm).not.toHaveBeenCalled();
        for (const name of ['payment.received', 'credit.online_payment_unapplied', GATEWAY_TABLE_PAYMENT_EVENT]) {
          expect(h.events(name)).toEqual([]);
        }
      },
    );
  });

  it('una mesa de contado con un pago de más sigue igual', async () => {
    const h = build({ amount: 120000, abono: 0, order: { payment_form: '1', total_paid: 0, remaining_balance: 100000 } });
    await h.approve();
    expect(h.order).toMatchObject({ total_paid: 120000, remaining_balance: 0 });
    expect(h.payment.gateway_response).not.toHaveProperty('applied_amount');
    expect(h.events('credit.online_payment_unapplied')).toEqual([]);
    expect(h.events(GATEWAY_TABLE_PAYMENT_EVENT)).toEqual([
      expect.objectContaining({ overpaid: true, overpaid_amount: 20000 }),
    ]);
  });
});
