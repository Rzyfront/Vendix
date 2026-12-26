import { RequestContextService } from '@common/context/request-context.service';
import { PaymentsService } from './payments.service';
import { PaymentGatewayService } from './services/payment-gateway.service';
import { PaymentValidatorService } from './services/payment-validator.service';

/**
 * Como cajero, quiero que un abono cobrado con Vex o por mostrador baje el saldo del
 * pedido, y poder cobrar la venta que quedó creada si la caja se cerró a la mitad.
 */
type Row = Record<string, any>;

function build(input: { order?: Row; payments?: Row[]; refunds?: Row[]; writeOffs?: number[]; abonos?: number[]; method?: string } = {}) {
  let db = {
    order: {
      id: 1, store_id: 3, state: 'created', payment_form: '1', currency: 'COP', grand_total: 100000,
      tip_amount: 0, total_paid: 0, remaining_balance: 0, service_session_id: null,
      order_items: [{ quantity: 1 }], stores: { organization_id: 2 }, ...input.order,
    } as Row,
    payments: (input.payments ?? []).map((row, i) => ({ id: i + 1, withheld_amount: 0, ...row })) as Row[],
  };
  const matches = (row: Row, where: Row = {}) =>
    (where.id === undefined || (typeof where.id === 'object' ? row.id !== where.id.not : row.id === where.id)) &&
    (where.state === undefined || (where.state.in ? where.state.in.includes(row.state) : row.state === where.state));
  const order = (args: Row = {}) => ({
    ...db.order,
    refunds: input.refunds ?? [],
    payments: db.payments.filter((row) => matches(row, args.include?.payments?.where)).map((row) => ({ ...row })),
  });
  const prisma: Row = {
    orders: {
      findUnique: jest.fn(async (args: Row) => order(args)),
      findFirst: jest.fn(async (args: Row) => order(args)),
      update: jest.fn(async ({ data }: Row) => Object.assign(db.order, data)),
    },
    payments: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: db.payments.length + 1, withheld_amount: 0, ...data };
        db.payments.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: Row) => Object.assign(db.payments.find((row) => row.id === where.id)!, data)),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const rows = db.payments.filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
      findMany: jest.fn(async ({ where }: Row) => db.payments.filter((row) => matches(row, where)).map((row) => ({ ...row }))),
    },
    store_payment_methods: {
      findFirst: jest.fn(async () => ({ system_payment_method: { is_active: true } })),
      findUnique: jest.fn(async () => ({
        id: 8, state: 'enabled', system_payment_method: { type: input.method ?? 'cash', processing_mode: 'DIRECT', is_active: true },
      })),
    },
    stores: { findUnique: jest.fn(async () => ({ id: 3 })) },
    order_events: { findMany: jest.fn(async () => (input.writeOffs ?? []).map((amount) => ({ amount }))) },
    accounts_receivable: { findMany: jest.fn(async () => []) },
    ar_payments: { findMany: jest.fn(async () => (input.abonos ?? []).map((amount) => ({ amount }))) },
    order_installments: { findMany: jest.fn(async () => []), update: jest.fn() },
    $queryRaw: jest.fn(async () => [{ id: 1, state: db.order.state }]),
  };
  // Si algo falla adentro, nada de lo escrito queda.
  // Los pagos toman el candado del pedido: las transacciones van una tras otra.
  let last: Promise<unknown> = Promise.resolve();
  prisma.$transaction = jest.fn((run: any) => {
    const next = last.then(() => transaction(run));
    last = next.catch(() => undefined);
    return next;
  });
  const transaction = async (run: any) => {
    const before = structuredClone(db);
    try {
      return await run(prisma);
    } catch (error) {
      db = before;
      throw error;
    }
  };
  const record = jest.fn();
  const gateway = new PaymentGatewayService(
    prisma as any, new PaymentValidatorService(prisma as any), {} as any, undefined, { record } as any,
  );
  gateway.registerProcessor(input.method ?? 'cash', {
    isEnabled: () => true,
    processPayment: jest.fn(async () => ({ success: true, status: 'succeeded' })),
  } as any);
  const getActiveSession = jest.fn(async (): Promise<Row | null> => ({ id: 5 }));
  const service: any = Object.create(PaymentsService.prototype);
  Object.assign(service, {
    settingsService: { getSettings: async () => ({ pos: { cash_register: { enabled: true } } }) },
    sessionsService: { getActiveSession },
    movementsService: { recordSaleMovement: jest.fn() },
  });
  return {
    get order() { return db.order; },
    get payments() { return db.payments; },
    getActiveSession,
    record,
    recordSale: service.movementsService.recordSaleMovement as jest.Mock,
    charge: (amount: number, onSucceeded = service.counterSaleOptions(jest.fn()).onSucceeded) => gateway.processPayment(
      { orderId: 1, storeId: 3, storePaymentMethodId: 8, amount, currency: 'COP', idempotencyKey: 'k' } as any,
      { onSucceeded },
    ),
  };
}

beforeEach(() => {
  jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
});
afterEach(() => jest.restoreAllMocks());

describe('Abono cobrado por mostrador: el saldo del pedido baja (vexr-1)', () => {
  it.each([
    ['contado', {}, 40000, 40000, 60000, []],
    ['contraentrega', { state: 'shipped', remaining_balance: 100000 }, 40000, 40000, 60000, []],
    ['con propina y envío en el total', { grand_total: 115000, tip_amount: 5000, shipping_cost: 10000 }, 40000, 40000, 75000, []],
    ['pagado completo', {}, 100000, 100000, 0, []],
    // La ruta condonó 30.000 que no entregó: siguen sin cobrarse.
    ['ruta «solo lo entregado»', { state: 'delivered', remaining_balance: 70000 }, 40000, 40000, 30000, [30000]],
    // El saldo guardado quedó atrás: el total subió al asignar el envío.
    ['pedido por WhatsApp con envío asignado después', { grand_total: 110000, remaining_balance: 100000 }, 40000, 40000, 70000, []],
    ['envío asignado y ruta «solo lo entregado»', { state: 'delivered', grand_total: 110000, remaining_balance: 70000 }, 40000, 40000, 40000, [30000]],
  ] as Array<[string, Row, number, number, number, number[]]>)('%s', async (_name, order, amount, total_paid, remaining_balance, writeOffs) => {
    const h = build({ order, writeOffs });
    await h.charge(amount);
    expect(h.order).toMatchObject({ total_paid, remaining_balance });
    expect(h.recordSale).toHaveBeenCalledTimes(1);
  });

  it('dos abonos seguidos suman, y el que se pasa del saldo se rechaza', async () => {
    const h = build();
    await h.charge(40000);
    await h.charge(30000);
    expect(h.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
    await expect(h.charge(30001)).rejects.toBeDefined();
    expect(h.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });

  it('mesa con consumo después del abono: el segundo abono no borra lo consumido', async () => {
    const h = build();
    await h.charge(40000);
    h.order.grand_total = 150000;
    await h.charge(60000);
    expect(h.order).toMatchObject({ total_paid: 100000, remaining_balance: 50000 });
  });

  it('no recibe lo que la ruta condonó', async () => {
    const h = build({ order: { state: 'delivered', remaining_balance: 70000 }, writeOffs: [30000] });
    await expect(h.charge(100000)).rejects.toBeDefined();
    expect(h.payments).toEqual([]);
    await h.charge(70000);
    expect(h.order).toMatchObject({ total_paid: 70000, remaining_balance: 0 });
  });

  it('dos cobros del mismo saldo a la vez: entra uno solo', async () => {
    const h = build();
    const results = await Promise.allSettled([h.charge(100000), h.charge(100000)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(h.payments).toHaveLength(1);
  });

  // La tienda en línea deja un pago pendiente por el total: ese pedido se cobra con
  // «Pagar», no con un abono de mostrador.
  it('contraentrega de la tienda en línea: el pago pendiente ocupa el saldo', async () => {
    const h = build({ order: { remaining_balance: 100000 }, payments: [{ state: 'pending', amount: 100000 }] });
    await expect(h.charge(40000)).rejects.toBeDefined();
    expect(h.order).toMatchObject({ remaining_balance: 100000 });
  });

  it('a crédito cuenta también lo abonado en Cartera', async () => {
    const h = build({ order: { payment_form: '2', total_paid: 20000, remaining_balance: 80000 }, abonos: [20000] });
    await h.charge(30000);
    expect(h.order).toMatchObject({ total_paid: 50000, remaining_balance: 50000 });
  });

  it('con un cobro devuelto sin quitar productos se pueden cobrar los 70.000 que faltan', async () => {
    const h = build({
      order: { state: 'pending_payment', total_paid: 30000, remaining_balance: 70000 },
      payments: [{ state: 'succeeded', amount: 30000 }, { state: 'succeeded', amount: 30000 }],
      refunds: [{
        state: 'completed', amount: 30000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
      }],
    });
    await h.charge(40000);
    // Todavía faltan 30.000: no pasa a «Procesando» como si estuviera pagado.
    expect(h.order).toMatchObject({ state: 'pending_payment', total_paid: 70000, remaining_balance: 30000 });
    await h.charge(30000);
    expect(h.order).toMatchObject({ state: 'processing', total_paid: 100000, remaining_balance: 0 });
  });
});

describe('La caja se cierra durante la venta (pre-vex-flujo)', () => {
  it.each(['cash', 'card', 'voucher', 'bank_transfer'])('%s: el cobro queda anulado y el pedido se cobra al abrir otra caja', async (method) => {
    const h = build({ method });
    h.getActiveSession.mockResolvedValueOnce(null);

    await expect(h.charge(100000)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
    expect(h.payments).toMatchObject([
      { state: 'cancelled', gateway_response: { cancel_reason: 'CASH_SESSION_REQUIRED_001' } },
    ]);
    expect(h.order).toMatchObject({ state: 'created', total_paid: 0 });
    // El historial explica el pago anulado.
    expect(h.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orderId: 1, storeId: 3, type: 'payment_cancelled', paymentId: 1, payload: { reason: 'La caja se cerró antes de registrar el cobro' },
    }));

    await h.charge(100000);
    expect(h.payments.map((row) => row.state)).toEqual(['cancelled', 'succeeded']);
    expect(h.order).toMatchObject({ state: 'processing', total_paid: 100000, remaining_balance: 0 });
    expect(h.recordSale).toHaveBeenCalledTimes(1);
  });

  it('el monedero ya movió el dinero: su cobro no se anula', async () => {
    const h = build({ method: 'wallet' });
    await expect(h.charge(100000, async () => { throw new Error('sin registrar'); })).rejects.toBeDefined();
    expect(h.payments.map((row) => row.state)).toEqual(['pending']);
  });
});
