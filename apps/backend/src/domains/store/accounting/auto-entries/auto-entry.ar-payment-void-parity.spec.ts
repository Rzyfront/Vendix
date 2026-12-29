import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';
import { RequestContextService } from '@common/context/request-context.service';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';
import {
  canonicalMappingKey,
  DEFAULT_ACCOUNT_MAPPINGS,
} from '../../../../common/services/data/default-account-mappings.data';
import { AccountsReceivableService } from '../../accounts-receivable/accounts-receivable.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { RefundCalculationService } from '../../orders/order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../../orders/order-flow/services/refund-flow.service';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/**
 * u3-21 (Q23 = B) — Como contador, quiero que cancelar una venta a crédito deje
 * la cartera (1305) igual si el abono entró por el POS o si se registró a mano
 * en Cartera, para que el medio de registro no cambie los libros.
 *
 * Pasos: 1) vender a crédito 119.000. 2) Abonar desde el POS, desde Cartera o
 * desde los dos. 3) Cancelar la orden. 4) En Contabilidad la cartera, la caja y
 * el banco quedan en cero en los tres casos.
 *
 * Son reales `registerPayment`, `cancelOrder`, el flujo y la calculadora de
 * reembolsos, los eventos, el listener y el motor de asientos. Solo se simulan
 * la base (en memoria) y lo ajeno al dinero (caja, stock, auditoría).
 */
type Row = Record<string, any>;

const ORG = 7;
const STORE = 3;
const ORDER = 42;
const RECEIVABLE = 50;
const CUSTOMER = 21;
const TOTAL = 119000;
const METHOD_IDS: Record<string, number> = { cash: 1, bank_transfer: 2 };

/** Cuenta por defecto real; una llave de un grupo de saldo usa la de su canónica. */
const codeFor = (key: string) => DEFAULT_ACCOUNT_MAPPINGS[canonicalMappingKey(key)]?.code;
const AR = codeFor('payment.received.accounts_receivable');

const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'AND') return [cond].flat().every((c: any) => matches(row, c));
    if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
    const value = row?.[key] ?? null;
    if (cond === null || typeof cond !== 'object') return value === cond;
    if (cond instanceof Date) return value !== null && +value === +cond;
    const ops: Record<string, (c: any) => boolean> = {
      in: (c) => c.includes(value),
      notIn: (c) => value !== null && !c.includes(value),
      not: (c) => (c === null ? value !== null : value !== c),
      gte: (c) => value !== null && value >= c,
      gt: (c) => value !== null && value > c,
      lt: (c) => value !== null && value < c,
      lte: (c) => value !== null && value <= c,
      startsWith: (c) => String(value ?? '').startsWith(c),
      contains: (c) => String(value ?? '').includes(c),
      some: (c) => (value ?? []).some((item: any) => matches(item, c)),
      none: (c) => !(value ?? []).some((item: any) => matches(item, c)),
    };
    const keys = Object.keys(cond);
    if (keys.length && keys.every((k) => k in ops)) return keys.every((k) => ops[k](cond[k]));
    return value !== null && matches(value, cond);
  });

/** Base en memoria: filtra con el `where` real y resuelve las relaciones que se leen. */
function database() {
  const tables: Record<string, Row[]> = {};
  const table = (name: string) => (tables[name] ??= []);
  let last_id = 1000;
  const many = (name: string, key: string) => (row: Row) =>
    table(name).filter((other) => other[key] === row.id).map((other) => view(name, other));
  const one = (name: string, key: string) => (row: Row) => {
    const other = table(name).find((candidate) => candidate.id === row[key]);
    return other ? view(name, other) : null;
  };
  const relations: Record<string, Record<string, (row: Row) => unknown>> = {
    orders: {
      payments: many('payments', 'order_id'),
      order_items: many('order_items', 'order_id'),
      refunds: many('refunds', 'order_id'),
      stores: one('stores', 'store_id'),
    },
    payments: { store_payment_method: one('store_payment_methods', 'store_payment_method_id') },
    accounts_receivable: {
      ar_payments: many('ar_payments', 'accounts_receivable_id'),
      customer: one('users', 'customer_id'),
    },
    ar_payments: {
      accounts_receivable: one('accounts_receivable', 'accounts_receivable_id'),
      refunds: (row) => table('refunds').find((refund) => refund.ar_payment_id === row.id) ?? null,
    },
    refunds: {
      orders: one('orders', 'order_id'),
      payments: one('payments', 'payment_id'),
      refund_items: () => [],
    },
    accounting_entries: { accounting_entry_lines: many('accounting_entry_lines', 'entry_id') },
    accounting_entry_lines: {
      entry: one('accounting_entries', 'entry_id'),
      account: one('chart_of_accounts', 'account_id'),
    },
  };
  function view(name: string, row: Row): Row {
    const result = { ...row };
    for (const [key, resolve] of Object.entries(relations[name] ?? {})) {
      Object.defineProperty(result, key, {
        enumerable: true, configurable: true, get: () => resolve(row),
      });
    }
    return result;
  }
  const query = (name: string, { where, orderBy, include, select }: Row = {}) => {
    const rows = table(name).map((row) => view(name, row)).filter((row) => matches(row, where));
    const [order] = [orderBy ?? []].flat();
    if (order) {
      const [[key, direction]] = Object.entries(order) as [string, unknown][];
      rows.sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (direction === 'desc' ? -1 : 1));
    }
    // Listas relacionadas con su propio filtro (`refunds: { where: … }`).
    for (const [key, args] of Object.entries(include ?? select ?? {}) as [string, any][]) {
      if (!args?.where) continue;
      for (const row of rows) {
        if (!Array.isArray(row[key])) continue;
        Object.defineProperty(row, key, {
          enumerable: true, value: row[key].filter((item: any) => matches(item, args.where)),
        });
      }
    }
    return rows;
  };
  const insert = (name: string, data: Row) => {
    const row = { id: ++last_id, created_at: new Date(), ...data };
    table(name).push(row);
    return view(name, row);
  };
  const change = (name: string, where: any, data: Row) => {
    const rows = table(name).filter((row) => matches(view(name, row), where));
    rows.forEach((row) => Object.assign(row, data));
    return rows;
  };
  const model = (name: string) => ({
    findMany: async (args?: Row) => query(name, args),
    findFirst: async (args?: Row) => query(name, args)[0] ?? null,
    findUnique: async (args?: Row) => query(name, args)[0] ?? null,
    count: async (args?: Row) => query(name, args).length,
    create: async ({ data }: Row) => insert(name, data),
    createMany: async ({ data }: Row) => {
      data.forEach((row: Row) => insert(name, row));
      return { count: data.length };
    },
    update: async ({ where, data }: Row) => {
      const [row] = change(name, where, data);
      if (!row) throw new Error(`${name}: no hay fila para ${JSON.stringify(where)}`);
      return view(name, row);
    },
    updateMany: async ({ where, data }: Row) => ({ count: change(name, where, data).length }),
  });
  const base: Row = {
    withoutScope: () => client,
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(client),
    $queryRaw: async () => [{ id: ORDER, state: table('orders')[0].state }],
    $executeRaw: async () => 0,
    $executeRawUnsafe: async () => 0,
  };
  const client: Row = new Proxy(base, {
    get: (target, name) => {
      if (typeof name !== 'string' || name === 'then' || name.startsWith('$')) {
        return (target as any)[name];
      }
      return (target[name] ??= model(name));
    },
  });
  return { client, table };
}

function build(method: string) {
  const { client, table } = database();
  const money = (value: number) => new Prisma.Decimal(value);
  table('stores').push({
    id: STORE, name: 'Tienda', organization_id: ORG, timezone: 'America/Bogota', industries: [],
  });
  table('users').push({
    id: CUSTOMER, first_name: 'Ana', last_name: 'Pérez', legal_name: null, document_number: '1020304050',
  });
  for (const [name, id] of Object.entries(METHOD_IDS)) {
    table('store_payment_methods').push({
      id, store_id: STORE, system_payment_method: { type: name, name, processing_mode: 'DIRECT' },
    });
  }
  table('orders').push({
    id: ORDER, store_id: STORE, customer_id: CUSTOMER, order_number: 'ORD-42', state: 'processing',
    payment_form: '2', currency: 'COP', internal_notes: null, active_financial_split_id: null,
    subtotal_amount: money(100000), discount_amount: money(0), tax_amount: money(19000),
    shipping_cost: money(0), shipping_tax_amount: money(0), shipping_tax_type: null,
    tip_amount: money(0), grand_total: money(TOTAL), total_paid: 0, remaining_balance: TOTAL,
  });
  table('order_items').push({
    id: 11, order_id: ORDER, product_name: 'Camisa', quantity: 1, unit_price: 100000, total_price: 100000,
    discount_amount: 0, tax_rate: 0.19, tax_amount_item: 19000, cancelled_at: null, delivered_at: null,
    inventory_committed: false, refunded_qty: 0, product_variants: null, kitchen_ticket_items: [],
    order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 19000, is_inclusive: false, is_compound: false }],
    products: { id: 7, track_inventory: false, product_type: 'physical', is_combo: false, product_images: [] },
  });
  table('accounts_receivable').push({
    id: RECEIVABLE, store_id: STORE, organization_id: ORG, customer_id: CUSTOMER,
    source_type: 'credit_sale', source_id: ORDER, document_number: 'ORD-42',
    original_amount: TOTAL, paid_amount: 0, cancelled_amount: 0, balance: TOTAL, status: 'open',
  });
  // La anulación reutiliza la entidad contable del asiento de la venta.
  const entity = { id: 35, organization_id: ORG, scope: 'STORE', store_id: STORE, is_active: true };
  table('accounting_entities').push(entity);
  // El PUC real de Vendix, con las cuentas que el motor valida por significado.
  const puc = getColombiaPucAccounts();
  puc.forEach((account, index) => table('chart_of_accounts').push({
    ...account, id: index + 1, organization_id: ORG, accounting_entity_id: null, is_active: true,
    parent: puc.find((parent) => parent.code === account.parent_code) ?? null,
  }));
  table('fiscal_periods').push({
    id: 1, organization_id: ORG, accounting_entity_id: null, name: 'abierto', status: 'open',
    start_date: new Date('2000-01-01'), end_date: new Date('2100-01-01'),
  });

  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const gate = {
    isAreaEnabled: jest.fn(async () => true), isSubflowEnabled: jest.fn(async () => true),
  };
  const engine = new AutoEntryService(
    client as any,
    {
      resolveForPosting: async (_org: number, key: string) =>
        codeFor(key) ? { account_code: codeFor(key), origin: 'system' } : null,
      resolve: async ({ mapping_key }: Row) =>
        codeFor(mapping_key) ? { account_code: codeFor(mapping_key) } : null,
    } as any,
    {
      resolveAccountingEntityForFiscal: async () => entity,
      getFiscalScope: async () => entity.scope,
    } as any,
    gate as any,
    failures as any,
  );
  const source_documents = (engine as any).source_documents;
  jest.spyOn(source_documents, 'describeForWrite').mockResolvedValue({});
  jest.spyOn(source_documents, 'thirdPartyIdentities').mockResolvedValue(new Map());
  // El reparto del ingreso por producto tiene su propio spec.
  jest.spyOn(engine as any, 'resolveSaleRevenueLines').mockImplementation(async (sale: any) => [
    {
      account_code: codeFor(sale.default_mapping_key), description: sale.label,
      debit_amount: 0, credit_amount: sale.revenue_total,
    },
  ]);
  const listener = new AccountingEventsListener(
    engine, {} as any, gate as any, {} as any, failures as any,
  );

  // Los nombres de los eventos salen del metadato real de `@OnEvent`. Un evento
  // a la vez, en el orden en que llegan, como con el candado de la orden.
  const emitter = new EventEmitter2();
  let events: Promise<unknown> = Promise.resolve();
  for (const handler of [
    'handleCreditSaleCreated', 'handleInstallmentPaymentReceived', 'handleArPaymentRegistered',
    'handleRefundCompleted', 'handleCreditSaleVoided',
  ] as const) {
    const [{ event }] = Reflect.getMetadata(
      EVENT_LISTENER_METADATA, AccountingEventsListener.prototype[handler],
    ) as Array<{ event: string }>;
    emitter.on(event, (payload: any) => {
      events = events.then(() => (listener as any)[handler](payload));
    });
  }

  const receivables = new AccountsReceivableService(
    client as any, emitter,
    { recordModuleCashMovement: jest.fn() } as any, { assertSessionForSales: jest.fn() } as any,
  );
  const audit = { log: jest.fn(), logCustom: jest.fn() };
  const flow = new OrderFlowService(
    client as any, emitter,
    { getSettings: async () => ({ pos: { cash_register: { enabled: false } } }) } as any,
    { assertSessionForSales: jest.fn() } as any, {} as any,
    { releaseReservationsByReference: jest.fn() } as any, {} as any, {} as any, audit as any,
  );
  (flow as any).refundFlowService = new RefundFlowService(
    client as any, emitter, new RefundCalculationService(client as any),
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any,
  );
  const settle = async (work: () => unknown) => {
    await RequestContextService.runIsolated(
      { store_id: STORE, organization_id: ORG, user_id: 9, is_super_admin: false, is_owner: true } as any,
      async () => work(),
    );
    await events;
  };

  /** Saldo (débitos − créditos) por cuenta, sin las que quedan en cero. */
  const balances = () => {
    const net: Record<string, number> = {};
    for (const line of table('accounting_entry_lines')) {
      const { code } = table('chart_of_accounts').find((account) => account.id === line.account_id)!;
      net[code] = (net[code] ?? 0) + Number(line.debit_amount) - Number(line.credit_amount);
    }
    return Object.fromEntries(
      Object.entries(net).map(([code, value]) => [code, Math.round(value * 100) / 100])
        .filter(([, value]) => value !== 0),
    );
  };
  return {
    table, failures, balances,
    sell: () => settle(() => emitter.emit('credit_sale.created', {
      order_id: ORDER, organization_id: ORG, store_id: STORE, order_number: 'ORD-42',
      subtotal_amount: 100000, tax_amount: 19000,
      tax_breakdown: [{ tax_type: 'iva', tax_amount: 19000 }], total_amount: TOTAL,
    })),
    /** Abono POS: su pago, su evento y su reflejo en Cartera con `payment_id`. */
    payFromPos: (amount: number) => settle(async () => {
      const payment = await client.payments.create({ data: {
        order_id: ORDER, store_id: STORE, state: 'succeeded', amount, withheld_amount: 0,
        transaction_id: null, gateway_response: null, paid_at: new Date(),
        store_payment_method_id: METHOD_IDS[method],
      } });
      emitter.emit('installment_payment.received', {
        credit_id: ORDER, installment_id: 1, payment_id: payment.id, amount, store_id: STORE,
        organization_id: ORG, store_payment_method_id: METHOD_IDS[method], credit_number: 'ORD-42',
        installment_number: 1, customer_id: CUSTOMER, order_id: ORDER,
      });
      await receivables.registerPayment(
        RECEIVABLE, { amount, payment_method: method, payment_id: payment.id } as any, 9,
      );
    }),
    /** Abono registrado a mano en Cartera. */
    payFromReceivables: (amount: number) => settle(() =>
      receivables.registerPayment(RECEIVABLE, { amount, payment_method: method } as any, 9)),
    cancel: () => settle(() => flow.cancelOrder(ORDER, { reason: 'El cliente desistió' } as any)),
    entries: () => table('accounting_entries').map((entry) => entry.source_type),
  };
}

type Lane = 'payFromPos' | 'payFromReceivables';

async function run(method: string, abonos: Array<[Lane, number]>) {
  const h = build(method);
  await h.sell();
  for (const [lane, amount] of abonos) await h[lane](amount);
  const paid = h.balances();
  const before = h.entries();
  await h.cancel();
  expect(h.failures.recordFailure).not.toHaveBeenCalled();
  expect(h.failures.recordSkip).not.toHaveBeenCalled();
  expect(h.table('orders')[0].state).toBe('cancelled');
  expect(h.table('accounts_receivable')[0]).toMatchObject({ status: 'cancelled' });
  return {
    paid, before, cancelled: h.balances(), after: h.entries().slice(before.length),
    refunds: h.table('refunds').map((row) => [Number(row.amount), row.state]),
  };
}

describe('Cancelar una venta a crédito: abono POS y abono de Cartera dejan los mismos libros (u3-21)', () => {
  it.each([
    ['cash', codeFor('payment.received.cash')],
    ['bank_transfer', codeFor('payment.received.bank')],
  ])('%s: la 1305 y el dinero quedan igual en los dos carriles, antes y después de cancelar', async (method, money_account) => {
    const pos = await run(method, [['payFromPos', 40000]]);
    const manual = await run(method, [['payFromReceivables', 40000]]);

    // Un solo asiento por el dinero recibido, cada uno el de su carril.
    expect(pos.before).toEqual(['credit_sale.created', 'installment_payment']);
    expect(manual.before).toEqual(['credit_sale.created', 'ar_payment']);

    expect(manual.paid).toEqual(pos.paid);
    expect(manual.paid).toMatchObject({ [AR]: 79000, [money_account]: 40000 });

    expect(manual.refunds).toEqual([[40000, 'completed']]);
    expect(manual.refunds).toEqual(pos.refunds);
    expect(manual.after).toEqual(['refund.completed', 'credit_sale.voided']);
    expect(manual.after).toEqual(pos.after);

    expect(manual.cancelled).toEqual(pos.cancelled);
    expect(manual.cancelled[AR] ?? 0).toBe(0);
    expect(manual.cancelled[money_account] ?? 0).toBe(0);
  });

  it.each(['cash', 'bank_transfer'])(
    '%s: con un abono POS y uno manual en la misma venta, la 1305 también queda en cero',
    async (method) => {
      const mixed = await run(method, [['payFromPos', 40000], ['payFromReceivables', 30000]]);
      const pos = await run(method, [['payFromPos', 40000], ['payFromPos', 30000]]);

      expect(mixed.before).toEqual(['credit_sale.created', 'installment_payment', 'ar_payment']);
      expect(mixed.paid).toEqual(pos.paid);
      expect(mixed.paid[AR]).toBe(49000);
      expect(mixed.cancelled).toEqual(pos.cancelled);
      expect(mixed.cancelled[AR] ?? 0).toBe(0);
    },
  );
});
