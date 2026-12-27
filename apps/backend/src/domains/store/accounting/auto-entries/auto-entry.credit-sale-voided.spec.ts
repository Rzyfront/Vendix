import { AutoEntryService } from './auto-entry.service';
import { AccountingEventsListener } from './accounting-events.listener';

/**
 * QUI-1361 — como contador, quiero que cancelar una venta a crédito saque de la
 * contabilidad lo que quedaba de esa venta, una sola vez, para que la cartera
 * del cliente y los ingresos queden en cero como en la pantalla.
 *
 * El libro es un doble en memoria: cada evento pasa por el servicio real.
 */
type Row = Record<string, any>;

const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
    const value = row?.[key] ?? null;
    if (cond === null || typeof cond !== 'object') return value === cond;
    const ops: Record<string, (c: any) => boolean> = {
      in: (c) => c.includes(value),
      notIn: (c) => !c.includes(value),
      not: (c) => (c !== null && typeof c === 'object' ? !matches({ v: value }, { v: c }) : value !== c),
      gte: (c) => value !== null && value >= c,
      lt: (c) => value !== null && value < c,
      lte: (c) => value !== null && value <= c,
      startsWith: (c) => String(value ?? '').startsWith(c),
    };
    const keys = Object.keys(cond);
    if (keys.length && keys.every((k) => k in ops)) return keys.every((k) => ops[k](cond[k]));
    return value !== null && matches(value, cond);
  });

const CODES: Record<string, string> = {
  'credit_sale.created.accounts_receivable': '130505',
  'credit_sale.created.sales_discount': '417505',
  'credit_sale.created.interest_income': '421005',
  'credit_sale.created.shipping_income': '414505',
  'credit_sale.created.iva_payable': '240802',
  'credit_sale.created.vat_payable': '240802',
  'payment.received.tip_payable': '238005',
  'withholding.suffered.retefuente_receivable': '135515',
  'credit_note.accepted.sales_returns': '417505',
  'credit_note.accepted.iva_payable': '240802',
  'credit_note.accepted.accounts_receivable': '130505',
  'refund.completed.revenue': '417505',
  'refund.completed.iva_payable': '240802',
  'refund.completed.vat_payable': '240802',
  'refund.completed.shipping_income_reversal': '414505',
  'refund.completed.cash': '110505',
  'refund.completed.store_credit': '280505',
  'ar.write_off.bad_debt': '519910',
  'ar.write_off.accounts_receivable': '130505',
};
const ORG = 1;
const STORE = 2;
const ORDER = 70;
const INCOME = ['413505', '414505', '417505'];

function build() {
  const t: Record<string, Row[]> = Object.fromEntries(
    ['invoices', 'refunds', 'return_orders', 'payments', 'invoice_data_requests', 'accounting_entries',
      'accounting_entry_failures', 'invoice_items', 'withholding_concepts', 'fiscal_transmissions',
      'accounts_receivable', 'orders', 'order_events', 'order_items'].map((name) => [name, [] as Row[]]),
  );
  const db: any = Object.fromEntries(Object.keys(t).map((name) => [name, {
    findMany: jest.fn(async ({ where }: any = {}) => t[name].filter((row) => matches(row, where))),
    findFirst: jest.fn(async ({ where, orderBy }: any = {}) => {
      const rows = t[name].filter((row) => matches(row, where));
      return (orderBy?.created_at === 'desc' ? rows.at(-1) : rows[0]) ?? null;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const rows = t[name].filter((row) => matches(row, where));
      rows.forEach((row) => Object.assign(row, data));
      return { count: rows.length };
    }),
  }]));
  db.accounting_entry_lines = {
    findMany: jest.fn(async ({ where }: any) =>
      t.accounting_entries
        .flatMap((entry) => entry.accounting_entry_lines.map((line: any) => ({ ...line, entry })))
        .filter((line) => matches(line, where))),
  };
  db.chart_of_accounts = { findFirst: jest.fn(async () => ({ id: 1 })) };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const service = new AutoEntryService(
    {
      ...db, withoutScope: () => db,
      $transaction: jest.fn(async (run: any) => run({ ...db, $executeRaw: jest.fn() })),
    } as any,
    {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], source: 'default', origin: 'system' } : null),
      resolve: jest.fn(async ({ mapping_key }: any) =>
        CODES[mapping_key] ? { account_code: CODES[mapping_key] } : null),
    } as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    { isAreaEnabled: jest.fn(async () => true), isSubflowEnabled: jest.fn(async () => true) } as any,
    failures as any,
  );
  jest.spyOn(service as any, 'resolveSaleRevenueLines').mockImplementation(async (p: any) => [
    { account_code: '413505', description: p.label, debit_amount: 0, credit_amount: p.revenue_total },
  ]);

  let clock = 0;
  const now = () => new Date(2026, 11, 1, 0, ++clock);
  const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
  const totalOf = (lines: Row[], side: string) => lines.reduce((sum, line) => sum + cents(line[side]), 0);
  const create = jest.spyOn(service, 'createAutoEntry').mockImplementation(async (event: any) => {
    const lines = event.lines.filter(Boolean);
    expect(totalOf(lines, 'debit_amount')).toBe(totalOf(lines, 'credit_amount'));
    expect(lines.every((line: any) => line.debit_amount >= 0 && line.credit_amount >= 0)).toBe(true);
    const found = t.accounting_entries.find(
      (row) => row.source_type === event.source_type && row.source_id === event.source_id,
    );
    if (found) return found as any;
    const entry = {
      id: 1000 + t.accounting_entries.length, organization_id: event.organization_id, store_id: event.store_id ?? null,
      accounting_entity_id: event.accounting_entity_id ?? 5, status: 'posted', created_at: now(),
      source_type: event.source_type, source_id: event.source_id, source_document: event.source_document,
      description: event.description, total_credit: totalOf(lines, 'credit_amount') / 100,
      accounting_entry_lines: lines.map((line: any) => ({
        description: line.description, debit_amount: line.debit_amount, credit_amount: line.credit_amount,
        third_party_id: line.third_party?.id ?? null, third_party_type: line.third_party?.type ?? null,
        third_party_name: line.third_party?.name ?? null, third_party_tax_id: line.third_party?.tax_id ?? null,
        account: { code: line.account_code, accepts_entries: true },
      })),
    };
    t.accounting_entries.push(entry);
    return entry as any;
  });

  const scope = { organization_id: ORG, store_id: STORE };
  const order = { order_id: ORDER, order_number: 'CR-70', ...scope };
  const post = (source_type: string, source_id: number, lines: Array<[string, number, number]>) =>
    service.createAutoEntry({
      source_type, source_id, ...scope, description: source_type,
      lines: lines.map(([account_code, debit_amount, credit_amount]) => ({ account_code, description: source_type, debit_amount, credit_amount })),
    } as any);
  const sale = (extra: Row = {}) => service.onCreditSaleCreated({
    ...order, subtotal_amount: 100000, tax_amount: 19000, tax_breakdown: [{ tax_type: 'iva', tax_amount: 19000 }],
    total_amount: 119000, customer: { id: 44, name: 'Ana', tax_id: '123' }, ...extra,
  } as any);
  /** Abono en efectivo: DR caja / CR cartera. */
  const abono = (id: number, amount: number) =>
    post('installment_payment', id, [['110505', amount, 0], ['130505', 0, amount]]);
  const refundRow = (id: number, amount: number, tax: number, extra: Row = {}) => t.refunds.push({
    id, order_id: ORDER, state: 'completed', amount, subtotal_refund: amount - tax, tax_refund: tax, shipping_refund: 0,
    withholding_reversed: 0, refund_method: 'cash', created_at: now(), refund_items: [],
    orders: { shipping_cost: 0, shipping_tax_amount: 0, order_items: [] }, ...extra,
  });
  const bookRefund = (id: number, extra: Row = {}) => {
    const row = t.refunds.find((refund) => refund.id === id)!;
    return service.onRefundCompleted({
      refund_id: id, ...scope, order_id: ORDER, amount: row.amount, tax_amount: row.tax_refund,
      tax_breakdown: [{ tax_type: 'iva', tax_amount: row.tax_refund }], effective_channel: 'cash', ...extra,
    } as any);
  };
  /** Producto cancelado: el evento del historial que deja la orden. */
  const reduceRow = (id: number, sale_amount: number, tax_amount: number, tip_amount = 0, order_item_ids: number[] = []) => t.order_events.push({
    id, order_id: ORDER, event_type: 'credit_debt_reduced', created_at: now(),
    payload: { order_item_ids, sale_amount, tax_amount, tip_amount, tax_breakdown: tax_amount ? [{ tax_type: 'iva', tax_amount }] : [] },
  });
  const reduce = (id: number, sale_amount: number, tax_amount: number, tip_amount = 0, order_item_ids: number[] = []) => {
    reduceRow(id, sale_amount, tax_amount, tip_amount, order_item_ids);
    return service.onCreditSaleReduced(order);
  };
  /** El último producto: la orden quedó en cero. */
  const close = (id: number, sale_amount: number, tax_amount: number, tip_amount = 0, order_item_ids: number[] = []) => {
    reduceRow(id, sale_amount, tax_amount, tip_amount, order_item_ids);
    t.order_events.at(-1)!.payload.closes_sale = true;
    return service.onCreditSaleReduced(order);
  };
  /** Factura aceptada de la venta a crédito: la venta ya la contabilizó el crédito. */
  const invoice = (id = 10, base = 100000, tax = 19000, invoice_items: Row[] = []) => t.invoices.push({
    id, organization_id: ORG, order_id: ORDER, invoice_type: 'sales_invoice', status: 'accepted',
    accounting_status: 'not_applicable', total_amount: base + tax, tax_amount: tax, created_at: now(),
    invoice_taxes: [{ tax_type: 'iva', tax_amount: tax }], invoice_items,
  });
  const note = (id: number, base: number, tax: number, refund_id: number | null = null, invoice_items: Row[] = []) => {
    if (!t.invoices.length) invoice();
    t.invoices.push({
      id, organization_id: ORG, order_id: ORDER, invoice_type: 'credit_note', status: 'accepted', accounting_status: 'blocked',
      total_amount: base + tax, tax_amount: tax, related_invoice_id: 10, related_invoice: t.invoices[0], refund_id,
      created_at: now(), invoice_taxes: [{ tax_type: 'iva', tax_amount: tax, tax_rate: 19 }], invoice_items,
    });
    return service.onCreditNoteAccepted({
      invoice_id: id, ...scope, subtotal: base, tax_amount: tax,
      tax_breakdown: [{ tax_type: 'iva', tax_amount: tax }], total: base + tax,
    }) as any;
  };
  /** Saldo por cuenta (débitos − créditos), sin las que quedan en cero. */
  const balances = () => {
    const net = new Map<string, number>();
    for (const entry of t.accounting_entries) {
      for (const line of entry.accounting_entry_lines) {
        net.set(line.account.code, (net.get(line.account.code) ?? 0) + cents(line.debit_amount) - cents(line.credit_amount));
      }
    }
    return net;
  };
  const balance = (...codes: string[]) => codes.reduce((sum, code) => sum + (balances().get(code) ?? 0), 0) / 100;
  /** La venta ya no está: sin cartera, ingresos, impuestos, propina, retención ni dinero. */
  const expectNoSale = () => {
    expect(balance(...INCOME)).toBe(0);
    for (const code of ['130505', '240802', '238005', '135515', '110505']) expect([code, balance(code)]).toEqual([code, 0]);
  };
  return {
    t, db, failures, service, create, sale, reduce, reduceRow, close, order, abono, refundRow, bookRefund, note, post, balance, expectNoSale, invoice,
    cancel: () => service.onCreditSaleVoided(order) as Promise<any>,
    reactivate: () => {
      t.order_events.push({ order_id: ORDER, from_state: 'cancelled', created_at: now() });
      return service.onCreditSaleReactivated(order) as Promise<any>;
    },
    /** El mismo aviso otra vez, sin que la orden se haya vuelto a reactivar. */
    repeatReactivation: () => service.onCreditSaleReactivated(order) as Promise<any>,
    entries: (type: string) => t.accounting_entries.filter((entry) => entry.source_type === type),
  };
}

describe('Cancelar un producto de una venta a crédito', () => {
  it('su valor sale de cartera, ingresos e impuestos, una sola vez', async () => {
    const h = build();
    await h.sale();
    await h.reduce(500, 35700, 5700);
    await h.service.onCreditSaleReduced(h.order);
    expect(h.entries('credit_sale.reduced')).toHaveLength(1);
    expect(h.entries('credit_sale.reduced')[0]).toMatchObject({
      source_id: 500, source_document: { type: 'order', id: ORDER }, accounting_entity_id: 5,
    });
    expect(h.balance('130505')).toBe(83300);
    expect(h.balance('240802')).toBe(-13300);
    expect(h.balance(...INCOME)).toBe(-70000);
    // Solo cambia lo que se debe: ni caja ni saldo a favor.
    expect(h.balance('110505', '280505')).toBe(0);
  });

  it('cancelar después la orden reversa solo el resto, y reactivarla lo devuelve', async () => {
    const h = build();
    await h.sale();
    await h.reduce(500, 35700, 5700);
    expect((await h.cancel()).total_credit).toBe(83300);
    h.expectNoSale();
    expect((await h.reactivate()).total_credit).toBe(83300);
    expect(h.balance('130505')).toBe(83300);
    await h.reduce(501, 23800, 3800);
    expect(h.balance('130505')).toBe(59500);
    expect((await h.cancel()).total_credit).toBe(59500);
    h.expectNoSale();
  });

  it('el aviso que llega tarde: la cancelación contabiliza antes lo pendiente y no se repite', async () => {
    const h = build();
    await h.sale();
    h.reduceRow(500, 35700, 5700);
    await h.cancel();
    await h.service.onCreditSaleReduced(h.order);
    expect(h.entries('credit_sale.reduced')).toHaveLength(1);
    h.expectNoSale();
  });

  it('cancelar todos los productos deja la venta en cero, con propina y retención', async () => {
    const h = build();
    await h.sale({
      tip_amount: 5000, total_amount: 124000,
      withholding_breakdown: [{ type: 'retefuente', withholding_type: 'retefuente', amount: 2500 }],
    });
    await h.reduce(500, 62000, 9500, 2500);
    await h.reduce(501, 62000, 9500, 2500);
    h.expectNoSale();
    expect(await h.cancel()).toBeNull();
  });

  describe('el último producto, cuando antes salió otro sin bajar la deuda («Modificar»)', () => {
    it('saca de los libros todo lo que queda de la venta, una sola vez', async () => {
      const h = build();
      await h.sale();
      await h.close(500, 83300, 13300);
      await h.service.onCreditSaleReduced(h.order);
      expect(h.entries('credit_sale.reduced')).toHaveLength(1);
      h.expectNoSale();
      expect(await h.cancel()).toBeNull();
    });

    it('con propina, flete y retención también queda en cero', async () => {
      const h = build();
      await h.sale({
        tip_amount: 5000, shipping_amount: 8000, total_amount: 132000,
        withholding_breakdown: [{ type: 'retefuente', withholding_type: 'retefuente', amount: 2500 }],
      });
      await h.reduce(500, 35700, 5700);
      await h.close(501, 47600, 7600, 2000);
      h.expectNoSale();
    });

    it('sin nada pendiente, el asiento es el del producto y nada más', async () => {
      const h = build();
      await h.sale();
      await h.reduce(500, 35700, 5700);
      await h.close(501, 83300, 13300);
      expect(h.entries('credit_sale.reduced')[1].accounting_entry_lines).toHaveLength(3);
      h.expectNoSale();
    });

    it.each([true, false])('con la nota crédito del producto (antes: %s) no se resta dos veces', async (note_first) => {
      const h = build();
      const B = {
        product_id: 2, product_variant_id: null, description: 'P2', quantity: 1,
        total_amount: 83300, tax_amount: 13300, invoice_taxes: [{ tax_type: 'iva', tax_amount: 13300 }],
      };
      h.t.order_items.push({
        id: 202, order_id: ORDER, product_id: 2, product_variant_id: null, product_name: 'P2', quantity: 1,
        total_price: 70000, tax_amount_item: 13300, cancelled_at: new Date(), order_item_taxes: [{ tax_type: 'iva', tax_amount: 13300 }],
      });
      await h.sale();
      h.invoice(10, 70000, 13300, [B]);
      if (note_first) await h.note(20, 70000, 13300, null, [B]);
      await h.close(500, 83300, 13300, 0, [202]);
      if (!note_first) await h.note(20, 70000, 13300, null, [B]);
      h.expectNoSale();
    });
  });

  it('sin asiento de la venta no crea nada; cuando se contabiliza, entra también el producto cancelado', async () => {
    const h = build();
    await h.reduce(500, 35700, 5700);
    expect(h.create).not.toHaveBeenCalled();
    await h.sale();
    h.t.orders.push({ id: ORDER, state: 'processing', order_number: 'CR-70', store_id: STORE, stores: { organization_id: ORG } });
    await h.service.voidRetriedCreditSale({ order_id: ORDER, organization_id: ORG });
    expect(h.balance('130505')).toBe(83300);
  });

  it('si la cuenta ya se castigó, el producto cancelado después no vuelve a bajar la cartera', async () => {
    const h = build();
    await h.sale();
    h.t.accounts_receivable.push({ id: 90, source_id: ORDER, source_type: 'credit_sale' });
    await h.service.onArWrittenOff({ ar_id: 90, organization_id: ORG, store_id: STORE, amount: 119000 } as any);
    // Lo que deja la orden con la cuenta castigada: la baja, sin nada que contabilizar.
    await h.reduce(500, 0, 0);
    expect(h.entries('credit_sale.reduced')).toHaveLength(0);
    expect(await h.cancel()).toBeNull();
    expect(h.balance('130505')).toBe(0);
  });

  it('un abono posterior y su devolución siguen cuadrando', async () => {
    const h = build();
    await h.sale();
    await h.reduce(500, 35700, 5700);
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55);
    await h.bookRefund(801);
    expect((await h.cancel()).total_credit).toBe(43300);
    h.expectNoSale();
  });

  it('el aviso llega por el evento y respeta el flujo contable apagado', async () => {
    const service = { onCreditSaleReduced: jest.fn() };
    const listener = new AccountingEventsListener(service as any, {} as any, {} as any, {} as any, {} as any);
    const flow = jest.spyOn(listener as any, 'isFlowEnabled').mockResolvedValue(true);
    await listener.handleCreditSaleReduced({ order_id: ORDER, organization_id: ORG, store_id: STORE });
    expect(service.onCreditSaleReduced).toHaveBeenCalledTimes(1);
    flow.mockResolvedValue(false);
    await listener.handleCreditSaleReduced({ order_id: ORDER, organization_id: ORG, store_id: STORE });
    expect(service.onCreditSaleReduced).toHaveBeenCalledTimes(1);
  });
});

/**
 * Como dueño de un restaurante, quiero que cancelar un plato en cocina y hacer su
 * nota crédito ante la DIAN reste esa venta una sola vez, en cualquier orden.
 *
 * Venta a crédito de $119.000 ya facturada: plato A $35.700, plato B $83.300.
 */
describe('Plato cancelado en cocina con la factura ya aceptada, y su nota crédito', () => {
  const billed = (product_id: number, base: number, tax: number, quantity = 1): Row => ({
    product_id, product_variant_id: null, description: `Plato ${product_id}`, quantity,
    total_amount: base + tax, tax_amount: tax, invoice_taxes: [{ tax_type: 'iva', tax_amount: tax }],
  });
  const A = billed(1, 30000, 5700);
  const B = billed(2, 70000, 13300);
  const item = (id: number, product_id: number, base: number, tax: number): Row => ({
    id, order_id: ORDER, product_id, product_variant_id: null, product_name: `Plato ${product_id}`, quantity: 1,
    total_price: base, tax_amount_item: tax, cancelled_at: null, order_item_taxes: [{ tax_type: 'iva', tax_amount: tax }],
  });
  const setup = async () => {
    const h = build();
    h.t.order_items.push(item(201, 1, 30000, 5700), item(202, 2, 70000, 13300));
    await h.sale();
    h.invoice(10, 100000, 19000, [A, B]);
    /** Cocina cancela el plato de esa línea. */
    const kitchen = (event_id: number, line_id: number) => {
      const line = h.t.order_items.find((row) => row.id === line_id)!;
      line.cancelled_at = new Date();
      h.reduceRow(event_id, line.total_price + line.tax_amount_item, line.tax_amount_item, 0, [line_id]);
      return h.service.onCreditSaleReduced(h.order);
    };
    const expectBooks = (receivable: number, tax: number, income: number) =>
      expect([h.balance('130505'), h.balance('240802'), h.balance(...INCOME)]).toEqual([receivable, -tax, -income]);
    return { ...h, kitchen, expectBooks, noteA: (id = 20) => h.note(id, 30000, 5700, null, [A]) };
  };

  it('cancelar y luego la nota del plato: se resta una vez', async () => {
    const h = await setup();
    await h.kitchen(500, 201);
    expect(await h.noteA()).toMatchObject({ skipped: true });
    h.expectBooks(83300, 13300, 70000);
  });

  it('la nota del plato y luego cancelar: se resta una vez, también si el aviso se repite', async () => {
    const h = await setup();
    await h.noteA();
    await h.kitchen(500, 201);
    await h.service.onCreditSaleReduced(h.order);
    expect(h.entries('credit_sale.reduced')).toHaveLength(0);
    h.expectBooks(83300, 13300, 70000);
  });

  it('cancelar y luego la nota por toda la factura: la venta queda en cero', async () => {
    const h = await setup();
    await h.kitchen(500, 201);
    expect((await h.note(20, 100000, 19000, null, [A, B])).total_credit).toBe(83300);
    h.expectNoSale();
  });

  it('la nota por toda la factura y luego cancelar no deja la cartera en negativo', async () => {
    const h = await setup();
    await h.note(20, 100000, 19000, null, [A, B]);
    await h.kitchen(500, 201);
    h.expectNoSale();
  });

  it('una nota de otro plato es otra devolución: se restan las dos', async () => {
    for (const note_first of [true, false]) {
      const h = await setup();
      if (!note_first) await h.kitchen(500, 201);
      await h.note(20, 70000, 13300, null, [B]);
      if (note_first) await h.kitchen(500, 201);
      h.expectNoSale();
    }
  });

  it('una nota por parte del plato: la cancelación resta solo lo que falta, con su impuesto', async () => {
    const h = await setup();
    await h.note(20, 10000, 1900, null, [billed(1, 10000, 1900)]);
    await h.kitchen(500, 201);
    expect(h.entries('credit_sale.reduced')[0].total_credit).toBe(23800);
    h.expectBooks(83300, 13300, 70000);
  });

  it('dos platos iguales y la nota de uno: el segundo cancelado sí se resta', async () => {
    const h = build();
    h.t.order_items.push(item(201, 1, 50000, 9500), item(202, 1, 50000, 9500));
    await h.sale();
    h.invoice(10, 100000, 19000, [billed(1, 100000, 19000, 2)]);
    await h.note(20, 50000, 9500, null, [billed(1, 50000, 9500)]);
    for (const [event_id, line] of [[500, 201], [501, 202]]) {
      h.t.order_items.find((row) => row.id === line)!.cancelled_at = new Date();
      await h.reduce(event_id, 59500, 9500, 0, [line]);
      expect(h.balance('130505')).toBe(event_id === 500 ? 59500 : 0);
    }
    h.expectNoSale();
    // Y su nota tampoco vuelve a restarlo.
    await h.note(21, 50000, 9500, null, [billed(1, 50000, 9500)]);
    h.expectNoSale();
  });

  it('cancelado antes de facturar: la nota de esa factura resta completa', async () => {
    const h = build();
    h.t.order_items.push(item(201, 1, 30000, 5700), item(202, 2, 70000, 13300));
    await h.sale();
    await h.reduce(500, 35700, 5700, 0, [201]);
    h.invoice(10, 70000, 13300, [B]);
    expect((await h.note(20, 70000, 13300, null, [B])).total_credit).toBe(83300);
    h.expectNoSale();
  });

  it('la propina del plato sale aunque la nota ya haya restado el plato', async () => {
    const h = build();
    h.t.order_items.push(item(201, 1, 30000, 5700), item(202, 2, 70000, 13300));
    await h.sale({ tip_amount: 10000, total_amount: 129000 });
    h.invoice(10, 100000, 19000, [A, B]);
    await h.note(20, 30000, 5700, null, [A]);
    await h.reduce(500, 38700, 5700, 3000, [201]);
    expect(h.balance('238005')).toBe(-7000);
    expect(h.balance('130505')).toBe(90300);
  });

  it('cancelar después la orden reversa solo el resto, en los dos órdenes', async () => {
    for (const note_first of [true, false]) {
      const h = await setup();
      if (note_first) await h.noteA();
      await h.kitchen(500, 201);
      if (!note_first) await h.noteA();
      expect((await h.cancel()).total_credit).toBe(83300);
      h.expectNoSale();
      expect((await h.reactivate()).total_credit).toBe(83300);
      h.expectBooks(83300, 13300, 70000);
    }
  });

  it('nota total, plato cancelado, orden cancelada y reactivada: vuelve lo que la orden debe', async () => {
    for (const note_first of [true, false]) {
      const h = await setup();
      if (note_first) await h.note(20, 100000, 19000, null, [A, B]);
      await h.kitchen(500, 201);
      if (!note_first) await h.note(20, 100000, 19000, null, [A, B]);
      expect(await h.cancel()).toBeNull();
      await h.reactivate();
      h.expectBooks(83300, 13300, 70000);
    }
  });
});

describe('Devolver por «Pago original» lo pagado con efectivo y saldo a favor', () => {
  it('cada parte sale de su cuenta: caja y saldo a favor', async () => {
    const h = build();
    await h.sale();
    h.refundRow(801, 119000, 19000);
    await h.bookRefund(801, {
      payouts: [{ effective_channel: 'cash', amount: 49500 }, { effective_channel: 'store_credit', amount: 69500 }],
    });
    expect(h.balance('110505')).toBe(-49500);
    expect(h.balance('280505')).toBe(-69500);
    expect(h.balance('240802')).toBe(0);
    expect(h.balance(...INCOME)).toBe(0);
  });

  it('en dos devoluciones, la que sale entera por un solo medio va a su cuenta y no a la del primer pago', async () => {
    const h = build();
    await h.sale();
    h.refundRow(801, 49500, 7903.36);
    await h.bookRefund(801);
    h.refundRow(802, 69500, 11096.64);
    await h.bookRefund(802, { payouts: [{ effective_channel: 'store_credit', amount: 69500 }] });
    expect(h.balance('110505')).toBe(-49500);
    expect(h.balance('280505')).toBe(-69500);
  });

  it('si las partes no suman lo devuelto, sale todo por el canal de siempre', async () => {
    const h = build();
    await h.sale();
    h.refundRow(801, 40000, 6386.55);
    await h.bookRefund(801, { payouts: [{ effective_channel: 'store_credit', amount: 10 }] });
    expect(h.balance('110505')).toBe(-40000);
    expect(h.balance('280505')).toBe(0);
  });
});

describe('Cancelar una venta a crédito reversa su asiento (QUI-1361)', () => {
  it('sin abonos: es el espejo exacto de la venta, en las mismas cuentas y a nombre del cliente', async () => {
    const h = build();
    await h.sale();
    const entry = await h.cancel();
    expect(entry.accounting_entry_lines.map((l: any) => [l.account.code, l.debit_amount, l.credit_amount, l.third_party_id])).toEqual([
      ['130505', 0, 119000, 44], ['413505', 100000, 0, null], ['240802', 19000, 0, null],
    ]);
    expect(entry).toMatchObject({ source_document: { type: 'order', id: ORDER }, accounting_entity_id: 5 });
    h.expectNoSale();
  });

  it('el aviso repetido no reversa dos veces', async () => {
    const h = build();
    await h.sale();
    const first = await h.cancel();
    expect((await h.cancel()).id).toBe(first.id);
    expect(h.entries('credit_sale.voided')).toHaveLength(1);
    h.expectNoSale();
  });

  it('sin asiento de venta no crea nada', async () => {
    const h = build();
    expect(await h.cancel()).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('con un abono devuelto: solo reversa lo que el reembolso no reversó', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55);
    await h.bookRefund(801);
    const entry = await h.cancel();
    expect(entry.total_credit).toBe(79000);
    h.expectNoSale();
  });

  it('con un reembolso que la pasarela aún no confirma: queda en cero cuando se confirme', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55, { state: 'processing' });
    expect((await h.cancel()).total_credit).toBe(79000);
    h.t.refunds[0].state = 'completed';
    await h.bookRefund(801);
    h.expectNoSale();
  });

  it('propina, descuento, flete y retención, con un abono devuelto', async () => {
    const h = build();
    // 100.000 − 10.000 + 17.100 de IVA + 8.000 de flete + 5.000 de propina.
    await h.sale({
      tax_amount: 17100, tax_breakdown: [{ tax_type: 'iva', tax_amount: 17100 }], discount_amount: 10000,
      shipping_amount: 8000, tip_amount: 5000, total_amount: 120100,
      withholding_breakdown: [{
        withholding_type: 'retefuente', concept_code: 'RTE', rate: 0.025, base: 90000, amount: 2250,
        role: 'suffered', account_role: 'withholding.suffered.retefuente_receivable', account_code: null,
      }],
    });
    expect(h.balance('135515')).toBe(2250);
    await h.abono(1, 30000);
    h.refundRow(801, 30000, 4270);
    await h.bookRefund(801);
    expect((await h.cancel()).total_credit).toBe(90100);
    h.expectNoSale();
  });

  it('una nota crédito por toda la venta, antes: no queda nada por reversar', async () => {
    const h = build();
    await h.sale();
    await h.note(20, 100000, 19000);
    expect(await h.cancel()).toBeNull();
    h.expectNoSale();
  });

  it('una nota crédito aceptada después de cancelar no reversa otra vez', async () => {
    const h = build();
    await h.sale();
    await h.cancel();
    expect(await h.note(20, 100000, 19000)).toMatchObject({
      skipped: true, reason: 'sale_reversal_already_posted_by_cancellation',
    });
    h.expectNoSale();
  });

  it('nota crédito tardía y reembolso pendiente: cada peso se reversa una vez', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55, { state: 'processing' });
    await h.cancel();
    await h.note(20, 100000, 19000);
    h.t.refunds[0].state = 'completed';
    await h.bookRefund(801);
    h.expectNoSale();
  });

  it('una devolución parcial anterior, con su nota y su reembolso, se descuenta una vez', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 50000);
    h.refundRow(801, 23800, 3800);
    await h.note(20, 20000, 3800, 801);
    await h.bookRefund(801);
    h.refundRow(802, 26200, 4183.19);
    await h.bookRefund(802);
    expect((await h.cancel()).total_credit).toBe(69000);
    h.expectNoSale();
  });

  it('lo castigado en cartera no se reversa otra vez', async () => {
    const h = build();
    await h.sale();
    h.t.accounts_receivable.push({ id: 90, source_id: ORDER, source_type: 'credit_sale' });
    await h.service.onArWrittenOff({ ar_id: 90, organization_id: ORG, store_id: STORE, amount: 19000 } as any);
    expect((await h.cancel()).total_credit).toBe(100000);
    expect(h.balance('130505')).toBe(0);
    expect(h.balance('240802')).toBe(0);
  });

  it('un reembolso que falló al contabilizarse y espera en la bandeja cuenta como hecho', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55);
    h.t.accounting_entry_failures.push({
      organization_id: ORG, source_type: 'refund.completed', source_id: 801, resolved_at: null, error_message: 'boom',
      event_payload: { lines: [
        { account_code: '417505', description: 'Devoluciones en ventas (reversa)', debit_amount: 33613.45, credit_amount: 0 },
        { account_code: '240802', description: 'IVA (reversa devolución) (IVA)', debit_amount: 6386.55, credit_amount: 0 },
        { account_code: '110505', description: 'Reembolso', debit_amount: 0, credit_amount: 40000 },
      ] },
    });
    expect((await h.cancel()).total_credit).toBe(79000);
  });

  it('reactivar devuelve la venta a los libros y volver a cancelar la reversa de nuevo', async () => {
    const h = build();
    await h.sale();
    await h.abono(1, 40000);
    h.refundRow(801, 40000, 6386.55);
    await h.bookRefund(801);
    await h.cancel();
    await h.reactivate();
    await h.reactivate();
    expect(h.entries('credit_sale.reinstated')).toHaveLength(1);
    expect(h.balance('130505')).toBe(79000);

    await h.abono(2, 10000);
    h.refundRow(802, 10000, 1596.64);
    await h.bookRefund(802);
    expect((await h.cancel()).total_credit).toBe(69000);
    expect(h.entries('credit_sale.voided')).toHaveLength(2);
    h.expectNoSale();
  });

  describe('reactivar una venta cancelada con nota crédito total', () => {
    /** Lo que la orden y Cartera vuelven a deber, con su ingreso y su IVA. */
    const expectOwed = (h: ReturnType<typeof build>, owed: number, tax: number) => {
      expect(h.balance('130505')).toBe(owed);
      expect(h.balance('240802')).toBeCloseTo(-tax, 2);
      expect(h.balance(...INCOME)).toBeCloseTo(tax - owed, 2);
    };

    it('sin abonos: vuelve entera, una sola vez, y al pagarla la cuenta por cobrar queda en cero', async () => {
      const h = build();
      await h.sale();
      await h.note(20, 100000, 19000);
      expect(await h.cancel()).toBeNull();
      expect((await h.reactivate()).total_credit).toBe(119000);
      await h.repeatReactivation();
      expect(h.entries('credit_sale.reinstated')).toHaveLength(1);
      expectOwed(h, 119000, 19000);

      await h.abono(1, 119000);
      expect(h.balance('130505')).toBe(0);
      expect(h.balance('110505')).toBe(119000);
    });

    it('con 40.000 devueltos al cancelar: vuelve por los 79.000 que la orden debe', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      await h.note(20, 100000, 19000);
      h.refundRow(801, 40000, 6386.55);
      await h.bookRefund(801);
      expect(await h.cancel()).toBeNull();
      expect((await h.reactivate()).total_credit).toBe(79000);
      expectOwed(h, 79000, 12613.45);
      expect(h.balance('110505')).toBe(0);
    });

    it('con un reembolso que la pasarela confirma después de reactivar: cuadra al confirmarse', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      await h.note(20, 100000, 19000);
      h.refundRow(801, 40000, 6386.55, { state: 'processing' });
      await h.cancel();
      await h.reactivate();
      h.t.refunds[0].state = 'completed';
      await h.bookRefund(801);
      expectOwed(h, 79000, 12613.45);
    });

    it('con propina, que la nota no cubre: vuelven la venta y la propina', async () => {
      const h = build();
      await h.sale({ tip_amount: 5000, total_amount: 124000 });
      await h.note(20, 100000, 19000);
      expect((await h.cancel()).total_credit).toBe(5000);
      h.expectNoSale();
      expect((await h.reactivate()).total_credit).toBe(124000);
      expect(h.balance('130505')).toBe(124000);
      expect(h.balance('238005')).toBe(-5000);
    });

    it('un crédito pagado del todo y devuelto al cancelar no debe nada: no crea asiento', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 119000);
      await h.note(20, 100000, 19000);
      h.refundRow(801, 119000, 19000);
      await h.bookRefund(801);
      await h.cancel();
      expect(await h.reactivate()).toBeNull();
      h.expectNoSale();
    });

    it('una devolución posterior reversa su parte, y cancelar otra vez deja todo en cero', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      await h.note(20, 100000, 19000);
      h.refundRow(801, 40000, 6386.55);
      await h.bookRefund(801);
      await h.cancel();
      await h.reactivate();

      await h.abono(2, 10000);
      h.refundRow(802, 10000, 1596.64);
      await h.bookRefund(802);
      expectOwed(h, 69000, 11016.81);
      expect((await h.cancel()).total_credit).toBe(69000);
      h.expectNoSale();
      expect((await h.reactivate()).total_credit).toBe(69000);
      expectOwed(h, 69000, 11016.81);
    });

    it('facturada de nuevo y cancelada otra vez con su nota: cero, y reactivar la devuelve', async () => {
      const h = build();
      await h.sale();
      await h.note(20, 100000, 19000);
      await h.cancel();
      await h.reactivate();
      h.t.invoices.push({ ...h.t.invoices[0], id: 30, created_at: new Date(2026, 11, 2) });
      h.t.invoices.push({
        ...h.t.invoices[1], id: 31, related_invoice_id: 30, related_invoice: h.t.invoices[2], created_at: new Date(2026, 11, 2, 1),
      });
      await h.service.onCreditNoteAccepted({
        invoice_id: 31, organization_id: ORG, store_id: STORE, subtotal: 100000, tax_amount: 19000,
        tax_breakdown: [{ tax_type: 'iva', tax_amount: 19000 }], total: 119000,
      });
      expect(await h.cancel()).toBeNull();
      h.expectNoSale();
      h.t.order_events.push({ order_id: ORDER, from_state: 'cancelled', created_at: new Date(2026, 11, 3) });
      expect((await h.repeatReactivation()).total_credit).toBe(119000);
      expectOwed(h, 119000, 19000);
    });

    it('un reembolso que se confirma después de cancelar otra vez reversa su parte', async () => {
      const h = build();
      await h.sale();
      await h.note(20, 100000, 19000);
      await h.cancel();
      await h.reactivate();
      await h.abono(1, 40000);
      h.refundRow(801, 40000, 6386.55, { state: 'processing' });
      await h.cancel();
      h.t.refunds[0].state = 'completed';
      await h.bookRefund(801);
      h.expectNoSale();
    });

    it('la nota que la DIAN acepta después de reactivar no vuelve a sacar la venta', async () => {
      const h = build();
      await h.sale();
      await h.cancel();
      const issued_at = new Date(2026, 11, 1, 0, 0, 30);
      await h.reactivate();
      const accept = h.service.onCreditNoteAccepted.bind(h.service);
      const spy = jest.spyOn(h.service, 'onCreditNoteAccepted').mockImplementation((data: any) => {
        h.t.invoices.at(-1)!.created_at = issued_at;
        return accept(data);
      });
      expect(await h.note(20, 100000, 19000)).toMatchObject({ skipped: true });
      spy.mockRestore();
      expectOwed(h, 119000, 19000);
    });

    it('volver a cancelar retira la reactivación que espera en la bandeja', async () => {
      const h = build();
      await h.sale();
      await h.note(20, 100000, 19000);
      await h.cancel();
      h.t.accounting_entry_failures.push({
        organization_id: ORG, source_type: 'credit_sale.reinstated', source_id: h.entries('credit_sale.created')[0].id,
        resolved_at: null, error_message: 'FISCAL_PERIOD_CLOSED', event_payload: { lines: [] },
      });
      await h.cancel();
      expect(h.t.accounting_entry_failures[0].resolved_at).not.toBeNull();
      h.expectNoSale();
    });

    it('la nota de una devolución parcial sigue contando: solo vuelve lo cancelado', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 23800);
      h.refundRow(801, 23800, 3800);
      await h.note(20, 20000, 3800, 801);
      await h.bookRefund(801);
      await h.cancel();
      expect((await h.reactivate()).total_credit).toBe(95200);
      expectOwed(h, 95200, 15200);
    });
  });

  describe('con un paso que falló y espera en la bandeja', () => {
    /** El próximo asiento de ese tipo falla y queda en la bandeja. */
    const failNext = (h: ReturnType<typeof build>, source_type: string) => {
      const post = h.create.getMockImplementation()!;
      h.create.mockImplementation(async (event: any) => {
        if (event.source_type !== source_type) return post(event);
        h.create.mockImplementation(post);
        h.t.accounting_entry_failures.push({
          organization_id: ORG, source_type, source_id: event.source_id, resolved_at: null,
          error_message: 'FISCAL_PERIOD_CLOSED', event_payload: event,
        });
        throw new Error('FISCAL_PERIOD_CLOSED');
      });
    };
    /** «Reintentar» en la bandeja: solo lo que sigue pendiente. */
    const retry = async (h: ReturnType<typeof build>) => {
      for (const row of h.t.accounting_entry_failures.filter((failure) => !failure.resolved_at)) {
        await h.service.createAutoEntry(row.event_payload);
        row.resolved_at = new Date();
      }
    };

    it('reactivar retira la reversa pendiente: el reintento no saca la venta activa', async () => {
      const h = build();
      await h.sale();
      failNext(h, 'credit_sale.voided');
      await expect(h.cancel()).rejects.toThrow('FISCAL_PERIOD_CLOSED');
      expect(await h.reactivate()).toBeNull();
      await retry(h);
      expect(h.entries('credit_sale.voided')).toHaveLength(0);
      expect(h.balance('130505')).toBe(119000);

      await h.cancel();
      h.expectNoSale();
    });

    it('una nota crédito aceptada mientras espera no reversa otra vez', async () => {
      const h = build();
      await h.sale();
      failNext(h, 'credit_sale.voided');
      await expect(h.cancel()).rejects.toThrow();
      expect(await h.note(20, 100000, 19000)).toMatchObject({
        skipped: true, reason: 'sale_reversal_already_posted_by_cancellation', covering_entry_ids: [],
      });
      await retry(h);
      h.expectNoSale();
    });

    it('el aviso repetido no crea otra reversa', async () => {
      const h = build();
      await h.sale();
      failNext(h, 'credit_sale.voided');
      await expect(h.cancel()).rejects.toThrow();
      expect(await h.cancel()).toBeNull();
      await retry(h);
      expect(h.entries('credit_sale.voided')).toHaveLength(1);
      h.expectNoSale();
    });

    describe('la venta misma había fallado', () => {
      /** «Reintentar» sobre la venta, como lo hace la cola. */
      const retrySale = async (h: ReturnType<typeof build>, state: string) => {
        h.t.orders.push({ id: ORDER, state, order_number: 'CR-70', store_id: STORE, stores: { organization_id: ORG } });
        await retry(h);
        return h.service.voidRetriedCreditSale({ order_id: ORDER, organization_id: ORG });
      };

      it('cancelada antes del reintento: la venta entra y se reversa', async () => {
        const h = build();
        failNext(h, 'credit_sale.created');
        await expect(h.sale()).rejects.toThrow();
        expect(await h.cancel()).toBeNull();
        await retrySale(h, 'cancelled');
        expect(h.entries('credit_sale.created')).toHaveLength(1);
        expect(h.entries('credit_sale.voided')).toHaveLength(1);
        h.expectNoSale();
      });

      it('con un abono ya devuelto: solo reversa lo que falta', async () => {
        const h = build();
        failNext(h, 'credit_sale.created');
        await expect(h.sale()).rejects.toThrow();
        await h.abono(1, 40000);
        h.refundRow(80, 40000, 6386.55);
        await h.bookRefund(80);
        await h.cancel();
        expect((await retrySale(h, 'cancelled'))!.total_credit).toBe(79000);
        h.expectNoSale();
      });

      it('si la venta sigue viva, el reintento no la reversa', async () => {
        const h = build();
        failNext(h, 'credit_sale.created');
        await expect(h.sale()).rejects.toThrow();
        expect(await retrySale(h, 'processing')).toBeNull();
        expect(h.balance('130505')).toBe(119000);
      });
    });

    it('volver a cancelar retira la reactivación pendiente', async () => {
      const h = build();
      await h.sale();
      await h.cancel();
      failNext(h, 'credit_sale.reinstated');
      await expect(h.reactivate()).rejects.toThrow();
      await h.cancel();
      await retry(h);
      expect(h.entries('credit_sale.reinstated')).toHaveLength(0);
      h.expectNoSale();
    });
  });

  it('una reactivación contabilizada tarde no olvida lo devuelto mientras esperaba', async () => {
    const h = build();
    await h.sale();
    await h.cancel();
    // La venta ya está activa, pero su asiento entra después de este reembolso.
    await h.abono(1, 10000);
    h.refundRow(801, 10000, 1596.64);
    await h.bookRefund(801);
    await h.reactivate();
    expect(h.balance('130505')).toBe(109000);
    expect((await h.cancel()).total_credit).toBe(109000);
    h.expectNoSale();
  });

  it.each([
    ['en proceso', { gateway_response: { unbooked_amount: 30000, refund_tip_amount: 0 } }],
    ['ya confirmado por la pasarela', {
      state: 'completed',
      gateway_response: { status: 'VOIDED' },
      payments: { amount: 30000, gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' } },
    }],
  ])('QUI-1311: dinero que entró sin asiento y se devuelve sin él (%s) no se espera', async (_name, extra) => {
    const h = build();
    await h.sale();
    h.refundRow(801, 30000, 0, { state: 'processing', notes: 'Cancelación ADR-13; pierna pago #1', ...extra });
    expect((await h.cancel()).total_credit).toBe(119000);
    h.expectNoSale();
  });

  describe('un reembolso que la cancelación esperaba se cierra como fallido', () => {
    /** Venta con abonos; al cancelar, cada uno se devuelve y sigue en proceso. */
    const cancelledWaiting = async (amounts: Array<[number, number]> = [[40000, 6386.55]]) => {
      const h = build();
      await h.sale();
      for (const [index, [amount, tax]] of amounts.entries()) {
        await h.abono(index + 1, amount);
        h.refundRow(801 + index, amount, tax, { state: 'processing' });
      }
      await h.cancel();
      return h;
    };
    const fail = (h: ReturnType<typeof build>, id = 801) => {
      h.t.refunds.find((row) => row.id === id)!.state = 'failed';
    };
    /** Fuera de los libros, salvo el dinero que la tienda no devolvió. */
    const expectOnlyHeld = (h: ReturnType<typeof build>, held: number) => {
      expect(h.balance(...INCOME)).toBe(0);
      expect(h.balance('240802')).toBe(0);
      expect(h.balance('110505')).toBe(held);
      expect(h.balance('130505')).toBe(-held);
    };
    const rests = (h: ReturnType<typeof build>) => h.entries('credit_sale.voided_rest');

    it('completa el ingreso y el IVA que faltaban, una sola vez', async () => {
      const h = await cancelledWaiting();
      expect(h.balance('240802')).toBe(-6386.55);
      fail(h);
      expect((await h.cancel()).total_credit).toBe(40000);
      expectOnlyHeld(h, 40000);
      await h.cancel();
      expect(rests(h)).toHaveLength(1);
      expectOnlyHeld(h, 40000);
    });

    it('sin reembolsos fallidos, repetir el aviso no agrega nada', async () => {
      const h = await cancelledWaiting();
      await h.cancel();
      await h.bookRefund(801);
      await h.cancel();
      expect(rests(h)).toHaveLength(0);
      h.expectNoSale();
    });

    it('un reembolso fallido antes de cancelar no se cuenta dos veces', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      h.refundRow(801, 40000, 6386.55, { state: 'failed' });
      await h.cancel();
      await h.cancel();
      expect(rests(h)).toHaveLength(0);
      expectOnlyHeld(h, 40000);
    });

    it('dos reembolsos: uno falla y el otro se paga; o fallan los dos', async () => {
      const parts: Array<[number, number]> = [[40000, 6386.55], [23800, 3800]];
      const one = await cancelledWaiting(parts);
      fail(one);
      await one.cancel();
      await one.bookRefund(802);
      await one.cancel();
      expect(rests(one)).toHaveLength(1);
      expectOnlyHeld(one, 40000);

      const both = await cancelledWaiting(parts);
      fail(both);
      await both.cancel();
      fail(both, 802);
      await both.cancel();
      expect(rests(both)).toHaveLength(2);
      expectOnlyHeld(both, 63800);
    });

    it('el abono era toda la venta: al fallar, la cancelación la reversa entera', async () => {
      const h = await cancelledWaiting([[119000, 19000]]);
      expect(h.entries('credit_sale.voided')).toHaveLength(0);
      fail(h);
      expect((await h.cancel()).total_credit).toBe(119000);
      expectOnlyHeld(h, 119000);
    });

    it('reactivar devuelve la venta entera y cancelar otra vez la saca entera', async () => {
      const h = await cancelledWaiting();
      fail(h);
      await h.cancel();
      expect((await h.reactivate()).total_credit).toBe(119000);
      expect(h.balance('130505')).toBe(79000);
      expect(h.balance('240802')).toBe(-19000);
      await h.cancel();
      expectOnlyHeld(h, 40000);
    });

    it('si falla después de reactivar, la siguiente cancelación recupera esa parte', async () => {
      const h = await cancelledWaiting();
      await h.reactivate();
      fail(h);
      expect((await h.cancel()).total_credit).toBe(119000);
      expectOnlyHeld(h, 40000);
      await h.reactivate();
      h.refundRow(802, 40000, 6386.55, { state: 'processing' });
      await h.cancel();
      expect(h.balance('240802')).toBe(-6386.55);
      await h.bookRefund(802);
      h.expectNoSale();
      expect(rests(h)).toHaveLength(0);
    });

    it('falla después de reactivar y de cancelar otra vez: también se completa', async () => {
      const h = await cancelledWaiting();
      await h.reactivate();
      await h.cancel();
      fail(h);
      await h.cancel();
      expect(rests(h)).toHaveLength(1);
      expectOnlyHeld(h, 40000);
    });

    it('con nota crédito total: la nota ya reversó esa parte y no se repite', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      h.refundRow(801, 40000, 6386.55, { state: 'processing' });
      await h.note(20, 100000, 19000);
      await h.cancel();
      fail(h);
      await h.cancel();
      expect(rests(h)).toHaveLength(0);
      expectOnlyHeld(h, 40000);
      expect((await h.reactivate()).total_credit).toBe(119000);
      expect(h.balance('130505')).toBe(79000);
    });

    describe('con un paso en la bandeja', () => {
      const failNext = (h: ReturnType<typeof build>, source_type: string) => {
        const post = h.create.getMockImplementation()!;
        h.create.mockImplementation(async (event: any) => {
          if (event.source_type !== source_type) return post(event);
          h.create.mockImplementation(post);
          h.t.accounting_entry_failures.push({
            organization_id: ORG, source_type, source_id: event.source_id, resolved_at: null,
            error_message: 'FISCAL_PERIOD_CLOSED', event_payload: event,
          });
          throw new Error('FISCAL_PERIOD_CLOSED');
        });
      };
      const retry = async (h: ReturnType<typeof build>) => {
        for (const row of h.t.accounting_entry_failures.filter((failure) => !failure.resolved_at)) {
          await h.service.createAutoEntry(row.event_payload);
          row.resolved_at = new Date();
        }
      };

      it('la reversa esperaba: se arma de nuevo con lo que falta', async () => {
        const h = build();
        await h.sale();
        await h.abono(1, 40000);
        h.refundRow(801, 40000, 6386.55, { state: 'processing' });
        failNext(h, 'credit_sale.voided');
        await expect(h.cancel()).rejects.toThrow();
        fail(h);
        await h.cancel();
        await retry(h);
        expect(h.entries('credit_sale.voided')).toHaveLength(1);
        expectOnlyHeld(h, 40000);
      });

      it('el complemento falla y se reintenta: entra una sola vez', async () => {
        const h = await cancelledWaiting();
        fail(h);
        failNext(h, 'credit_sale.voided_rest');
        await expect(h.cancel()).rejects.toThrow();
        await h.cancel();
        await retry(h);
        expect(rests(h)).toHaveLength(1);
        expectOnlyHeld(h, 40000);
      });

      it('reactivar retira el complemento pendiente, y cancelar otra vez lo recupera', async () => {
        const h = await cancelledWaiting();
        fail(h);
        failNext(h, 'credit_sale.voided_rest');
        await expect(h.cancel()).rejects.toThrow();
        await h.reactivate();
        await retry(h);
        expect(rests(h)).toHaveLength(0);
        expect(h.balance('130505')).toBe(79000);
        await h.cancel();
        expectOnlyHeld(h, 40000);
      });
    });
  });

  describe('un fallo antes de armar el asiento', () => {
    const event = { order_id: ORDER, order_number: 'CR-70', organization_id: ORG, store_id: STORE };
    const listen = (h: ReturnType<typeof build>) => {
      const instance = Object.create(AccountingEventsListener.prototype) as AccountingEventsListener;
      Object.assign(instance, {
        auto_entry_service: h.service, logger: { log: jest.fn(), error: jest.fn() }, isFlowEnabled: jest.fn(async () => true),
      });
      return instance;
    };
    const setState = (h: ReturnType<typeof build>, state: string) => {
      h.t.orders = [{ id: ORDER, state, order_number: 'CR-70', store_id: STORE, stores: { organization_id: ORG } }];
      h.db.orders.findFirst.mockImplementation(async () => h.t.orders[0]);
    };
    const retry = (h: ReturnType<typeof build>) =>
      h.service.retryCreditSaleLifecycle({ order_id: ORDER, organization_id: ORG });

    it('al leer las devoluciones: queda en la bandeja y el reintento reversa una sola vez', async () => {
      const h = build();
      await h.sale();
      h.db.refunds.findMany.mockRejectedValueOnce(new Error('timeout'));
      await listen(h).handleCreditSaleVoided(event);
      expect(h.entries('credit_sale.voided')).toHaveLength(0);
      expect(h.failures.recordFailure).toHaveBeenCalledTimes(1);
      expect(h.failures.recordFailure).toHaveBeenCalledWith(
        expect.objectContaining({ source_type: 'credit_sale.lifecycle', source_id: ORDER, organization_id: ORG, store_id: STORE }),
        expect.objectContaining({ message: 'timeout' }),
      );

      setState(h, 'cancelled');
      await retry(h);
      await retry(h);
      expect(h.entries('credit_sale.voided')).toHaveLength(1);
      h.expectNoSale();
    });

    it('si la venta se reactivó antes del reintento, no la saca de los libros', async () => {
      const h = build();
      await h.sale();
      h.db.accounting_entries.findFirst.mockRejectedValueOnce(new Error('timeout'));
      await listen(h).handleCreditSaleVoided(event);
      await listen(h).handleCreditSaleReactivated(event);
      setState(h, 'processing');
      await retry(h);
      expect(h.entries('credit_sale.voided')).toHaveLength(0);
      expect(h.balance('130505')).toBe(119000);
    });

    it('al reactivar: el reintento la devuelve a los libros', async () => {
      const h = build();
      await h.sale();
      await h.cancel();
      h.db.accounting_entries.findFirst.mockRejectedValueOnce(new Error('timeout'));
      await listen(h).handleCreditSaleReactivated(event);
      expect(h.failures.recordFailure).toHaveBeenCalledTimes(1);
      setState(h, 'processing');
      await retry(h);
      expect(h.balance('130505')).toBe(119000);
    });

    it('si falla el asiento ya armado, solo queda su propia fila', async () => {
      const h = build();
      await h.sale();
      h.create.mockRestore();
      jest.spyOn(h.service, 'postAutoEntry').mockRejectedValue(new Error('sin cuenta'));
      await listen(h).handleCreditSaleVoided(event);
      expect(h.failures.recordFailure).toHaveBeenCalledTimes(1);
      expect(h.failures.recordFailure.mock.calls[0][0]).toMatchObject({ source_type: 'credit_sale.voided' });
    });
  });

  describe('el aviso de cancelación se procesa después del de reactivación', () => {
    const live = (h: ReturnType<typeof build>) =>
      h.t.orders.push({ id: ORDER, state: 'processing', stores: { organization_id: ORG } });

    it('la venta activa sigue en los libros, también si el aviso se repite', async () => {
      const h = build();
      await h.sale();
      live(h);
      await h.reactivate();
      await h.cancel();
      expect(h.balance('130505')).toBe(119000);
      expect(h.balance(...INCOME)).toBe(-100000);
      await h.cancel();
      expect(h.balance('130505')).toBe(119000);
    });

    it('con 40.000 devueltos al cancelar: quedan los 79.000 que la orden debe', async () => {
      const h = build();
      await h.sale();
      await h.abono(1, 40000);
      h.refundRow(801, 40000, 6386.55);
      await h.bookRefund(801);
      live(h);
      await h.reactivate();
      await h.cancel();
      expect(h.balance('130505')).toBe(79000);
      expect(h.balance('240802')).toBeCloseTo(-12613.45, 2);
    });

    it('con nota crédito total: la venta vuelve entera una sola vez', async () => {
      const h = build();
      await h.sale();
      await h.note(20, 100000, 19000);
      live(h);
      await h.reactivate();
      await h.cancel();
      expect(h.balance('130505')).toBe(119000);
      expect(h.balance('240802')).toBe(-19000);
    });

    it('en el orden normal, pero con la venta ya reactivada: el segundo aviso no agrega nada', async () => {
      const h = build();
      await h.sale();
      live(h);
      await h.cancel();
      await h.reactivate();
      expect(h.entries('credit_sale.reinstated')).toHaveLength(1);
      expect(h.balance('130505')).toBe(119000);
    });
  });

  it('reactivar una venta que no se había reversado no crea nada', async () => {
    const h = build();
    await h.sale();
    expect(await h.reactivate()).toBeNull();
    expect(h.entries('credit_sale.reinstated')).toHaveLength(0);
  });
});

describe('Intereses de una venta a crédito (QUI-1398)', () => {
  /** Venta de 119.000 con 11.900 de intereses: el cliente debe 130.900. */
  const build_with_interest = async () => {
    const h = build();
    const order = { id: ORDER, state: 'processing', order_number: 'CR-70', store_id: STORE, stores: { organization_id: ORG } };
    h.t.orders.push(order);
    await h.sale();
    await h.service.onCreditSaleInterest({ ...h.order, interest_amount: 11900 });
    const cancel = () => {
      order.state = 'cancelled';
      return h.cancel();
    };
    const reactivate = () => {
      order.state = 'processing';
      return h.reactivate();
    };
    const income = () => 0 - h.balance('421005');
    return { ...h, cancel, reactivate, income, adjustments: () => h.entries('credit_sale.interest_adjusted') };
  };

  it('pagada completa: el cliente queda en cero y el ingreso por intereses, aparte de la venta', async () => {
    const h = await build_with_interest();
    expect(h.balance('130505')).toBe(130900);
    await h.abono(1, 50000);
    expect(h.balance('130505')).toBe(80900);
    await h.abono(2, 80900);
    expect(h.balance('130505')).toBe(0);
    expect(h.income()).toBe(11900);
    expect(h.balance(...INCOME)).toBe(-100000);
    expect(h.balance('240802')).toBe(-19000);
  });

  it('sin intereses no crea asiento, ni al vender ni al cancelar', async () => {
    const h = build();
    h.t.orders.push({ id: ORDER, state: 'cancelled', stores: { organization_id: ORG } });
    await h.sale();
    expect(await h.service.onCreditSaleInterest({ ...h.order, interest_amount: 0 })).toBeNull();
    await h.cancel();
    expect(h.t.accounting_entries.map((entry) => entry.source_type)).toEqual(['credit_sale.created', 'credit_sale.voided']);
  });

  it('cancelar los saca una vez, reactivar los devuelve y cancelar otra vez los vuelve a sacar', async () => {
    const h = await build_with_interest();
    await h.cancel();
    await h.cancel();
    expect(h.adjustments()).toHaveLength(1);
    expect(h.adjustments()[0]).toMatchObject({ source_document: { type: 'order', id: ORDER }, accounting_entity_id: 5 });
    h.expectNoSale();
    expect(h.income()).toBe(0);
    await h.reactivate();
    expect(h.balance('130505')).toBe(130900);
    expect(h.income()).toBe(11900);
    await h.cancel();
    h.expectNoSale();
    expect(h.income()).toBe(0);
  });

  it('cancelar con un abono devuelto deja todo en cero', async () => {
    const h = await build_with_interest();
    await h.abono(1, 40000);
    h.refundRow(80, 40000, 6386.55);
    await h.bookRefund(80);
    await h.cancel();
    h.expectNoSale();
    expect(h.income()).toBe(0);
  });

  it('cancelar un producto conserva los intereses; cancelar el último los saca', async () => {
    const h = await build_with_interest();
    await h.reduce(500, 35700, 5700);
    expect(h.balance('130505')).toBe(95200);
    expect(h.income()).toBe(11900);
    await h.close(501, 83300, 13300);
    await h.service.onCreditSaleReduced(h.order);
    h.expectNoSale();
    expect(h.income()).toBe(0);
    expect(h.adjustments()).toHaveLength(1);
  });

  it('una nota crédito por toda la venta y luego cancelar: salen también los intereses', async () => {
    const h = await build_with_interest();
    await h.note(20, 100000, 19000);
    await h.cancel();
    h.expectNoSale();
    expect(h.income()).toBe(0);
  });

  it('lo castigado en cartera, con sus intereses, no se reversa otra vez al cancelar', async () => {
    const h = await build_with_interest();
    h.t.accounts_receivable.push({ id: 90, source_id: ORDER, source_type: 'credit_sale' });
    await h.service.onArWrittenOff({ ar_id: 90, organization_id: ORG, store_id: STORE, amount: 130900 } as any);
    await h.cancel();
    expect(h.balance('130505')).toBe(0);
    expect(h.adjustments()).toHaveLength(0);
  });

  it('cancelar devolviendo también los intereses pagados: salen del ingreso y no quedan como devolución', async () => {
    const h = await build_with_interest();
    await h.abono(1, 130900);
    // Los productos se devolvieron antes; al cancelar sale el resto del dinero.
    h.refundRow(80, 100000, 15966.39);
    await h.bookRefund(80);
    expect(h.income()).toBe(11900);
    h.refundRow(81, 30900, 3033.61);
    await h.bookRefund(81);
    await h.cancel();
    await h.cancel();
    h.expectNoSale();
    expect(h.income()).toBe(0);
    expect(h.adjustments()).toHaveLength(1);
    // Reactivar no trae de vuelta el dinero que ya se le entregó.
    await h.reactivate();
    expect(h.balance('130505')).toBe(0);
    expect(h.income()).toBe(0);
  });

  it('si ese reembolso falla después, los intereses salen de lo que debía el cliente', async () => {
    const h = await build_with_interest();
    await h.abono(1, 130900);
    h.refundRow(80, 130900, 19000, { state: 'processing' });
    await h.cancel();
    expect(h.balance('417505')).toBe(-11900);
    h.t.refunds[0].state = 'failed';
    await h.cancel();
    expect(h.income()).toBe(0);
    expect(h.balance(...INCOME)).toBe(0);
    // Queda a favor del cliente todo lo que pagó.
    expect(h.balance('130505')).toBe(-130900);
  });

  it('una parte devuelta y otra castigada: solo lo castigado sigue como ingreso', async () => {
    const h = await build_with_interest();
    await h.abono(1, 125000);
    h.t.accounts_receivable.push({ id: 90, source_id: ORDER, source_type: 'credit_sale' });
    await h.service.onArWrittenOff({ ar_id: 90, organization_id: ORG, store_id: STORE, amount: 5900 } as any);
    h.refundRow(80, 125000, 19000);
    await h.bookRefund(80);
    await h.cancel();
    h.expectNoSale();
    expect(h.income()).toBe(5900);
    expect(h.balance('519910')).toBe(5900);
  });

  // Pendiente de decisión: hoy Cartera y los libros conservan los intereses.
  it.each([
    ['sin pagarlos, se siguen debiendo', 119000, 11900],
    ['ya pagados, no se devuelven', 130900, 0],
  ])('devolver toda la venta entregada conserva los intereses, igual que Cartera: %s', async (_case, paid, owed) => {
    const h = await build_with_interest();
    await h.abono(1, paid);
    h.refundRow(80, 119000, 19000);
    await h.bookRefund(80);
    h.t.orders[0].state = 'refunded';
    await h.service.voidRetriedCreditSale({ order_id: ORDER, organization_id: ORG });
    expect(h.balance('130505')).toBe(owed);
    expect(h.balance('110505')).toBe(paid - 119000);
    expect(h.balance(...INCOME)).toBe(0);
    expect(h.balance('240802')).toBe(0);
    expect(h.income()).toBe(11900);
  });

  it('si la cancelación se procesó antes que los intereses, no quedan en la venta cancelada', async () => {
    const h = build();
    h.t.orders.push({ id: ORDER, state: 'cancelled', stores: { organization_id: ORG } });
    await h.sale();
    await h.cancel();
    await h.service.onCreditSaleInterest({ ...h.order, interest_amount: 11900 });
    h.expectNoSale();
    expect(h.balance('421005')).toBe(0);
  });

  it('si la reversa de la venta falla, la de los intereses entra igual', async () => {
    const h = await build_with_interest();
    const post = h.create.getMockImplementation()!;
    h.create.mockImplementation(async (event: any) => {
      if (event.source_type === 'credit_sale.voided') throw new Error('FISCAL_PERIOD_CLOSED');
      return post(event);
    });
    await expect(h.cancel()).rejects.toThrow('FISCAL_PERIOD_CLOSED');
    expect(h.income()).toBe(0);
  });

  it('un ajuste que espera en la bandeja se retira si la venta vuelve', async () => {
    const h = await build_with_interest();
    const post = h.create.getMockImplementation()!;
    h.create.mockImplementation(async (event: any) => {
      if (event.source_type !== 'credit_sale.interest_adjusted') return post(event);
      h.t.accounting_entry_failures.push({
        organization_id: ORG, source_type: event.source_type, source_id: event.source_id, resolved_at: null,
        error_message: 'FISCAL_PERIOD_CLOSED', event_payload: event,
      });
      throw new Error('FISCAL_PERIOD_CLOSED');
    });
    await expect(h.cancel()).rejects.toThrow('FISCAL_PERIOD_CLOSED');
    h.create.mockImplementation(post);
    await h.reactivate();
    expect(h.t.accounting_entry_failures[0].resolved_at).not.toBeNull();
    expect(h.balance('130505')).toBe(130900);
    expect(h.income()).toBe(11900);
  });

  it('el aviso de la venta registra los intereses solo si los trae, aunque la venta falle', async () => {
    const auto = { onCreditSaleCreated: jest.fn(), onCreditSaleInterest: jest.fn() };
    const instance = Object.create(AccountingEventsListener.prototype) as AccountingEventsListener;
    Object.assign(instance, {
      auto_entry_service: auto, logger: { log: jest.fn(), error: jest.fn() }, isFlowEnabled: jest.fn(async () => true),
    });
    const event = { order_id: ORDER, organization_id: ORG, store_id: STORE, subtotal_amount: 100000, tax_amount: 19000, total_amount: 119000 };
    await instance.handleCreditSaleCreated(event);
    expect(auto.onCreditSaleInterest).not.toHaveBeenCalled();
    auto.onCreditSaleCreated.mockRejectedValue(new Error('boom'));
    await instance.handleCreditSaleCreated({ ...event, interest_amount: 11900 });
    expect(auto.onCreditSaleInterest).toHaveBeenCalledWith(expect.objectContaining({ order_id: ORDER, interest_amount: 11900 }));
  });
});

describe('AccountingEventsListener — venta a crédito cancelada (QUI-1361)', () => {
  const event = { order_id: ORDER, organization_id: ORG, store_id: STORE };
  const listener = (enabled: boolean) => {
    const auto = {
      onCreditSaleVoided: jest.fn(), onCreditSaleReactivated: jest.fn(), recordCreditSaleLifecycleFailure: jest.fn(),
    };
    const instance = Object.create(AccountingEventsListener.prototype) as AccountingEventsListener;
    Object.assign(instance, {
      auto_entry_service: auto, logger: { log: jest.fn(), error: jest.fn() }, isFlowEnabled: jest.fn(async () => enabled),
    });
    return { auto, instance };
  };

  it('solo contabiliza con el flujo de ventas a crédito activo', async () => {
    const off = listener(false);
    await off.instance.handleCreditSaleVoided(event);
    expect(off.auto.onCreditSaleVoided).not.toHaveBeenCalled();
    const on = listener(true);
    await on.instance.handleCreditSaleVoided(event);
    await on.instance.handleCreditSaleReactivated(event);
    expect(on.auto.onCreditSaleVoided).toHaveBeenCalledWith(event);
    expect(on.auto.onCreditSaleReactivated).toHaveBeenCalledWith(event);
  });

  it('un error contable no llega a quien canceló la venta', async () => {
    const { auto, instance } = listener(true);
    auto.onCreditSaleVoided.mockRejectedValue(new Error('boom'));
    await expect(instance.handleCreditSaleVoided(event)).resolves.toBeUndefined();
  });
});
