import { Prisma } from '@prisma/client';
import { OrderFlowService } from './order-flow.service';

/**
 * Como cajero, quiero que al cancelar un producto de una venta a crédito el
 * cliente deje de deberlo en todas partes: la orden, las cuotas y Cuentas por
 * cobrar muestran lo mismo.
 *
 * La base es un doble en memoria; corren los tres caminos reales.
 */
const ORDER = 1;
const STORE = 4;
const A = 201;
const B = 202;

const plain = (data: any) =>
  Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      Prisma.Decimal.isDecimal(value) ? Number(value) : value,
    ]),
  );
const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
    if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not;
    return key in row ? row[key] === cond : true;
  });

interface Opts {
  order?: Record<string, unknown>;
  delivered?: boolean;
  /** Valor de cada cuota (capital + interés). */
  installments?: Array<{ capital: number; interest?: number; paid?: number; state?: string }>;
  receivable?: boolean;
  receivableStatus?: string;
  quantityA?: number;
  /** Crédito libre: lo que se financió, sin cuotas. */
  free?: number;
}

/** A: 30.000 + IVA 5.700. B: 50.000 + INC 4.000. Total sin envío: 89.700. */
function build(o: Opts = {}) {
  const line = (id: number, price: number, tax: number, type: string, quantity = 1) => ({
    id,
    order_id: ORDER,
    product_id: id,
    product_variant_id: null,
    product_name: `P${id}`,
    quantity,
    unit_price: price / quantity,
    price_unit_quantity: null,
    total_price: price,
    discount_amount: null,
    tax_rate: null,
    tax_amount_item: tax / quantity,
    stock_units_consumed: null,
    inventory_committed: o.delivered === true,
    weight: null,
    refunded_qty: null,
    inventory_consumed_at_fire: false,
    products: { product_type: 'physical' },
    cancelled_at: null as Date | null,
    delivered_at: o.delivered ? new Date() : null,
    order_item_taxes: [{ id, tax_amount: tax, tax_rate: tax / price, tax_type: type }],
    order_item_options: [],
    kitchen_ticket_items: [],
  });
  const plan = o.free != null ? [] : o.installments ?? [{ capital: 44850 }, { capital: 44850 }];
  const owed =
    o.free ?? plan.reduce((sum, c) => sum + c.capital + (c.interest ?? 0) - (c.paid ?? 0), 0);
  const db: Record<string, any[]> = {
    orders: [
      {
        id: ORDER,
        store_id: STORE,
        order_number: 'CR-1',
        state: 'processing',
        payment_form: '2',
        subtotal_amount: 80000,
        tax_amount: 9700,
        shipping_cost: 0,
        tip_amount: 0,
        discount_amount: 0,
        grand_total: 89700,
        total_paid: 0,
        remaining_balance: owed,
        total_with_interest: o.free != null ? null : owed,
        interest_rate: null,
        active_financial_split_id: null,
        order_promotions: [],
        payments: [],
        stores: { organization_id: 9 },
        ...o.order,
      },
    ],
    order_items: [
      line(A, 30000, 5700, 'iva', o.quantityA ?? 1),
      line(B, 50000, 4000, 'inc'),
    ],
    order_installments: plan.map((c, i) => ({
      id: 11 + i,
      order_id: ORDER,
      installment_number: i + 1,
      amount: c.capital + (c.interest ?? 0),
      capital_amount: c.capital,
      interest_amount: c.interest ?? 0,
      amount_paid: c.paid ?? 0,
      remaining_balance: c.capital + (c.interest ?? 0) - (c.paid ?? 0),
      state: c.state ?? 'pending',
      due_date: new Date(2027, i, 15),
    })),
    accounts_receivable:
      o.receivable === false
        ? []
        : [
            {
              id: 5,
              source_id: ORDER,
              store_id: STORE,
              source_type: 'credit_sale',
              status: o.receivableStatus ?? 'open',
              original_amount: owed,
              balance: owed,
              paid_amount: 0,
              cancelled_amount: 0,
              due_date: new Date(2027, 0, 15),
            },
          ],
    kitchen_ticket_items: [],
    payments: [],
    invoices: [],
    order_events: [],
    inventory_transactions: [],
    dispatch_notes: [],
    store_settings: [],
  };
  const table = (name: string) => ({
    findFirst: jest.fn(async ({ where, orderBy }: any = {}) => {
      const rows = db[name].filter((row) => matches(row, where));
      if (orderBy?.id === 'desc') rows.reverse();
      return rows[0] ? { ...rows[0] } : null;
    }),
    findMany: jest.fn(async ({ where, orderBy }: any = {}) => {
      const rows = db[name].filter((row) => matches(row, where)).map((row) => ({ ...row }));
      return orderBy?.installment_number === 'desc' ? rows.reverse() : rows;
    }),
    update: jest.fn(async ({ where, data }: any) =>
      Object.assign(db[name].find((row) => row.id === where.id), plain(data)),
    ),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const rows = db[name].filter((row) => matches(row, where));
      rows.forEach((row) => Object.assign(row, plain(data)));
      return { count: rows.length };
    }),
  });
  const tx: any = {
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async () => [{ id: ORDER, state: db.orders[0].state }]),
    ...Object.fromEntries(Object.keys(db).map((name) => [name, table(name)])),
  };
  tx.order_item_taxes = {
    update: jest.fn(async ({ where, data }: any) => {
      const row = db.order_items.flatMap((l) => l.order_item_taxes).find((t) => t.id === where.id);
      return Object.assign(row, plain(data));
    }),
  };
  const prisma: any = { ...tx, withoutScope: () => tx, $transaction: jest.fn(async (fn: any) => fn(tx)) };
  const events: any[] = [];
  const emitter = { emit: jest.fn() };
  const stock = {
    releaseReservationQuantity: jest.fn(async () => 0),
    getDefaultLocationForProduct: jest.fn(async () => 9),
    updateStock: jest.fn(async () => undefined),
  };
  const service = new OrderFlowService(
    prisma, {} as any, {} as any, {} as any, emitter as any,
    stock as any, {} as any, {} as any, { logCustom: jest.fn() } as any,
    { emitTicketCancelledEvent: jest.fn(), emitTicketUpdatedEvent: jest.fn() } as any,
    undefined, undefined, undefined, undefined, undefined,
    { record: jest.fn(async (_tx: any, evt: any) => { events.push(evt); db.order_events.push({ order_id: evt.orderId, event_type: evt.type, amount: evt.amount }); return { id: events.length }; }) } as any,
  );
  (service as any).eventEmitter = emitter;
  jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
    ...db.orders[0],
    order_items: db.order_items,
  }));
  jest.spyOn(service as any, 'syncOrderDeliveryAfterItemChange').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);

  /** Lo que se ve: total, saldo de la orden, Cartera y suma de cuotas por pagar. */
  const debt = () => ({
    total: db.orders[0].grand_total,
    order: db.orders[0].remaining_balance,
    receivable: db.accounts_receivable[0]?.balance,
    installments: db.order_installments
      .filter((row) => ['pending', 'partial', 'overdue'].includes(row.state))
      .reduce((sum, row) => sum + row.remaining_balance, 0),
  });
  const all = (value: number) => ({ total: value, order: value, receivable: value, installments: value });
  return {
    db, events, service, debt, all,
    reduced: () => events.filter((evt) => evt.type === 'credit_debt_reduced'),
    announced: () => emitter.emit.mock.calls.filter(([name]) => name === 'credit_sale.reduced'),
    cancel: (id: number) => service.cancelOrderItem(ORDER, id, 'Ya no lo quiere'),
    units: (id: number, quantity: number, expectedQuantity: number) =>
      service.cancelOrderItem(ORDER, id, 'Ya no lo quiere', undefined, { quantity, expectedQuantity }),
    reverse: (id: number) => service.cancelDeliveredOrderItem(ORDER, id, 'Lo devolvió', 'restock'),
    kitchen: (ids: number[]) =>
      service.cancelItemsFromKitchenInTx(tx, {
        orderId: ORDER, orderItemIds: ids, disposition: 'waste', reason: 'Sin insumos', ticketId: 7, wasPending: true,
      }),
  };
}

describe('Venta a crédito: cancelar un producto baja la deuda en todas partes', () => {
  it('sin entregar: total, saldo, Cartera y cuotas bajan lo mismo, desde la última cuota', async () => {
    const h = build();
    await h.cancel(A);
    expect(h.debt()).toEqual(h.all(54000));
    expect(h.db.order_installments.map((row) => [row.amount, row.capital_amount, row.remaining_balance])).toEqual([
      [44850, 44850, 44850],
      [9150, 9150, 9150],
    ]);
    expect(h.db.orders[0].total_with_interest).toBe(54000);
    expect(h.db.accounts_receivable[0]).toMatchObject({ cancelled_amount: 35700, status: 'open' });
  });

  it('reversar la entrega baja lo mismo', async () => {
    const h = build({ delivered: true });
    await h.reverse(A);
    expect(h.debt()).toEqual(h.all(54000));
    expect(h.announced()).toHaveLength(1);
  });

  it('cancelado desde cocina baja lo mismo, y el aviso a contabilidad espera al commit', async () => {
    const h = build();
    const after = await h.kitchen([A]);
    expect(h.debt()).toEqual(h.all(54000));
    expect(h.announced()).toHaveLength(0);
    (after as () => void)();
    expect(h.announced()).toHaveLength(1);
  });

  it('solo una de tres unidades: baja la parte de esa unidad, con su impuesto', async () => {
    const h = build({ quantityA: 3 });
    await h.units(A, 1, 3);
    expect(h.debt()).toEqual(h.all(89700 - 11900));
    expect(h.reduced()[0].payload).toMatchObject({ sale_amount: 11900, tax_amount: 1900 });
  });

  it('dos productos seguidos bajan cada uno una sola vez; repetir la cancelación no baja nada', async () => {
    const h = build({ order: { shipping_cost: 8000, grand_total: 97700 }, installments: [{ capital: 50000 }, { capital: 47700 }] });
    await h.cancel(A);
    await h.cancel(A);
    expect(h.debt()).toEqual(h.all(62000));
    await h.cancel(B);
    // Queda el envío, que la orden sigue cobrando.
    expect(h.debt()).toEqual(h.all(8000));
    expect(h.reduced().map((evt) => evt.amount)).toEqual([35700, 54000]);
  });

  it('el último producto sin envío: no queda deuda ni intereses y las cuotas se cancelan', async () => {
    const h = build({ installments: [{ capital: 44850, interest: 1000 }, { capital: 44850, interest: 1000 }] });
    await h.cancel(A);
    // El financiamiento pactado no se recalcula: solo sale el producto.
    expect(h.debt()).toMatchObject({ total: 54000, order: 56000, receivable: 56000, installments: 56000 });
    await h.cancel(B);
    expect(h.debt()).toEqual(h.all(0));
    expect(h.db.order_installments.map((row) => row.state)).toEqual(['cancelled', 'cancelled']);
    expect(h.db.accounts_receivable[0].status).toBe('cancelled');
    // El interés no estaba en los libros: solo sale la venta.
    expect(h.reduced()[1].payload.sale_amount).toBe(54000);
  });

  it('solo el último producto le dice a contabilidad que saque lo que quede de la venta', async () => {
    // «Modificar» ya había quitado A: total 54.000, deuda 89.700.
    const h = build({ order: { grand_total: 54000 } });
    h.db.order_items[0].cancelled_at = new Date();
    await h.cancel(B);
    expect(h.debt()).toEqual(h.all(0));
    expect(h.reduced()[0]).toMatchObject({ amount: 89700, payload: { sale_amount: 54000, closes_sale: true } });
    const first = build();
    await first.cancel(A);
    expect(first.reduced()[0].payload.closes_sale).toBeUndefined();
  });

  it('lo cancelado pasa del capital de la última cuota: el interés pactado queda entero en la anterior', async () => {
    const h = build({ installments: [{ capital: 44850, interest: 5000 }, { capital: 44850, interest: 5000 }] });
    await h.cancel(B);
    expect(h.debt()).toMatchObject({ total: 35700, order: 45700, receivable: 45700, installments: 45700 });
    expect(h.db.order_installments.map((row) => [row.amount, row.capital_amount, row.interest_amount, row.state])).toEqual([
      [45700, 35700, 10000, 'pending'],
      [0, 0, 0, 'cancelled'],
    ]);
    // «Modificar» agrega 30.000 y se cancela ese agregado: la deuda no cambia.
    const C = 203;
    h.db.order_items.push({
      ...h.db.order_items[0], id: C, product_id: C, total_price: 30000, unit_price: 30000, tax_amount_item: 0, order_item_taxes: [],
    });
    h.db.orders[0].grand_total = 65700;
    await h.cancel(C);
    expect(h.debt()).toMatchObject({ total: 35700, order: 45700, receivable: 45700, installments: 45700 });
  });

  it('el interés de la última cuota pasa a la anterior aunque el valor cancelado se agote en ella', async () => {
    const h = build({ installments: [{ capital: 54700, interest: 1000 }, { capital: 35000, interest: 1000 }] });
    await h.cancel(A);
    expect(h.db.order_installments.map((row) => [row.amount, row.capital_amount, row.interest_amount])).toEqual([
      [55700, 54000, 1700],
      [300, 0, 300],
    ]);
  });

  it('guarda lo que sale de la contabilidad por impuesto, y no lo llama condonación', async () => {
    const h = build();
    await h.cancel(B);
    expect(h.events.map((evt) => evt.type)).toEqual(['item_cancelled', 'credit_debt_reduced']);
    expect(h.reduced()[0]).toMatchObject({
      amount: 54000,
      payload: {
        order_item_ids: [B], from_remaining_balance: 89700, to_remaining_balance: 35700,
        sale_amount: 54000, tax_amount: 4000, tip_amount: 0,
        tax_breakdown: [{ tax_type: 'inc', tax_amount: 4000 }],
      },
    });
    expect(h.announced()[0][1]).toMatchObject({ order_id: ORDER, organization_id: 9, store_id: STORE });
  });

  it('una cuota ya pagada no cambia', async () => {
    const h = build({
      order: { remaining_balance: 59800, total_with_interest: 89700 },
      installments: [{ capital: 29900, paid: 29900, state: 'paid' }, { capital: 29900 }, { capital: 29900 }],
    });
    const paid = { ...h.db.order_installments[0] };
    await h.cancel(A);
    expect(h.db.order_installments[0]).toEqual(paid);
    expect(h.debt()).toMatchObject({ order: 24100, receivable: 24100, installments: 24100 });
  });

  it.each([
    ['cancelar', 'TABLE_SESSION_ITEM_NOT_REMOVABLE', (h: ReturnType<typeof build>) => h.cancel(A)],
    ['reversar la entrega', 'ORD_ITEM_CANCEL_CREDIT_PAID_001', (h: ReturnType<typeof build>) => h.reverse(A)],
    ['cancelar en cocina', 'ORD_ITEM_CANCEL_CREDIT_PAID_001', (h: ReturnType<typeof build>) => h.kitchen([A])],
  ])('con un abono, %s se sigue rechazando y nada cambia', async (_name, errorCode, run) => {
    const h = build({ delivered: true, order: { total_paid: 20000, payments: [{ id: 1, state: 'succeeded', amount: 20000 }] } });
    const before = JSON.stringify(h.db);
    await expect(run(h)).rejects.toMatchObject({ errorCode });
    expect(JSON.stringify(h.db)).toBe(before);
    expect(h.events).toHaveLength(0);
  });

  it.each([
    ['cancelar', false, (h: ReturnType<typeof build>) => h.cancel(A)],
    ['reversar la entrega', true, (h: ReturnType<typeof build>) => h.reverse(A)],
    ['cocina', false, async (h: ReturnType<typeof build>) => ((await h.kitchen([A])) as (() => void) | undefined)?.()],
  ])('cuenta ya castigada (%s): la orden y las cuotas bajan, y contabilidad no lo resta otra vez', async (_name, delivered, run) => {
    const h = build({ delivered, receivableStatus: 'written_off' });
    await run(h);
    expect(h.debt()).toEqual({ total: 54000, order: 54000, receivable: 89700, installments: 54000 });
    expect(h.db.accounts_receivable[0]).toMatchObject({ status: 'written_off', cancelled_amount: 0 });
    expect(h.reduced()[0]).toMatchObject({
      amount: 35700, payload: { sale_amount: 0, tax_amount: 0, tip_amount: 0 },
    });
    expect(h.announced()).toHaveLength(0);
  });

  describe('«Modificar» agregó un producto que nunca entró en la deuda', () => {
    // Total 89.700. La deuda es solo la del producto que ya estaba.
    const owes = (value: number) => ({ total: value, order: value, receivable: value, installments: value });

    it('cancelar el agregado deja la deuda igual y no avisa a contabilidad', async () => {
      const h = build({ installments: [{ capital: 27000 }, { capital: 27000 }] });
      await h.cancel(A);
      expect(h.debt()).toEqual(owes(54000));
      expect(h.reduced()).toHaveLength(0);
      expect(h.announced()).toHaveLength(0);
    });

    it('cancelar el que ya estaba deja la deuda en lo que queda; después el agregado la deja en cero', async () => {
      const h = build({ installments: [{ capital: 27000 }, { capital: 27000 }] });
      await h.cancel(B);
      expect(h.debt()).toEqual(owes(35700));
      await h.cancel(A);
      expect(h.debt()).toEqual(owes(0));
      // De los libros sale lo que entró: 54.000.
      expect(h.reduced().map((evt) => evt.payload.sale_amount)).toEqual([18300, 35700]);
    });

    it('con intereses pactados se conservan', async () => {
      const h = build({ installments: [{ capital: 27000, interest: 500 }, { capital: 27000, interest: 500 }] });
      await h.cancel(A);
      expect(h.debt()).toMatchObject({ total: 54000, order: 55000, receivable: 55000, installments: 55000 });
    });

    it('crédito libre, sin cuotas: igual', async () => {
      const added = build({ free: 54000 });
      await added.cancel(A);
      expect(added.debt()).toMatchObject({ total: 54000, order: 54000, receivable: 54000 });
      const original = build({ free: 54000 });
      await original.cancel(B);
      expect(original.debt()).toMatchObject({ total: 35700, order: 35700, receivable: 35700 });
    });

    it('crédito libre con interés: igual', async () => {
      const h = build({ free: 59400, order: { total_with_interest: 59400, interest_rate: 0.1 } });
      await h.cancel(A);
      expect(h.debt()).toMatchObject({ total: 54000, order: 59400, receivable: 59400 });
    });
  });

  describe('crédito libre con una tasa que la orden guarda redondeada a cuatro decimales', () => {
    // Al vender se cobra con la tasa completa (12,345 %); la orden guarda 0,1235.
    const financed = Math.round(89700 * 1.12345 * 100) / 100;
    const order = { total_with_interest: financed, interest_rate: 0.1235 };

    it('cada producto cancelado baja la deuda completa, también el segundo', async () => {
      const h = build({ free: financed + 8987.6, order: {
        ...order, shipping_cost: 8000, grand_total: 97700, total_with_interest: financed + 8987.6,
      } });
      const owed = h.debt().order;
      await h.cancel(A);
      expect(h.debt().order).toBeCloseTo(owed - 35700, 2);
      expect(h.debt().receivable).toBeCloseTo(owed - 35700, 2);
      await h.cancel(B);
      expect(h.debt().order).toBeCloseTo(owed - 89700, 2);
    });

    it('lo que agregó «Modificar» se sigue sin restar', async () => {
      const free = Math.round(54000 * 1.12345 * 100) / 100;
      const h = build({ free, order: { ...order, total_with_interest: free } });
      await h.cancel(A);
      // El redondeo de la tasa no convierte un producto agregado en deuda.
      expect(Math.abs(h.debt().order - free)).toBeLessThan(0.01);
    });
  });

  it('crédito libre: dos productos seguidos bajan cada uno su valor', async () => {
    const h = build({ free: 97700, order: { shipping_cost: 8000, grand_total: 97700 } });
    await h.cancel(A);
    expect(h.debt()).toMatchObject({ total: 62000, order: 62000, receivable: 62000 });
    await h.cancel(B);
    expect(h.debt()).toMatchObject({ total: 8000, order: 8000, receivable: 8000 });
  });

  it.each([
    ['en cuotas', {}],
    ['libre', { free: 89700 }],
  ])('crédito %s: lo que ya bajó una nota crédito no se vuelve a cobrar al cancelar', async (_name, opts) => {
    const h = build(opts);
    // Nota de 10.000: baja el saldo, no el total ni el capital.
    h.db.orders[0].remaining_balance -= 10000;
    Object.assign(h.db.accounts_receivable[0], { balance: 79700, cancelled_amount: 10000 });
    if (h.db.order_installments[1]) h.db.order_installments[1].remaining_balance -= 10000;
    await h.cancel(A);
    expect(h.debt()).toMatchObject({ total: 54000, order: 44000, receivable: 44000 });
  });

  it('una venta de contado no toca cuotas ni Cartera', async () => {
    const h = build({ order: { payment_form: '1' } });
    jest.spyOn(h.service as any, 'completedRefundsOf').mockResolvedValue([]);
    await h.cancel(A);
    expect(h.debt()).toEqual({ total: 54000, order: 54000, receivable: 89700, installments: 89700 });
    expect(h.reduced()).toHaveLength(0);
    expect(h.announced()).toHaveLength(0);
    expect(h.events[0].payload.debt_lowered).toBeUndefined();
  });
});

/** QUI-1488 — como cajero, la transferencia que ya confirmé en la mesa se debe poder verificar cuando llegue. */
describe('Mesa que espera una transferencia: quitar un producto', () => {
  const waiting = (amount: number, metadata: Record<string, unknown> = {}, delivered = false) =>
    build({
      delivered,
      installments: [],
      receivable: false,
      order: {
        payment_form: null,
        refunds: [],
        payments: [{
          id: 40, state: 'pending', amount, withheld_amount: 0, receipt_uploaded_at: null,
          store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'ONLINE' } },
          gateway_response: { table_session_id: 7, metadata: { awaiting_bank: true, ...metadata } },
        }],
      },
    });

  it('no deja la cuenta por debajo de lo que espera', async () => {
    await expect(waiting(60000).cancel(A)).rejects.toMatchObject({ errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' });
  });

  it('tampoco al cancelar uno ya entregado ni desde cocina', async () => {
    const error = { errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' };
    const delivered = (amount: number) => {
      const h = waiting(amount, {}, true);
      // El sobrante y la promoción de la mesa tienen sus propias pruebas.
      jest.spyOn(h.service as any, 'settleAccountAfterDeliveredCancelInTx').mockResolvedValue(undefined);
      return h;
    };
    await expect(delivered(60000).reverse(A)).rejects.toMatchObject(error);
    await expect(waiting(60000).kitchen([A])).rejects.toMatchObject(error);
    const reversed = delivered(54000);
    await reversed.reverse(A);
    const fromKitchen = waiting(54000);
    await fromKitchen.kitchen([A]);
    for (const h of [reversed, fromKitchen]) expect(h.db.orders[0].grand_total).toBe(54000);
  });

  it('si la transferencia todavía cabe, o Pagos la rechazó, se quita como siempre', async () => {
    for (const h of [waiting(54000), waiting(60000, { bank_rejected_at: '2026-12-29T10:00:00.000Z' })]) {
      await h.cancel(A);
      expect(h.db.orders[0].grand_total).toBe(54000);
    }
  });
});
