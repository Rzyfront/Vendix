import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { AccountingEventsListener } from '../../accounting/auto-entries/accounting-events.listener';
import { CREDIT_SURPLUS_RESOLVED_EVENT } from '../../payments/utils/credit-payment-legs.util';
import { AccountsReceivableService } from '../accounts-receivable.service';
import { CreditSurplusService } from './credit-surplus.service';

/**
 * QUI-1360 — Como cajero, quiero devolverle al cliente lo que pagó de más en
 * línea, o abonarlo a lo que me debe, para que no quede perdido «Por conciliar».
 *
 * Servicios reales sobre una base en memoria con rollback: se comprueban los
 * saldos de la orden, las cuotas, Cartera, la caja y los libros.
 */
type Row = Record<string, any>;

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some((item: Row) => matches(row, item));
    const value = row[key] ?? null;
    if (cond === null || typeof cond !== 'object') return value === cond;
    if ('in' in cond) return cond.in.includes(value);
    if ('notIn' in cond) return !cond.notIn.includes(value);
    if ('gt' in cond) return Number(value) > cond.gt;
    return true;
  });

const surplusOf = (applied: number | null, extra: Row = {}) => ({
  ...(applied == null ? {} : { credit_payment_leg: true, applied_amount: applied }),
  reconciliation_required: true,
  ...extra,
});

/** Venta 1 pagada; pago en línea de 30.000 del que solo entraron 10.000. Venta 2: debe 50.000. */
function build(payment: Row = {}, options: { order?: Row; other_customer?: boolean } = {}) {
  const sale = (id: number, paid: number, owed: number, customer_id = 5) => ({
    order: {
      id, order_number: `CR-${id}`, store_id: 4, customer_id, payment_form: '2',
      state: 'delivered', total_paid: paid, remaining_balance: owed,
      stores: { organization_id: 9 },
    },
    ar: {
      id: 90 + id, store_id: 4, customer_id, source_id: id, source_type: 'credit_sale',
      original_amount: paid + owed, paid_amount: paid, cancelled_amount: 0, balance: owed,
      status: owed > 0 ? 'partial' : 'paid', due_date: new Date(`2027-01-0${id}`),
    },
  });
  const first = sale(1, 100000, 0);
  const second = sale(2, 20000, 50000, options.other_customer ? 6 : 5);
  Object.assign(first.order, options.order);
  let db: Record<string, Row[]> = {
    orders: [first.order, second.order],
    accounts_receivable: [first.ar, second.ar],
    payments: [{
      id: 77, order_id: 1, state: 'succeeded', amount: 30000, store_payment_method_id: 3,
      gateway_response: surplusOf(10000), ...payment,
    }],
    refunds: [],
    ar_payments: [],
    order_items: [],
    agreement_installments: [],
    order_installments: [
      { id: 21, order_id: 2, installment_number: 1, amount_paid: 0, remaining_balance: 15000, state: 'overdue', due_date: new Date('2026-12-01') },
      { id: 22, order_id: 2, installment_number: 2, amount_paid: 0, remaining_balance: 35000, state: 'pending', due_date: new Date('2027-01-01') },
    ],
    movements: [],
  };
  const view = (name: string, row: Row) =>
    name === 'payments' ? { ...row, orders: db.orders.find((o) => o.id === row.order_id) } : { ...row };
  const table = (name: string) => ({
    findMany: jest.fn(async ({ where }: Row = {}) => db[name].filter((r) => matches(r, where)).map((r) => view(name, r))),
    findFirst: jest.fn(async ({ where }: Row = {}) => {
      const row = db[name].find((r) => matches(r, where));
      return row ? view(name, row) : null;
    }),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: 500 + db[name].length, ...data };
      db[name].push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: Row) => ({
      ...Object.assign(db[name].find((r) => r.id === where.id)!, data),
    })),
  });
  const locked: number[] = [];
  const client: any = Object.fromEntries(
    ['orders', 'accounts_receivable', 'payments', 'refunds', 'ar_payments', 'order_items', 'agreement_installments', 'order_installments']
      .map((name) => [name, table(name)]),
  );
  client.$executeRawUnsafe = jest.fn();
  client.$queryRaw = jest.fn(async (sql: TemplateStringsArray, id: number) => {
    if (sql.join('').includes('FROM orders')) locked.push(id);
    return db.orders.filter((o) => o.id === id);
  });
  // Una transacción a la vez, como el bloqueo de la orden.
  let turn: Promise<unknown> = Promise.resolve();
  client.$transaction = jest.fn((run: (tx: any) => Promise<unknown>) => {
    const mine = turn.then(async () => {
      const snapshot = structuredClone(db);
      try {
        return await run(client);
      } catch (error) {
        db = snapshot;
        throw error;
      }
    });
    turn = mine.catch(() => undefined);
    return mine;
  });
  const emitter: any = { emit: jest.fn() };
  const movements: any = {
    recordModuleCashMovement: jest.fn(async (_tx: any, data: Row) => {
      if (data.payment_method === 'cash') db.movements.push(data);
    }),
  };
  const sessions: any = { assertSessionForSales: jest.fn() };
  const receivables = new AccountsReceivableService(client, emitter, movements, sessions);
  const service = new CreditSurplusService(client, emitter, receivables, movements, sessions);
  return {
    service, client, emitter, movements, sessions, locked,
    db: () => db,
    order: (id: number) => db.orders.find((o) => o.id === id)!,
    ar: (id: number) => db.accounts_receivable.find((o) => o.source_id === id)!,
    payment: () => db.payments[0],
    events: () => emitter.emit.mock.calls.filter((c: any[]) => c[0] === CREDIT_SURPLUS_RESOLVED_EVENT).map((c: any[]) => c[1]),
  };
}
const codeOf = (error: any) => error?.errorCode;

describe('Sobrante «Por conciliar» de un pago en línea a crédito (QUI-1360)', () => {
  it('muestra lo que falta por conciliar y las ventas que el cliente debe', async () => {
    await expect(build().service.getOptions(77)).resolves.toEqual({
      payment_id: 77,
      pending_amount: 20000,
      receivables: [{ accounts_receivable_id: 92, order_id: 2, order_number: 'CR-2', balance: 50000, same_order: false }],
    });
  });

  it('lo apartado por un pago en línea sin confirmar solo descuenta a su propia venta', async () => {
    const h = build();
    Object.assign(h.order(1), { total_paid: 60000, remaining_balance: 40000 });
    Object.assign(h.ar(1), { paid_amount: 60000, balance: 40000, status: 'partial' });
    h.db().payments.push({
      id: 78, order_id: 2, state: 'pending', amount: 15000, gateway_response: { credit_payment_leg: true },
    });
    const { receivables } = await h.service.getOptions(77);
    expect(receivables.map((row) => [row.order_id, row.balance])).toEqual([[1, 40000], [2, 35000]]);
    const reads = h.client.payments.findMany.mock.calls.length;
    expect(reads).toBe(1);
  });

  it('devolver en efectivo: sale de la caja una vez y no cambia ninguna deuda', async () => {
    const h = build();
    const before = structuredClone([h.db().orders, h.db().accounts_receivable, h.db().order_installments]);
    const result = await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33);
    expect(result).toMatchObject({ pending_amount: 0, resolution: { kind: 'returned', amount: 20000, method: 'cash', user_id: 33 } });
    expect(h.sessions.assertSessionForSales).toHaveBeenCalledWith(33);
    expect(h.db().movements).toEqual([
      expect.objectContaining({ direction: 'out', amount: 20000, source_type: 'credit_surplus', source_id: 77 }),
    ]);
    expect([h.db().orders, h.db().accounts_receivable, h.db().order_installments]).toEqual(before);
    // Lo que sí abonó el pago sigue igual: cancelar la venta devuelve solo eso.
    expect(h.payment().gateway_response).toMatchObject({ applied_amount: 10000, reconciliation_required: true });

    const again = await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33).catch((e) => e);
    expect(codeOf(again)).toBe('PAY_SURPLUS_NOT_FOUND_001');
    expect(h.db().movements).toHaveLength(1);
    expect(h.events()).toHaveLength(1);
  });

  it('por transferencia no toca el cajón ni pide tener la caja abierta', async () => {
    const h = build();
    h.sessions.assertSessionForSales.mockRejectedValue(new Error('Abre tu caja'));
    await h.service.returnToCustomer(77, { amount: 20000, method: 'bank_transfer', reference: ' T-1 ' }, 33);
    expect(h.db().movements).toEqual([]);
    expect(h.events()[0].resolution).toMatchObject({ method: 'bank_transfer', reference: 'T-1' });
  });

  it('sin caja abierta no se devuelve nada', async () => {
    const h = build();
    h.sessions.assertSessionForSales.mockRejectedValue(new Error('Abre tu caja'));
    await expect(h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33)).rejects.toThrow('Abre tu caja');
    expect(h.payment().gateway_response).not.toHaveProperty('surplus_resolutions');
  });

  it('aplicar a otra venta: baja orden, cuotas y Cartera por igual, sin tocar la caja', async () => {
    const h = build();
    const result = await h.service.applyToReceivable(77, { amount: 20000, accounts_receivable_id: 92 }, 33);
    expect(result).toMatchObject({ pending_amount: 0, resolution: { kind: 'applied', order_id: 2, order_number: 'CR-2' } });
    expect(h.order(2)).toMatchObject({ total_paid: 40000, remaining_balance: 30000 });
    expect(h.ar(2)).toMatchObject({ paid_amount: 40000, balance: 30000, status: 'partial' });
    expect(h.db().order_installments.map((i) => [i.remaining_balance, i.state])).toEqual([[0, 'paid'], [30000, 'partial']]);
    expect(h.db().ar_payments).toEqual([expect.objectContaining({ accounts_receivable_id: 92, payment_id: null, amount: 20000 })]);
    expect(h.movements.recordModuleCashMovement).not.toHaveBeenCalled();
    expect(h.sessions.assertSessionForSales).not.toHaveBeenCalled();
    // Los bloqueos siempre en el mismo orden.
    expect(h.locked.slice(0, 2)).toEqual([1, 2]);
  });

  it('si la venta debe menos, aplica lo que cabe y el resto sigue por conciliar', async () => {
    const h = build();
    Object.assign(h.order(2), { total_paid: 62000, remaining_balance: 8000 });
    Object.assign(h.ar(2), { paid_amount: 62000, balance: 8000 });
    h.db().order_installments.forEach((i) => Object.assign(i, { remaining_balance: i.id === 22 ? 8000 : 0, state: i.id === 22 ? 'partial' : 'paid' }));
    const result = await h.service.applyToReceivable(77, { amount: 8000, accounts_receivable_id: 92 }, 33);
    expect(result.pending_amount).toBe(12000);
    expect(h.order(2)).toMatchObject({ remaining_balance: 0 });
    expect(h.ar(2)).toMatchObject({ balance: 0, status: 'paid' });
    expect(h.emitter.emit).toHaveBeenCalledWith('credit.completed', expect.objectContaining({ order_id: 2 }));
    await h.service.returnToCustomer(77, { amount: 12000, method: 'cash' }, 33);
    await expect(h.service.getOptions(77)).resolves.toMatchObject({ pending_amount: 0 });
    // Las dos salidas suman exactamente lo que sobró.
    expect(h.events().map((e: any) => [e.surplus_amount, e.resolution.amount])).toEqual([[20000, 8000], [20000, 12000]]);
  });

  it('dos personas a la vez: solo una lo usa', async () => {
    const h = build();
    const results = await Promise.allSettled([
      h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33),
      h.service.applyToReceivable(77, { amount: 20000, accounts_receivable_id: 92 }, 34),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(h.events()).toHaveLength(1);
  });

  it('si el monto confirmado ya no es el real, no hace nada', async () => {
    const h = build();
    const before = structuredClone(h.db());
    for (const attempt of [
      h.service.returnToCustomer(77, { amount: 15000, method: 'cash' }, 33),
      h.service.applyToReceivable(77, { amount: 15000, accounts_receivable_id: 92 }, 33),
    ]) {
      expect(codeOf(await attempt.catch((e) => e))).toBe('PAY_SURPLUS_CHANGED_001');
    }
    expect(h.db()).toEqual(before);
  });

  it('no se aplica a la venta de otro cliente', async () => {
    const h = build({}, { other_customer: true });
    await expect(h.service.getOptions(77)).resolves.toMatchObject({ receivables: [] });
    const error = await h.service.applyToReceivable(77, { amount: 20000, accounts_receivable_id: 92 }, 33).catch((e) => e);
    expect(codeOf(error)).toBe('PAY_SURPLUS_TARGET_001');
  });

  it.each([
    ['el pago no tiene sobrante', { gateway_response: { credit_payment_leg: true, applied_amount: 30000 } }, {}],
    ['la pasarela devolvió el pago', { state: 'refunded' }, {}],
    ['la venta es de contado', {}, { payment_form: '1' }],
  ])('nada que resolver si %s', async (_name, payment, order) => {
    const h = build(payment, { order });
    expect(codeOf(await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33).catch((e) => e)))
      .toBe('PAY_SURPLUS_NOT_FOUND_001');
  });

  it.each([
    ['una devolución de ese pago en curso', {}, [{ id: 1, order_id: 1, payment_id: 77, state: 'processing' }]],
    ['el aviso de que Wompi ya lo devolvió', { gateway_response: surplusOf(10000, { void_noticed_at: '2026-12-20' }) }, []],
  ])('con %s no se usa el sobrante', async (_name, payment, refunds) => {
    const h = build(payment);
    h.db().refunds.push(...refunds);
    expect(codeOf(await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33).catch((e) => e)))
      .toBe('PAY_SURPLUS_BLOCKED_001');
    expect(h.db().movements).toEqual([]);
  });

  it('con una devolución en curso se avisa al abrir, antes de elegir', async () => {
    const h = build();
    h.db().refunds.push({ id: 1, order_id: 1, payment_id: 77, state: 'processing' });
    expect(codeOf(await h.service.getOptions(77).catch((e) => e))).toBe('PAY_SURPLUS_BLOCKED_001');
    h.db().refunds[0].state = 'failed';
    await expect(h.service.getOptions(77)).resolves.toMatchObject({ pending_amount: 20000 });
  });

  /** Reembolso ya cerrado de ese pago, que en la orden sigue `succeeded`. */
  const closed = (extra: Row): Row => ({
    id: 1, order_id: 1, payment_id: 77, state: 'completed', amount: 30000,
    withholding_reversed: 0, refund_method: 'original_payment', refund_items: [], ...extra,
  });

  it.each([
    ['Wompi ya lo devolvió', closed({})],
    ['se cerró a mano como devuelto por la pasarela', closed({ refund_method: 'gateway' })],
    ['se cerró a mano en efectivo por el pago completo', closed({ refund_method: 'cash' })],
  ])('si %s, el sobrante no sale otra vez ni se ofrece', async (_name, refund) => {
    const h = build();
    h.db().refunds.push(refund);
    const before = structuredClone(h.db());
    await expect(h.service.getOptions(77)).resolves.toEqual({ payment_id: 77, pending_amount: 0, receivables: [] });
    for (const attempt of [
      () => h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33),
      () => h.service.applyToReceivable(77, { amount: 20000, accounts_receivable_id: 92 }, 33),
    ]) {
      expect(codeOf(await attempt().catch((e) => e))).toBe('PAY_SURPLUS_BLOCKED_001');
    }
    expect(h.db()).toEqual(before);
    expect(h.events()).toEqual([]);
  });

  it.each([
    ['solo devolvió a mano lo que se aplicó a la venta', closed({ refund_method: 'cash', amount: 10000 })],
    ['devolvió productos en efectivo', closed({ refund_method: 'cash', amount: 50000, refund_items: [{ id: 5 }] })],
    ['es de otro pago', closed({ payment_id: 78 })],
    ['falló', closed({ state: 'failed' })],
  ])('si el reembolso %s, el sobrante sigue siendo del cliente', async (_name, refund) => {
    const h = build();
    h.db().refunds.push(refund);
    await expect(h.service.getOptions(77)).resolves.toMatchObject({ pending_amount: 20000 });
    await expect(h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33)).resolves.toMatchObject({ pending_amount: 0 });
  });

  it('con la venta cancelada el sobrante todavía se puede devolver', async () => {
    const h = build({ state: 'cancelled' }, { order: { state: 'cancelled' } });
    await expect(h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33)).resolves.toMatchObject({ pending_amount: 0 });
  });

  it('pago tardío de una mesa guardado antes: se aplica a la misma venta que lo debía', async () => {
    const h = build(
      { gateway_response: surplusOf(null, { reconciliation_reason: 'approved_after_local_cancellation' }) },
      { order: { total_paid: 0, remaining_balance: 100000 } },
    );
    Object.assign(h.ar(1), { paid_amount: 0, balance: 100000, status: 'open' });
    const options = await h.service.getOptions(77);
    expect(options).toMatchObject({ pending_amount: 30000, receivables: [{ order_id: 1, same_order: true }, { order_id: 2 }] });
    await h.service.applyToReceivable(77, { amount: 30000, accounts_receivable_id: 91 }, 33);
    expect(h.order(1)).toMatchObject({ total_paid: 30000, remaining_balance: 70000 });
    expect(h.ar(1)).toMatchObject({ paid_amount: 30000, balance: 70000 });
    expect(h.payment().gateway_response.applied_amount).toBe(0);
  });

  describe('en los libros', () => {
    const CODES: Row = {
      'wallet.topup.customer_advance': '280505',
      'installment_payment.received.accounts_receivable': '130505',
      'refund.completed.cash': '110505',
      'refund.completed.bank_transfer': '111005',
      'refund.completed.original_payment': '111005',
    };
    /** Contabiliza los avisos con el listener y el servicio de asientos reales. */
    const post = async (events: any[], failing?: string) => {
      const attempted: string[] = [];
      const entries = new Map<string, any>();
      const auto = new AutoEntryService(
        {
          store_payment_methods: { findUnique: jest.fn(async () => ({ system_payment_method: { name: 'wompi' } })) },
          // Sin cambio de modo: el sobrante no está en otro libro.
          withoutScope: () => ({ accounting_entries: { findFirst: async () => null } }),
        } as any,
        {} as any, {} as any, {} as any, {} as any,
      );
      jest.spyOn(auto as any, 'resolveAccountLine').mockImplementation(
        async (_org: any, key: any, description: any, debit_amount: any, credit_amount: any) => ({
          account_code: CODES[key] ?? '111005', description, debit_amount, credit_amount,
        }),
      );
      jest.spyOn(auto, 'createAutoEntry').mockImplementation(async (entry: any) => {
        attempted.push(entry.source_type);
        if (entry.source_type === failing) throw new Error('Período cerrado');
        const key = `${entry.source_type}:${entry.source_id}`;
        if (!entries.has(key)) entries.set(key, entry);
        return entries.get(key);
      });
      const listener = new AccountingEventsListener(auto, {} as any, {} as any, {} as any, {} as any);
      jest.spyOn(listener as any, 'isFlowEnabled').mockResolvedValue(true);
      for (const event of events) await listener.handleCreditSurplusResolved(event);
      const lines = [...entries.values()].flatMap((entry) => entry.lines);
      return {
        attempted,
        types: [...entries.values()].map((entry) => entry.source_type),
        balance: (code: string) => lines
          .filter((line) => line.account_code === code)
          .reduce((sum, line) => sum + line.debit_amount - line.credit_amount, 0),
      };
    };

    it('devolver: el saldo a favor queda en cero y el dinero sale de la caja', async () => {
      const h = build();
      await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33);
      const books = await post([...h.events(), ...h.events()]);
      expect(books.types).toEqual(['installment_payment.unapplied', 'credit_surplus.returned']);
      expect(books.balance('280505')).toBe(0);
      expect(books.balance('110505')).toBe(-20000);
    });

    it('devuelto por la pasarela con el pago completo: saldo a favor y banco quedan en cero', async () => {
      const h = build();
      await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33);
      const [event] = h.events();
      const books = await post([{ ...event, resolution: { ...event.resolution, method: 'original_payment' } }]);
      expect(books.balance('280505')).toBe(0);
      expect(books.balance('111005')).toBe(0);
      expect(books.balance('110505')).toBe(0);
    });

    it.each([
      ['entrada', 'installment_payment.unapplied', 'credit_surplus.returned'],
      ['salida', 'credit_surplus.returned', 'installment_payment.unapplied'],
    ])('si falla el asiento de %s, el otro se registra igual', async (_name, failing, kept) => {
      const h = build();
      await h.service.returnToCustomer(77, { amount: 20000, method: 'cash' }, 33);
      const books = await post(h.events(), failing);
      expect(books.attempted).toEqual(['installment_payment.unapplied', 'credit_surplus.returned']);
      expect(books.types).toEqual([kept]);
    });

    // PERLA-C2 — el abono que hace el sobrante a Cartera ya tiene su asiento
    // (`credit_surplus.applied`): `registerPaymentInTx` nunca emite
    // `ar.payment_registered`, o la CxC se acreditaría dos veces.
    it('aplicar a una CxC: un solo asiento del abono (credit_surplus.applied) y ningún ar.payment_registered', async () => {
      const h = build();
      await h.service.applyToReceivable(77, { amount: 20000, accounts_receivable_id: 92 }, 33);
      const emitted = h.emitter.emit.mock.calls.map((call: any[]) => call[0]);
      expect(emitted).not.toContain('ar.payment_registered');
      expect(emitted).toEqual([CREDIT_SURPLUS_RESOLVED_EVENT]);
      const books = await post(h.events());
      // `installment_payment.unapplied` es la entrada del sobrante, no el abono.
      expect(books.types).toEqual(['installment_payment.unapplied', 'credit_surplus.applied']);
      expect(books.balance('130505')).toBe(-20000);
    });

    it('aplicar una parte y devolver el resto: el saldo a favor queda en cero', async () => {
      const h = build();
      Object.assign(h.order(2), { remaining_balance: 8000 });
      Object.assign(h.ar(2), { paid_amount: 62000, balance: 8000 });
      await h.service.applyToReceivable(77, { amount: 8000, accounts_receivable_id: 92 }, 33);
      await h.service.returnToCustomer(77, { amount: 12000, method: 'bank_transfer' }, 33);
      const books = await post(h.events());
      expect(books.balance('280505')).toBe(0);
      expect(books.balance('130505')).toBe(-8000);
      // Entraron 20.000 por Wompi y salieron 12.000 por el banco.
      expect(books.balance('111005')).toBe(8000);
    });
  });
});
