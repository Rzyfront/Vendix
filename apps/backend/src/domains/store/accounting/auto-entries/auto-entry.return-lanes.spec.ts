import { AutoEntryService } from './auto-entry.service';

/**
 * Devoluciones de una venta facturada, de punta a punta sobre un libro en
 * memoria: cada evento pasa por el servicio real y sus asientos quedan
 * guardados para el siguiente.
 *
 * Como contador de una tienda que factura electrónicamente, quiero que el
 * reembolso y la nota crédito de una misma devolución resten la venta una sola
 * vez, para que ingresos, IVA y autorretención coincidan con lo que declaro.
 */

type Row = Record<string, any>;

/** Subset of the Prisma `where` grammar the service uses. */
const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'AND') return [cond].flat().every((c: any) => matches(row, c));
    if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
    const value = row?.[key] ?? null;
    if (cond === null || typeof cond !== 'object') return value === cond;
    if (cond instanceof Date) return value?.getTime() === cond.getTime();
    const ops: Record<string, (c: any) => boolean> = {
      in: (c) => c.includes(value),
      notIn: (c) => !c.includes(value),
      not: (c) =>
        c !== null && typeof c === 'object' ? !matches({ v: value }, { v: c }) : value !== c,
      gt: (c) => Number(value) > c,
      gte: (c) => value !== null && value >= c,
      lt: (c) => value !== null && value < c,
      contains: (c) => String(value ?? '').includes(c),
      startsWith: (c) => String(value ?? '').startsWith(c),
    };
    const keys = Object.keys(cond);
    if (keys.length && keys.every((k) => k in ops)) {
      return keys.every((k) => ops[k](cond[k]));
    }
    return value !== null && matches(value, cond);
  });

const CODES: Record<string, string> = {
  'invoice.validated.accounts_receivable': '130505',
  'invoice.validated.iva_payable': '240802',
  'payment.received.revenue': '413505',
  'payment.received.tip_payable': '238005',
  'credit_note.accepted.sales_returns': '417505',
  'credit_note.accepted.iva_payable': '240802',
  'credit_note.accepted.accounts_receivable': '130505',
  'credit_note.accepted.customer_refund_payable': '280505',
  'refund.completed.revenue': '417505',
  'refund.completed.iva_payable': '240802',
  'refund.completed.vat_payable': '240802',
  'refund.completed.shipping_income_reversal': '414505',
  'refund.completed.cash': '110505',
  'refund.completed.bank_transfer': '111005',
  'refund.completed.store_credit': '280505',
  'withholding.self.retefuente_payable': '236570',
  'withholding.self.retefuente_advance': '135510',
  'withholding.suffered.retefuente_receivable': '135515',
};

const ORG = 1;
const STORE = 2;
const ORDER = 70;
const A = 501; // product A
const B = 502; // product B

const build = () => {
  const t: Record<string, Row[]> = {
    invoices: [],
    refunds: [],
    return_orders: [],
    payments: [],
    invoice_data_requests: [],
    accounting_entries: [],
    accounting_entry_failures: [],
    invoice_items: [],
    withholding_concepts: [],
    fiscal_transmissions: [],
  };
  const table = (name: string) => ({
    findMany: jest.fn(async ({ where }: any = {}) => t[name].filter((r) => matches(r, where))),
    findFirst: jest.fn(
      async ({ where }: any = {}) => t[name].find((r) => matches(r, where)) ?? null,
    ),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const rows = t[name].filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    }),
  });
  const db: any = Object.fromEntries(Object.keys(t).map((name) => [name, table(name)]));
  db.accounting_entry_lines = {
    findMany: jest.fn(async ({ where }: any) =>
      t.accounting_entries
        .flatMap((entry) => entry.accounting_entry_lines.map((l: any) => ({ ...l, entry })))
        .filter((l) => matches(l, where)),
    ),
  };
  db.chart_of_accounts = { findFirst: jest.fn(async () => ({ id: 1 })) };

  const recordSkip = jest.fn().mockResolvedValue(undefined);
  const service = new AutoEntryService(
    { ...db, withoutScope: () => db } as any,
    {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], source: 'default', origin: 'system' } : null,
      ),
      resolve: jest.fn(async ({ mapping_key }: any) =>
        CODES[mapping_key] ? { account_code: CODES[mapping_key] } : null,
      ),
    } as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    { isAreaEnabled: jest.fn(async () => true), isSubflowEnabled: jest.fn(async () => true) } as any,
    { recordFailure: jest.fn(), recordSkip } as any,
  );

  const post = (event: any) => {
    const lines = (event.lines as any[]).filter(Boolean);
    const cents = (side: string) =>
      lines.reduce((acc, l) => acc + Math.round(Number(l[side]) * 100), 0);
    if (cents('debit_amount') !== cents('credit_amount')) {
      throw new Error(`descuadrado: ${JSON.stringify(lines)}`);
    }
    const found = t.accounting_entries.find(
      (e) => e.source_type === event.source_type && e.source_id === event.source_id,
    );
    if (found) return found;
    const entry = {
      id: t.accounting_entries.length + 1,
      organization_id: event.organization_id,
      store_id: event.store_id,
      status: 'posted',
      source_type: event.source_type,
      source_id: event.source_id,
      description: event.description,
      total_credit: cents('credit_amount') / 100,
      accounting_entry_lines: lines.map((l) => ({
        description: l.description,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        account: { code: l.account_code, accepts_entries: true },
      })),
    };
    t.accounting_entries.push(entry);
    if (['invoice.validated', 'credit_note.accepted'].includes(event.source_type)) {
      const invoice = t.invoices.find((i) => i.id === event.source_id);
      if (invoice) invoice.accounting_status = 'posted';
    }
    return entry;
  };
  /** source_types whose posting fails (and stay in the tray, as in real life). */
  const failing = new Set<string>();
  jest.spyOn(service, 'createAutoEntry').mockImplementation(async (event: any, tx?: any) => {
    if (failing.has(event.source_type)) {
      if (!tx) {
        t.accounting_entry_failures.push({
          id: t.accounting_entry_failures.length + 1,
          organization_id: event.organization_id,
          source_type: event.source_type,
          source_id: event.source_id,
          event_payload: event,
          error_message: 'boom',
          resolved_at: null,
        });
      }
      throw new Error('boom');
    }
    return post(event) as any;
  });
  jest
    .spyOn(service as any, 'resolveInvoiceRevenueLines')
    .mockImplementation(async (p: any) => [
      { account_code: '413505', description: 'Revenue', debit_amount: 0, credit_amount: p.revenue_total },
    ]);

  /** The retry worker: posts the stored lines again. */
  const retryTray = () => {
    failing.clear();
    for (const row of t.accounting_entry_failures) {
      if (row.resolved_at) continue;
      post(row.event_payload);
      row.resolved_at = new Date();
    }
  };

  let clock = 0;
  const tick = () => new Date(2026, 0, 1, 0, ++clock);
  const money = (n: number) => Math.round(n * 100) / 100;
  const items = (parts: Record<number, number>) =>
    Object.entries(parts).map(([product, gross]) => ({
      product_id: Number(product),
      product_variant_id: null,
      total_amount: gross,
    }));

  const self_line = (amount: number) => ({
    withholding_type: 'retefuente',
    concept_code: 'AUTO',
    rate: 0.025,
    base: 1000,
    amount,
    role: 'self',
    account_role: 'withholding.self.retefuente_payable',
    account_code: null,
  });

  const invoice = async (id: number, opts: { base?: number; self?: number; status?: string } = {}) => {
    const base = opts.base ?? 1000;
    const total = money(base * 1.19);
    t.invoices.push({
      id,
      organization_id: ORG,
      order_id: ORDER,
      invoice_type: 'sales_invoice',
      status: 'accepted',
      accounting_status: opts.status ?? 'blocked',
      total_amount: total,
      created_at: tick(),
      invoice_items: items({ [A]: total / 2, [B]: total / 2 }),
    });
    return service.onInvoiceValidated({
      invoice_id: id,
      organization_id: ORG,
      store_id: STORE,
      subtotal: base,
      tax_amount: money(base * 0.19),
      tax_breakdown: [{ tax_type: 'iva', tax_amount: money(base * 0.19) }],
      total,
      withholding_breakdown: opts.self ? [self_line(opts.self) as any] : [],
    });
  };
  /** «Recaudo factura»: the sale of an invoice that booked its own revenue. */
  const collect = (amount: number, net = amount) =>
    post({
      source_type: 'payment.received',
      source_id: 900,
      organization_id: ORG,
      store_id: STORE,
      description: 'Recaudo factura - Pago #900',
      lines: [
        { account_code: '110505', debit_amount: net, credit_amount: 0 },
        ...(amount > net
          ? [{ account_code: '135515', debit_amount: money(amount - net), credit_amount: 0 }]
          : []),
        { account_code: '130505', debit_amount: 0, credit_amount: amount },
      ],
    });
  /** POS sale: the collection recognised revenue and taxes. */
  const posSale = (base = 1000) => {
    t.payments.push({ id: 900, order_id: ORDER });
    post({
      source_type: 'payment.received',
      source_id: 900,
      organization_id: ORG,
      store_id: STORE,
      description: 'Venta POS #900',
      lines: [
        { account_code: '110505', debit_amount: money(base * 1.19), credit_amount: 0 },
        { account_code: '413505', debit_amount: 0, credit_amount: base },
        { account_code: '240802', debit_amount: 0, credit_amount: money(base * 0.19) },
      ],
    });
  };

  const note = async (
    id: number,
    base: number,
    opts: { of?: number; refund_id?: number; product?: number; parts?: Record<number, number> } = {},
  ) => {
    const total = money(base * 1.19);
    const related = t.invoices.find((i) => i.id === (opts.of ?? 10))!;
    if (!t.invoices.some((i) => i.id === id)) {
      t.invoices.push({
        id,
        organization_id: ORG,
        order_id: ORDER,
        invoice_type: 'credit_note',
        status: 'accepted',
        accounting_status: 'blocked',
        total_amount: total,
        refund_id: opts.refund_id ?? null,
        related_invoice_id: related.id,
        related_invoice: related,
        created_at: tick(),
        invoice_items: items(opts.parts ?? { [opts.product ?? A]: total }),
      });
    }
    return service.onCreditNoteAccepted({
      invoice_id: id,
      organization_id: ORG,
      store_id: STORE,
      subtotal: base,
      tax_amount: money(base * 0.19),
      tax_breakdown: [{ tax_type: 'iva', tax_amount: money(base * 0.19) }],
      total,
    }) as any;
  };

  const refund = async (
    id: number,
    base: number,
    opts: {
      product?: number;
      no_items?: boolean;
      channel?: string;
      withholding?: number;
      tip?: number;
      tx?: any;
      return_order?: boolean;
    } = {},
  ) => {
    const tax = money(base * 0.19);
    const total = money(base + tax);
    const tip = opts.tip ?? 0;
    if (opts.return_order) {
      t.return_orders.push({ id, organization_id: ORG, related_order_id: ORDER });
    } else if (!t.refunds.some((r) => r.id === id)) {
      t.refunds.push({
        id,
        order_id: ORDER,
        state: 'completed',
        amount: money(total + tip),
        subtotal_refund: base,
        tax_refund: tax,
        shipping_refund: 0,
        refund_method: 'cash',
        created_at: tick(),
        refund_items: opts.no_items
          ? []
          : [
              {
                refund_amount: total,
                order_items: {
                  product_id: opts.product ?? A,
                  product_variant_id: null,
                },
              },
            ],
      });
    }
    return service.onRefundCompleted(
      {
        refund_id: id,
        order_id: ORDER,
        organization_id: ORG,
        store_id: STORE,
        amount: money(total + tip - (opts.withholding ?? 0)),
        tax_amount: tax,
        tax_breakdown: [{ tax_type: 'iva', tax_amount: tax }],
        effective_channel: opts.channel ?? 'cash',
        ...(opts.return_order ? { source: 'return_order' as const } : {}),
        ...(tip ? { tip_amount: tip } : {}),
        ...(opts.withholding
          ? {
              withholding_reversal: [
                {
                  withholding_type: 'retefuente',
                  concept_code: 'RTE',
                  rate: 0,
                  base: 0,
                  amount: opts.withholding,
                  role: 'suffered',
                  account_role: 'withholding.suffered.retefuente_receivable',
                  account_code: null,
                } as any,
              ],
            }
          : {}),
      },
      opts.tx,
    ) as any;
  };

  /** Ledger balance of an account: debits − credits. */
  const balance = (code: string) =>
    t.accounting_entries
      .flatMap((e) => e.accounting_entry_lines)
      .filter((l: any) => l.account.code === code)
      .reduce(
        (acc: number, l: any) =>
          acc + Math.round(l.debit_amount * 100) - Math.round(l.credit_amount * 100),
        0,
      ) / 100;

  return { service, t, db, recordSkip, failing, retryTray, invoice, collect, posSale, note, refund, balance };
};

type Ctx = ReturnType<typeof build>;

describe('Devoluciones de una factura que contabilizó su propio ingreso (QUI-1231)', () => {
  const sold = async () => {
    const ctx = build();
    await ctx.invoice(10);
    ctx.collect(1190);
    return ctx;
  };
  /** Return of `base` (+19 %): the sale went back once and the cash went out. */
  const expectReturned = (ctx: Ctx, base: number, paid_base = base) => {
    const round = (n: number) => Math.round(n * 100) / 100;
    expect(ctx.balance('417505')).toBe(base);
    expect(ctx.balance('240802')).toBe(round(-190 + base * 0.19));
    expect(ctx.balance('110505')).toBe(round(1190 - paid_base * 1.19));
    expect(ctx.balance('130505')).toBe(round((paid_base - base) * 1.19) || 0);
  };

  for (const base of [1000, 400]) {
    const kind = base === 1000 ? 'total' : 'parcial';
    for (const link of ['ligada al reembolso', 'sin ligar']) {
      const refund_id = link === 'sin ligar' ? undefined : 31;

      it(`devolución ${kind}, nota ${link}: primero la nota y luego el reembolso`, async () => {
        const ctx = await sold();
        await ctx.note(20, base, { refund_id });
        await ctx.refund(31, base);
        expectReturned(ctx, base);
      });

      it(`devolución ${kind}, nota ${link}: primero el reembolso y luego la nota`, async () => {
        const ctx = await sold();
        await ctx.refund(31, base);
        const result = await ctx.note(20, base, { refund_id });
        expect(result.reason).toBe('sale_reversal_already_posted_by_refund');
        expectReturned(ctx, base);
      });
    }
  }

  it('nota sin reembolso: reversa la venta contra la cartera, sin tocar la caja', async () => {
    const ctx = await sold();
    await ctx.note(20, 400);
    expectReturned(ctx, 400, 0);
  });

  it('reembolso sin nota: reversa la venta y saca el dinero', async () => {
    const ctx = await sold();
    await ctx.refund(31, 400);
    expectReturned(ctx, 400);
  });

  it('repetir cualquiera de los dos eventos no mueve el libro', async () => {
    for (const order of ['note', 'refund'] as const) {
      const ctx = await sold();
      const events = [
        () => ctx.note(20, 400, { refund_id: 31 }),
        () => ctx.refund(31, 400),
      ];
      if (order === 'refund') events.reverse();
      for (const run of [...events, ...events, ...events.reverse()]) await run();
      expectReturned(ctx, 400);
    }
  });

  it('el primero falla y se reintenta después de que llegó el otro: una sola reversa', async () => {
    const refund_failed = await sold();
    refund_failed.failing.add('refund.completed');
    await refund_failed.refund(31, 400).catch(() => undefined);
    await refund_failed.note(20, 400, { refund_id: 31 });
    refund_failed.retryTray();
    expectReturned(refund_failed, 400);

    const note_failed = await sold();
    note_failed.failing.add('credit_note.accepted');
    await note_failed.note(20, 400, { refund_id: 31 }).catch(() => undefined);
    await note_failed.refund(31, 400);
    note_failed.retryTray();
    expectReturned(note_failed, 400);
  });

  it('nota y reembolso de devoluciones distintas: cada uno reversa lo suyo', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.note(20, 400, { product: A }),
        () => ctx.refund(31, 300, { product: B }),
      ];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      expectReturned(ctx, 700, 300);
    }
  });

  it('varias devoluciones con los dos documentos, llegando intercaladas', async () => {
    const ctx = await sold();
    await ctx.refund(31, 400);
    await ctx.note(21, 300, { refund_id: 32, product: B });
    await ctx.note(20, 400, { refund_id: 31 });
    await ctx.refund(32, 300, { product: B });
    await ctx.refund(33, 300, { product: B });
    await ctx.note(22, 300, { refund_id: 33, product: B });
    expectReturned(ctx, 1000);
  });

  it('la nota cubre solo una parte del reembolso: el resto lo reversa el reembolso', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.note(20, 400, { refund_id: 31 }),
        () => ctx.refund(31, 500),
      ];
      if (!note_first) events.reverse();
      for (const run of [...events, ...events]) await run();
      expectReturned(ctx, 500);
    }
  });

  it('la nota supera al reembolso: la nota reversa solo lo que faltaba', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.note(20, 500, { refund_id: 31 }),
        () => ctx.refund(31, 400),
      ];
      if (!note_first) events.reverse();
      for (const run of [...events, ...events]) await run();
      expectReturned(ctx, 500, 400);
    }
  });

  it('orden anulada: nota total sin ligar y un reembolso sin líneas por cada pago', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const run_note = () => ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } });
      if (note_first) await run_note();
      await ctx.refund(31, 600, { no_items: true });
      await ctx.refund(32, 400, { no_items: true, channel: 'cash' });
      if (!note_first) await run_note();
      expectReturned(ctx, 1000);
    }
  });

  it('conserva lo propio del reembolso: canal real, propina y retención sufrida', async () => {
    const ctx = build();
    await ctx.invoice(10);
    ctx.collect(1190, 1165);
    await ctx.note(20, 1000, { refund_id: 31 });
    await ctx.refund(31, 1000, { channel: 'bank_transfer', withholding: 25, tip: 50 });
    expect(ctx.balance('417505')).toBe(1000);
    expect(ctx.balance('240802')).toBe(0);
    expect(ctx.balance('130505')).toBe(0);
    expect(ctx.balance('135515')).toBe(0);
    expect(ctx.balance('238005')).toBe(50);
    expect(ctx.balance('111005')).toBe(-1215);
  });

  it('reembolso a saldo a favor: el pasivo con el cliente queda una vez', async () => {
    const ctx = await sold();
    await ctx.note(20, 400, { refund_id: 31 });
    await ctx.refund(31, 400, { channel: 'store_credit' });
    expect(ctx.balance('417505')).toBe(400);
    expect(ctx.balance('280505')).toBe(-476);
    expect(ctx.balance('110505')).toBe(1190);
  });

  it('devolución (return_order) y nota de la misma venta: una sola reversa', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.note(20, 400),
        () => ctx.refund(31, 400, { return_order: true }),
      ];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      expectReturned(ctx, 400);
    }
  });

  it('un reembolso anterior a la factura no cuenta como devolución de ella', async () => {
    const ctx = build();
    await ctx.refund(30, 200);
    await ctx.invoice(10);
    ctx.collect(1190);
    await ctx.note(20, 400);
    expect(ctx.balance('417505')).toBe(600);
  });

  it('no mezcla documentos de otra organización ni de otra orden', async () => {
    const ctx = await sold();
    await ctx.note(20, 400);
    ctx.t.invoices.find((i) => i.id === 20)!.organization_id = 99;
    await ctx.refund(31, 400);
    expect(ctx.balance('417505')).toBe(800);

    const other = await sold();
    await other.note(20, 400);
    other.t.invoices
      .filter((i) => [10, 20].includes(i.id))
      .forEach((i) => (i.order_id = 71));
    await other.refund(31, 400);
    expect(other.balance('417505')).toBe(800);
  });
});

describe('Re-emisión nominativa de una factura autorretenedora (QUI-1230)', () => {
  const reissue = async (ctx: Ctx, new_id = 11) => {
    const request: Row = {
      order_id: ORDER,
      invoice_id: 10,
      status: 'processing',
      new_invoice_id: null,
    };
    ctx.t.invoice_data_requests.push(request);
    await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
    await ctx.invoice(new_id, { self: 25 });
    Object.assign(request, { status: 'completed', new_invoice_id: new_id });
  };

  it('venta POS: factura original + nota espejo + factura nueva dejan UNA autorretención', async () => {
    const ctx = build();
    ctx.posSale();
    await ctx.invoice(10, { self: 25 });
    expect(ctx.balance('236570')).toBe(-25);
    await reissue(ctx);
    expect(ctx.balance('236570')).toBe(-25);
    expect(ctx.balance('135510')).toBe(25);
    // The sale itself stays recognised once.
    expect(ctx.balance('413505')).toBe(-1000);
    expect(ctx.balance('417505')).toBe(0);
    expect(ctx.balance('110505')).toBe(1190);
  });

  it('la nota espejo reintentada no reversa otra vez', async () => {
    const ctx = build();
    ctx.posSale();
    await ctx.invoice(10, { self: 25 });
    await reissue(ctx);
    await ctx.note(20, 1000);
    expect(ctx.balance('236570')).toBe(-25);
  });

  it('venta a crédito: el mismo neto', async () => {
    const ctx = build();
    ctx.t.accounting_entries.push({
      id: 90,
      organization_id: ORG,
      status: 'posted',
      source_type: 'credit_sale.created',
      source_id: ORDER,
      total_credit: 1190,
      accounting_entry_lines: [],
    });
    await ctx.invoice(10, { self: 25 });
    await reissue(ctx);
    expect(ctx.balance('236570')).toBe(-25);
    expect(ctx.balance('135510')).toBe(25);
  });

  it('factura que contabilizó su ingreso: el mismo neto, y la venta queda una vez', async () => {
    const ctx = build();
    await ctx.invoice(10, { self: 25 });
    ctx.collect(1190);
    await reissue(ctx);
    expect(ctx.balance('236570')).toBe(-25);
    expect(ctx.balance('413505') + ctx.balance('417505')).toBe(-1000);
    expect(ctx.balance('240802')).toBe(-190);
  });

  it('devolución posterior: reversa la venta y la autorretención de la factura nueva', async () => {
    for (const pos of [true, false]) {
      const ctx = build();
      if (pos) ctx.posSale();
      await ctx.invoice(10, { self: 25 });
      if (!pos) ctx.collect(1190);
      await reissue(ctx);
      await ctx.refund(31, 1000, { no_items: true });
      await ctx.note(21, 1000, { of: 11, refund_id: 31 });
      expect(ctx.balance('236570')).toBe(0);
      expect(ctx.balance('135510')).toBe(0);
      expect(ctx.balance('413505') + ctx.balance('417505')).toBe(0);
      expect(ctx.balance('240802')).toBe(0);
      expect(ctx.balance('110505')).toBe(0);
    }
  });
});

describe('Autorretención: se reversa hasta lo devuelto acumulado (QUI-1244)', () => {
  const sold = async (self = 25, pos = false) => {
    const ctx = build();
    if (pos) ctx.posSale();
    await ctx.invoice(10, { self });
    if (!pos) ctx.collect(1190);
    return ctx;
  };

  for (const pos of [false, true]) {
    const lane = pos ? 'POS' : 'no POS';
    it(`${lane}: nota del 40 % y reembolso de otra devolución del 30 % reversan el 70 %`, async () => {
      for (const note_first of [true, false]) {
        const ctx = await sold(25, pos);
        const events = [
          () => ctx.note(20, 400, { product: A }),
          () => ctx.refund(31, 300, { product: B }),
        ];
        if (!note_first) events.reverse();
        for (const run of events) await run();
        expect(ctx.balance('236570')).toBe(-7.5);
        expect(ctx.balance('135510')).toBe(7.5);
      }
    });

    it(`${lane}: nota y reembolso de la misma devolución reversan una sola vez`, async () => {
      for (const note_first of [true, false]) {
        const ctx = await sold(25, pos);
        const events = [
          () => ctx.note(20, 400, { refund_id: 31 }),
          () => ctx.refund(31, 400),
        ];
        if (!note_first) events.reverse();
        for (const run of [...events, ...events]) await run();
        expect(ctx.balance('236570')).toBe(-15);
      }
    });
  }

  it('redondeo: tres devoluciones iguales cierran en cero exacto', async () => {
    const ctx = await sold(25.01);
    await ctx.refund(31, 333.33);
    await ctx.note(20, 333.33, { refund_id: 31 });
    await ctx.refund(32, 333.33);
    await ctx.refund(33, 333.34);
    expect(ctx.balance('236570')).toBe(0);
    expect(ctx.balance('135510')).toBe(0);
  });

  it('nunca reversa más que lo contabilizado en la factura', async () => {
    const ctx = await sold();
    await ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } });
    await ctx.refund(31, 800, { product: A });
    await ctx.refund(32, 700, { product: B });
    expect(ctx.balance('236570')).toBe(0);
    expect(ctx.balance('135510')).toBe(0);
  });

  it('factura sin orden: dos notas parciales reversan cada una lo suyo', async () => {
    const ctx = await sold();
    ctx.t.invoices[0].order_id = null;
    await ctx.note(20, 400);
    await ctx.note(21, 600);
    expect(ctx.balance('236570')).toBe(0);
  });

  it('dos devoluciones (return_order) reversan cada una lo suyo', async () => {
    const ctx = await sold();
    await ctx.refund(31, 400, { return_order: true });
    await ctx.refund(32, 300, { return_order: true });
    expect(ctx.balance('236570')).toBe(-7.5);
  });

  it('un reverso pendiente en la bandeja cuenta: al reintentarlo no se pasa', async () => {
    const ctx = await sold();
    ctx.failing.add('refund.self_withholding_reversal');
    await ctx.refund(31, 400);
    await ctx.note(20, 400, { refund_id: 31 });
    ctx.retryTray();
    expect(ctx.balance('236570')).toBe(-15);
  });
});

describe('Reverso de autorretención que falla dentro de la transacción del reembolso (QUI-1243)', () => {
  const prepare = async () => {
    const ctx = build();
    await ctx.invoice(10, { self: 25 });
    ctx.collect(1190);
    ctx.failing.add('refund.self_withholding_reversal');
    return ctx;
  };

  it('fallo de base de datos: se relanza y la bandeja queda sin fila', async () => {
    const ctx = await prepare();
    const tx = { ...ctx.db };
    // Postgres rejects every statement once the transaction is aborted.
    ctx.recordSkip.mockImplementation(async (_row: any, client: any) => {
      if (client) throw new Error('current transaction is aborted');
    });
    await expect(ctx.refund(31, 400, { tx })).rejects.toThrow('boom');
    for (const call of ctx.recordSkip.mock.calls) expect(call[1]).toBe(tx);
    expect(ctx.t.accounting_entries.some((e) => e.source_type === 'refund.completed')).toBe(false);
  });

  it('fallo de configuración: el reembolso sigue y el aviso viaja en su transacción', async () => {
    const ctx = await prepare();
    const tx = { ...ctx.db };
    await ctx.refund(31, 400, { tx });
    expect(ctx.recordSkip).toHaveBeenCalledTimes(1);
    expect(ctx.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'refund.self_withholding_reversal',
        source_id: 31,
        cause: 'SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED',
      }),
      tx,
    );
    expect(ctx.balance('417505')).toBe(400);
  });
});
