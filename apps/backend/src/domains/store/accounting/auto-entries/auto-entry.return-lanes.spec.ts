import { AutoEntryService } from './auto-entry.service';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  ManualRefundDeliveryService,
} from './manual-refund-delivery.service';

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
  'invoice.validated.inc_payable': '243605',
  'invoice.validated.shipping_income': '414505',
  'payment.received.cash': '110505',
  'payment.received.accounts_receivable': '130505',
  'payment.received.iva_payable': '240802',
  'payment.received.shipping_income': '414505',
  'payment.received.revenue': '413505',
  'payment.received.tip_payable': '238005',
  'credit_note.accepted.sales_returns': '417505',
  'credit_note.accepted.iva_payable': '240802',
  'credit_note.accepted.inc_payable': '243605',
  'credit_note.accepted.accounts_receivable': '130505',
  'credit_note.accepted.customer_refund_payable': '280505',
  'refund.completed.revenue': '417505',
  'refund.completed.iva_payable': '240802',
  'refund.completed.inc_payable': '243605',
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

/**
 * A sold line with its own tax. `product: null` = shipping, or a POS custom
 * item when it has a `name` (the order keeps it without product).
 */
interface Part {
  product: number | null;
  base: number;
  tax: number;
  type: 'iva' | 'inc';
  /** `order_items.id` */
  item?: number;
  name?: string;
  /** Text of the invoice line, when it was edited before issuing. */
  billed_as?: string;
}
const isShipping = (part: Part) => part.product == null && part.name === undefined;
const sumOf = (parts: Part[], pick: (part: Part) => number) =>
  Math.round(parts.reduce((acc, part) => acc + pick(part), 0) * 100) / 100;
const grossOf = (parts: Part[]) => sumOf(parts, (part) => part.base + part.tax);
const taxOf = (parts: Part[], type?: Part['type']) =>
  sumOf(parts, (part) => (!type || part.type === type ? part.tax : 0));
const breakdownOf = (parts: Part[]) =>
  (['iva', 'inc'] as const)
    .map((tax_type) => ({ tax_type, tax_amount: taxOf(parts, tax_type) }))
    .filter((row) => row.tax_amount > 0);

const build = () => {
  const t: Record<string, Row[]> = {
    invoices: [],
    refunds: [],
    return_orders: [],
    payments: [],
    order_items: [],
    invoice_data_requests: [],
    accounting_entries: [],
    accounting_entry_failures: [],
    invoice_items: [],
    withholding_concepts: [],
    fiscal_transmissions: [],
    order_events: [],
    lodging_folios: [],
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

  /** `pg_advisory_xact_lock`: held until the transaction that took it ends. */
  const locks = new Map<string, Promise<void>>();
  const $transaction = jest.fn(async (run: (tx: any) => Promise<unknown>) => {
    const releases: (() => void)[] = [];
    const $executeRaw = async (_sql: TemplateStringsArray, ...key: number[]) => {
      const name = key.join(':');
      const previous = locks.get(name);
      locks.set(name, new Promise<void>((resolve) => releases.push(resolve)));
      await previous;
    };
    try {
      return await run({ ...db, $executeRaw });
    } finally {
      releases.forEach((release) => release());
    }
  });

  const recordSkip = jest.fn().mockResolvedValue(undefined);
  const service = new AutoEntryService(
    { ...db, $transaction, withoutScope: () => db } as any,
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
  const items = (parts: Record<number, number>, units?: number) =>
    Object.entries(parts).map(([product, gross]) => ({
      ...(units ? { quantity: units } : {}),
      product_id: Number(product),
      product_variant_id: null,
      source_invoice_item_id: Number(product),
      total_amount: gross,
      tax_amount: money(gross - gross / 1.19),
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

  const invoice = async (id: number, opts: { base?: number; self?: number; status?: string; units?: number; parts?: Record<number, number> } = {}) => {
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
      tax_amount: money(base * 0.19),
      invoice_taxes: [{ tax_type: 'iva', tax_amount: money(base * 0.19), tax_rate: 19 }],
      created_at: tick(),
      invoice_items: items(opts.parts ?? { [A]: total / 2, [B]: total / 2 }, opts.units),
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
  const tipCollected = (tip: number) =>
    post({
      source_type: 'payment.received',
      source_id: 901,
      organization_id: ORG,
      store_id: STORE,
      description: 'Recaudo factura - Pago #901',
      lines: [
        { account_code: '110505', debit_amount: tip, credit_amount: 0 },
        { account_code: '238005', debit_amount: 0, credit_amount: tip },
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

  /** Credit sale: `credit_sale.created` recognised the sale against 1305. */
  const creditSale = (base = 1000) =>
    post({
      source_type: 'credit_sale.created',
      source_id: ORDER,
      organization_id: ORG,
      store_id: STORE,
      description: `Venta a crédito #${ORDER}`,
      lines: [
        { account_code: '130505', debit_amount: money(base * 1.19), credit_amount: 0 },
        { account_code: '413505', debit_amount: 0, credit_amount: base },
        { account_code: '240802', debit_amount: 0, credit_amount: money(base * 0.19) },
      ],
    });

  const note = async (
    id: number,
    base: number,
    opts: {
      of?: number;
      refund_id?: number;
      product?: number;
      units?: number;
      parts?: Record<number, number>;
      /** What the person said about each refund (QUI-1370). */
      answers?: Record<number, boolean>;
      /** It documents what came back with a delivery route (QUI-1383). */
      by_route?: boolean;
      /** Hand-made: of `units`, how many it carries of a route return (QUI-1383). */
      route_units?: number;
    } = {},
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
        tax_amount: money(base * 0.19),
        invoice_taxes: [{ tax_type: 'iva', tax_amount: money(base * 0.19), tax_rate: 19 }],
        refund_id: opts.refund_id ?? null,
        related_invoice_id: related.id,
        related_invoice: related,
        created_at: tick(),
        invoice_items: items(opts.parts ?? { [opts.product ?? A]: total }, opts.units),
        ...(opts.by_route ? { return_resolution: { id } } : {}),
        ...(opts.route_units
          ? {
              return_manual_notes: [
                {
                  items: [
                    {
                      order_item_id: null,
                      source_invoice_item_id: opts.product ?? A,
                      quantity: opts.route_units,
                    },
                  ],
                },
              ],
            }
          : {}),
        ...(opts.answers
          ? {
              refund_answers: Object.entries(opts.answers).map(([refund_id, is_included]) => ({
                id: id * 100 + Number(refund_id),
                refund_id: Number(refund_id),
                is_included,
              })),
            }
          : {}),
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
      units?: number;
      /** Of `units`, how many had come back with the route (QUI-1383). */
      route_units?: number;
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
                ...(opts.units ? { quantity: opts.units } : {}),
                route_returned_quantity: opts.route_units ?? null,
                refund_amount: total,
                tax_amount: tax,
                order_items: {
                  product_id: opts.product ?? A,
                  product_variant_id: null,
                  order_item_taxes: [{ tax_type: 'iva', tax_amount: tax }],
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

  /** Same three documents with explicit lines, each one with its own tax. */
  const documentRow = (id: number, parts: Part[], split = false) => ({
    id,
    organization_id: ORG,
    order_id: ORDER,
    status: 'accepted',
    accounting_status: 'blocked',
    total_amount: grossOf(parts),
    tax_amount: taxOf(parts),
    created_at: tick(),
    invoice_taxes: parts
      .filter((part) => part.tax > 0)
      .map((part) => ({
        tax_type: part.type,
        tax_amount: part.tax,
        tax_rate: money((part.tax / part.base) * 100),
      })),
    invoice_items: parts.map((part) => ({
      // A split account bills participations: no product, only their origin
      // (`projectFinancialAccountInvoice`). Its notes copy the same line.
      product_id: split ? null : part.product,
      product_variant_id: null,
      description: split
        ? `Participación Cuenta 1 · orden 70 · ${part.name ?? 'Producto'}`
        : part.billed_as ?? part.name ?? (part.product == null ? 'Envio' : 'Producto'),
      financial_source_line: split
        ? {
            kind: isShipping(part) ? 'shipping' : 'item',
            source_order_item_id: isShipping(part) ? null : itemId(part),
          }
        : null,
      total_amount: money(part.base + part.tax),
      tax_amount: part.tax,
      invoice_taxes: part.tax > 0 ? [{ tax_type: part.type, tax_amount: part.tax }] : [],
    })),
  });
  const itemId = (part: Part) => part.item ?? part.product;
  /** The whole order, when its documents only carry a part of it. */
  let order_parts: Part[] = [];
  const invoiceOf = async (id: number, parts: Part[], row: Row = {}, self = 0) => {
    order_parts = [...order_parts, ...parts];
    t.invoices.push({ ...documentRow(id, parts, row.financial_account_id != null), invoice_type: 'sales_invoice', ...row });
    if (row.accounting_status === 'not_applicable' || row.status === 'draft') return null;
    return service.onInvoiceValidated({
      invoice_id: id,
      organization_id: ORG,
      store_id: STORE,
      subtotal: sumOf(parts, (part) => part.base),
      shipping_amount: sumOf(parts, (part) => (isShipping(part) ? part.base : 0)),
      tax_amount: taxOf(parts),
      tax_breakdown: breakdownOf(parts),
      total: grossOf(parts),
      withholding_breakdown: self ? [self_line(self) as any] : [],
    });
  };
  const noteOf = async (
    id: number,
    parts: Part[],
    opts: { of?: number; refund_id?: number } = {},
  ) => {
    const related = t.invoices.find((i) => i.id === (opts.of ?? 10))!;
    if (!t.invoices.some((i) => i.id === id)) {
      t.invoices.push({
        ...documentRow(id, parts, related.financial_account_id != null),
        invoice_type: 'credit_note',
        refund_id: opts.refund_id ?? null,
        related_invoice_id: related.id,
        related_invoice: related,
      });
    }
    return service.onCreditNoteAccepted({
      invoice_id: id,
      organization_id: ORG,
      store_id: STORE,
      subtotal: sumOf(parts, (part) => part.base),
      tax_amount: taxOf(parts),
      tax_breakdown: breakdownOf(parts),
      total: grossOf(parts),
    }) as any;
  };
  const refundRow = (id: number, parts: Part[], no_items = false) => {
    if (t.refunds.some((r) => r.id === id)) return;
    const products = parts.filter((part) => !isShipping(part));
    const shipping = parts.filter(isShipping);
    const itemOf = (part: Part) => ({
      id: itemId(part),
      product_id: part.product,
      product_variant_id: null,
      product_name: part.name ?? 'Producto',
      order_item_taxes: part.tax > 0 ? [{ tax_type: part.type, tax_amount: part.tax }] : [],
    });
    t.refunds.push({
      id,
      order_id: ORDER,
      state: 'completed',
      amount: grossOf(parts),
      subtotal_refund: sumOf(products, (part) => part.base),
      tax_refund: taxOf(products),
      shipping_refund: grossOf(shipping),
      refund_method: 'cash',
      created_at: tick(),
      refund_items: no_items
        ? []
        : products.map((part) => ({
            refund_amount: money(part.base + part.tax),
            tax_amount: part.tax,
            order_items: itemOf(part),
          })),
      orders: {
        shipping_cost: grossOf(shipping),
        shipping_tax_amount: taxOf(shipping),
        shipping_tax_type: shipping[0]?.type ?? null,
        order_items: (order_parts.length ? order_parts : parts)
          .filter((part) => !isShipping(part))
          .map(itemOf),
      },
    });
  };
  const refundOf = async (id: number, parts: Part[], opts: { no_items?: boolean; tx?: any } = {}) => {
    refundRow(id, parts, opts.no_items);
    return service.onRefundCompleted(
      {
        refund_id: id,
        order_id: ORDER,
        organization_id: ORG,
        store_id: STORE,
        amount: grossOf(parts),
        subtotal: sumOf(parts, (part) => (isShipping(part) ? 0 : part.base)),
        shipping: sumOf(parts, (part) => (isShipping(part) ? part.base + part.tax : 0)),
        tax_amount: taxOf(parts),
        tax_breakdown: breakdownOf(parts),
        effective_channel: 'cash',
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

  return { service, t, db, $transaction, recordSkip, failing, retryTray, invoice, collect, tipCollected, posSale, creditSale, note, refund, balance, invoiceOf, noteOf, refundRow, refundOf };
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

/**
 * QUI-1280 — Como responsable de la contabilidad, quiero que una devolución de
 * una venta a crédito se descuente una sola vez, llegue primero el reembolso o
 * la nota crédito, para que los ingresos y el IVA queden correctos.
 */
describe('Devoluciones de una venta a crédito del POS facturada (QUI-1280)', () => {
  const round = (n: number) => Math.round(n * 100) / 100 || 0;
  const sold = async (paid = 0) => {
    const ctx = build();
    ctx.creditSale();
    await ctx.invoice(10);
    // The credit sale booked the revenue: the invoice posts nothing.
    expect(ctx.t.invoices[0].accounting_status).toBe('not_applicable');
    if (paid) ctx.collect(paid);
    return ctx;
  };
  /** `returned` and `refunded` are bases (without tax). */
  const expectBooks = (
    ctx: Ctx,
    p: { paid: number; returned: number; refunded: number },
  ) => {
    expect(round(ctx.balance('413505') + ctx.balance('417505'))).toBe(round(p.returned - 1000));
    expect(ctx.balance('240802')).toBe(round((p.returned - 1000) * 0.19));
    expect(ctx.balance('110505')).toBe(round(p.paid - p.refunded * 1.19));
    // Sale − collected − returned + money given back.
    expect(ctx.balance('130505')).toBe(
      round(1190 - p.paid - (p.returned - p.refunded) * 1.19),
    );
  };
  const inOrder = async (events: (() => Promise<unknown>)[], note_first: boolean) => {
    for (const run of note_first ? events : [...events].reverse()) await run();
  };

  for (const note_first of [true, false]) {
    const order = note_first ? 'nota y luego reembolso' : 'reembolso y luego nota';
    for (const paid of [0, 500, 1190]) {
      for (const base of [1000, 400]) {
        for (const refund_id of [31, undefined]) {
          const link = refund_id ? 'nota ligada' : 'nota sin ligar';
          it(`${order} · abonado ${paid} · devuelto ${base} · ${link}`, async () => {
            const ctx = await sold(paid);
            await inOrder(
              [() => ctx.note(20, base, { refund_id }), () => ctx.refund(31, base)],
              note_first,
            );
            expectBooks(ctx, { paid, returned: base, refunded: base });
          });
        }
      }
    }

    it(`${order}: devolución completa con abono parcial, solo se devuelve lo abonado`, async () => {
      const ctx = await sold(476);
      await inOrder(
        [() => ctx.note(20, 1000, { refund_id: 31 }), () => ctx.refund(31, 400)],
        note_first,
      );
      for (const code of ['240802', '110505', '130505']) expect(ctx.balance(code)).toBe(0);
      expect(round(ctx.balance('413505') + ctx.balance('417505'))).toBe(0);
    });

    it(`${order}: dos devoluciones distintas se restan por separado`, async () => {
      const ctx = await sold(1190);
      await inOrder(
        [
          () => ctx.note(20, 400, { product: A }),
          () => ctx.refund(31, 300, { product: B }),
        ],
        note_first,
      );
      expectBooks(ctx, { paid: 1190, returned: 700, refunded: 300 });
    });

    it(`${order}: repetir los eventos no cambia los asientos`, async () => {
      const ctx = await sold(500);
      const events = [
        () => ctx.note(20, 400, { refund_id: 31 }),
        () => ctx.refund(31, 400),
      ];
      await inOrder(events, note_first);
      const entries = JSON.stringify(ctx.t.accounting_entries);
      await inOrder(events, note_first);
      await inOrder(events, !note_first);
      expect(JSON.stringify(ctx.t.accounting_entries)).toBe(entries);
      expectBooks(ctx, { paid: 500, returned: 400, refunded: 400 });
    });

    it(`${order}: devolución (return_order)`, async () => {
      const ctx = await sold(1190);
      await inOrder(
        [() => ctx.note(20, 400), () => ctx.refund(31, 400, { return_order: true })],
        note_first,
      );
      expectBooks(ctx, { paid: 1190, returned: 400, refunded: 400 });
    });

    it(`${order}: factura refacturada a otro titular, se devuelve la nueva`, async () => {
      const ctx = await sold(1190);
      ctx.t.invoice_data_requests.push({
        order_id: ORDER, invoice_id: 10, status: 'completed', new_invoice_id: 11,
      });
      ctx.t.invoices.push({ ...ctx.t.invoices[0], id: 11, created_at: new Date(2026, 0, 1, 1) });
      await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
      expectBooks(ctx, { paid: 1190, returned: 0, refunded: 0 });
      await inOrder(
        [
          () => ctx.note(21, 1000, { of: 11, refund_id: 31 }),
          () => ctx.refund(31, 1000, { no_items: true }),
        ],
        note_first,
      );
      expectBooks(ctx, { paid: 1190, returned: 1000, refunded: 1000 });
    });
  }

  it('nota sin reembolso: baja lo que debe el cliente, sin tocar la caja', async () => {
    const ctx = await sold();
    await ctx.note(20, 1000);
    expectBooks(ctx, { paid: 0, returned: 1000, refunded: 0 });
    expect(ctx.balance('130505')).toBe(0);
  });

  // An unlinked note over a product already refunded cannot be told apart from
  // that refund (QUI-1231) until the refund's own linked note arrives.
  it('nota sin ligar de otras unidades del mismo producto: cierra bien al llegar la nota ligada', async () => {
    const ctx = await sold(1190);
    await ctx.refund(31, 200);
    await ctx.note(20, 300);
    expectBooks(ctx, { paid: 1190, returned: 300, refunded: 200 });
    await ctx.note(21, 200, { refund_id: 31 });
    expectBooks(ctx, { paid: 1190, returned: 500, refunded: 200 });
  });

  it('con la nota ligada ya contabilizada, la nota sin ligar resta completa', async () => {
    const ctx = await sold(1190);
    await ctx.refund(31, 200);
    await ctx.note(21, 200, { refund_id: 31 });
    await ctx.note(20, 300);
    expectBooks(ctx, { paid: 1190, returned: 500, refunded: 200 });
  });

  it('varias devoluciones con los dos documentos, llegando intercaladas', async () => {
    const ctx = await sold(1190);
    await ctx.refund(31, 400);
    await ctx.note(21, 300, { refund_id: 32, product: B });
    await ctx.note(20, 400, { refund_id: 31 });
    await ctx.refund(32, 300, { product: B });
    expectBooks(ctx, { paid: 1190, returned: 700, refunded: 700 });
  });
});

/**
 * QUI-1342 — Como responsable de la contabilidad, quiero que cada devolución de
 * una venta a crédito se descuente completa y una sola vez, y que volver a
 * facturar la venta vuelva a registrar su ingreso, para declarar lo correcto.
 */
describe('Venta a crédito: devoluciones distintas y volver a facturar (QUI-1342)', () => {
  const round = (n: number) => Math.round(n * 100) / 100 || 0;
  /** 1.000 de venta: 5 unidades de A y 5 de B, a 100 cada una. */
  const sold = async () => {
    const ctx = build();
    ctx.creditSale();
    await ctx.invoice(10, { units: 5 });
    return ctx;
  };
  /** Sale still in the books, without tax. */
  const income = (ctx: Ctx) => round(0 - ctx.balance('413505') - ctx.balance('417505'));
  const expectSale = (ctx: Ctx, base: number) => {
    expect(income(ctx)).toBe(base);
    expect(ctx.balance('240802')).toBe(round(-base * 0.19));
  };
  const both = [
    ['reembolso y luego nota', false],
    ['nota y luego reembolso', true],
  ] as const;
  const run = async (events: (() => Promise<unknown>)[], reverse: boolean) => {
    for (const event of reverse ? [...events].reverse() : events) await event();
  };

  it.each(both)('%s: nota sin ligar de otras unidades del mismo producto, se restan las dos', async (_name, note_first) => {
    const ctx = await sold();
    await run([
      () => ctx.refund(31, 200, { units: 2 }),
      () => ctx.note(20, 300, { units: 3 }),
    ], note_first);
    expectSale(ctx, 500);
  });

  it.each(both)('%s: al ligar después la nota del reembolso no se resta otra vez', async (_name, note_first) => {
    const ctx = await sold();
    await run([
      () => ctx.refund(31, 200, { units: 2 }),
      () => ctx.note(20, 300, { units: 3 }),
    ], note_first);
    await ctx.note(21, 200, { units: 2, refund_id: 31 });
    expectSale(ctx, 500);
  });

  it.each(both)('%s: mismas unidades es la misma devolución', async (_name, note_first) => {
    const ctx = await sold();
    await run([
      () => ctx.refund(31, 200, { units: 2 }),
      () => ctx.note(20, 200, { units: 2 }),
    ], note_first);
    expectSale(ctx, 800);
  });

  /**
   * QUI-1383 — 2 de las 5 unidades de A volvieron con la ruta y su nota bajó la
   * deuda; `money` = base que sale por lo que se reembolsa después.
   */
  it.each([
    ['2 de la ruta y 1 del cliente, con sobrante', 3, 2, 136.13, 700],
    ['2 de la ruta y 1 del cliente, sin sobrante', 3, 2, 100, 700],
    ['solo las 2 de la ruta', 2, 2, 36.13, 800],
    ['1 de las 2 de la ruta, con todo el sobrante', 1, 1, 36.13, 800],
    ['1 que tenía el cliente', 1, 0, 100, 700],
    ['2 que tenía el cliente', 2, 0, 200, 600],
  ] as const)('QUI-1383: nota de la ruta y luego reembolso de %s', async (_name, units, route_units, money, left) => {
    const ctx = await sold();
    await ctx.note(20, 200, { units: 2, by_route: true });
    await ctx.refund(31, money, { units, route_units });
    expectSale(ctx, left);
  });

  it.each([
    ['ligada al reembolso', { refund_id: 31 }],
    ['hecha a mano', {}],
    ['hecha a mano y respondida', { answers: { 31: true } }],
  ])('QUI-1383: la nota de la unidad que tenía el cliente, %s, no se resta otra vez', async (_name, link) => {
    const ctx = await sold();
    await ctx.note(20, 200, { units: 2, by_route: true });
    await ctx.refund(31, 136.13, { units: 3, route_units: 2 });
    await ctx.note(21, 100, { units: 1, ...link });
    expectSale(ctx, 700);
  });

  it('QUI-1383: el reembolso mixto primero y la nota de la ruta después', async () => {
    const ctx = await sold();
    await ctx.refund(31, 300, { units: 3, route_units: 2 });
    expectSale(ctx, 700);
    await ctx.note(20, 200, { units: 2, by_route: true });
    expectSale(ctx, 700);
  });

  /**
   * QUI-1383 — volvieron 2 unidades y la nota se hizo a mano por 3: las 2 son la
   * misma devolución que su reembolso; la tercera es otra.
   */
  describe.each(both)('%s: nota a mano por 3 que lleva las 2 de la ruta', (_name, note_first) => {
    it.each([
      ['las 2, con la venta ya pagada', 2, 2, 200, 700],
      ['las 2, solo el sobrante del abono', 2, 2, 36.13, 700],
      ['las 2, sin decir de dónde volvieron', 2, undefined, 200, 700],
      ['1 de las 2', 1, 1, 100, 700],
      ['las 2 y la que tenía el cliente', 3, 2, 300, 700],
      ['2 que tenía el cliente', 2, 0, 200, 600],
    ] as const)('y reembolso de %s', async (_case, units, route_units, money, left) => {
      const ctx = await sold();
      await run([
        () => ctx.refund(31, money, { units, route_units }),
        () => ctx.note(20, 300, { units: 3, route_units: 2 }),
      ], note_first);
      expectSale(ctx, left);
    });

    it('el reembolso por el que ya se respondió es otra devolución', async () => {
      const ctx = await sold();
      await run([
        () => ctx.refund(31, 100, { units: 1, route_units: 0 }),
        () => ctx.note(20, 300, { units: 3, route_units: 2, answers: { 31: true } }),
      ], note_first);
      expectSale(ctx, 700);
      await ctx.refund(32, 200, { units: 2, route_units: 2 });
      expectSale(ctx, 700);
    });
  });

  it('QUI-1383: dos notas a mano que se reparten lo de la ruta y un solo reembolso', async () => {
    const ctx = await sold();
    await ctx.note(20, 100, { units: 1, route_units: 1 });
    await ctx.note(21, 300, { units: 3, route_units: 1 });
    await ctx.refund(31, 200, { units: 2, route_units: 2 });
    expectSale(ctx, 600);
  });

  it('una nota que junta dos reembolsos no se resta otra vez', async () => {
    const ctx = await sold();
    await ctx.refund(31, 200, { units: 2 });
    await ctx.refund(32, 100, { units: 1 });
    await ctx.note(20, 300, { units: 3 });
    expectSale(ctx, 700);
  });

  it('dos notas que documentan por partes un reembolso no se restan otra vez', async () => {
    const ctx = await sold();
    await ctx.refund(31, 500, { units: 5 });
    await ctx.note(20, 200, { units: 2 });
    await ctx.note(21, 300, { units: 3 });
    expectSale(ctx, 500);
  });

  it('si juntas pasan de lo vendido, es la misma devolución', async () => {
    const ctx = await sold();
    await ctx.refund(31, 300, { units: 3 });
    await ctx.note(20, 400, { units: 4 });
    expectSale(ctx, 600);
  });

  it('una venta pagada en el POS conserva su regla', async () => {
    const ctx = build();
    ctx.posSale();
    await ctx.invoice(10, { units: 5 });
    await ctx.refund(31, 200, { units: 2 });
    const before = ctx.t.accounting_entries.length;
    await ctx.note(20, 300, { units: 3 });
    const plain = build();
    plain.posSale();
    await plain.invoice(10);
    await plain.refund(31, 200);
    await plain.note(20, 300);
    expect(ctx.t.accounting_entries.length).toBeGreaterThanOrEqual(before);
    expect(income(ctx)).toBe(income(plain));
  });

  describe('factura anulada con nota y vuelta a facturar', () => {
    const billedAgain = async (base = 1000) => {
      const ctx = await sold();
      await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
      expectSale(ctx, 0);
      await ctx.invoice(25, { base, units: 5 });
      return ctx;
    };

    it('la factura nueva vuelve a registrar el ingreso y la deuda, una sola vez', async () => {
      const ctx = await billedAgain();
      expectSale(ctx, 1000);
      expect(ctx.balance('130505')).toBe(1190);
      const entries = JSON.stringify(ctx.t.accounting_entries);
      const row = ctx.t.invoices.findIndex((i) => i.id === 25);
      const [copy] = ctx.t.invoices.splice(row, 1);
      await ctx.invoice(25, { units: 5 });
      ctx.t.invoices.splice(row, 1, copy);
      expect(JSON.stringify(ctx.t.accounting_entries)).toBe(entries);
    });

    it.each(both)('%s: devolver la venta facturada de nuevo la deja en cero', async (_name, note_first) => {
      const ctx = await billedAgain();
      await run([
        () => ctx.refund(31, 1000, { no_items: true }),
        () => ctx.note(26, 1000, { of: 25, refund_id: 31, parts: { [A]: 595, [B]: 595 } }),
      ], note_first);
      expectSale(ctx, 0);
    });

    it('solo reembolso, sin nota de la factura nueva', async () => {
      const ctx = await billedAgain();
      await ctx.refund(31, 400, { units: 4 });
      expectSale(ctx, 600);
    });

    it('anulada y facturada dos veces: el ingreso queda una vez', async () => {
      const ctx = await billedAgain();
      await ctx.note(26, 1000, { of: 25, parts: { [A]: 595, [B]: 595 } });
      expectSale(ctx, 0);
      await ctx.invoice(27, { units: 5 });
      expectSale(ctx, 1000);
    });

    it('con una devolución anterior, la factura nueva solo registra lo que cobra', async () => {
      const ctx = await sold();
      await ctx.refund(31, 400, { units: 4 });
      await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
      expectSale(ctx, 0);
      await ctx.invoice(25, { base: 600, units: 3 });
      expectSale(ctx, 600);
    });

    it('reemitida a otro titular: la nota no quitó el ingreso y la factura nueva no lo repite', async () => {
      const ctx = await sold();
      const request: Row = { order_id: ORDER, invoice_id: 10, status: 'processing', new_invoice_id: null };
      ctx.t.invoice_data_requests.push(request);
      await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
      await ctx.invoice(25, { units: 5 });
      Object.assign(request, { status: 'completed', new_invoice_id: 25 });
      expectSale(ctx, 1000);
    });
  });
});

describe('Nota crédito y reembolso que se contabilizan a la vez (QUI-1280)', () => {
  const lanes: Record<string, (ctx: Ctx) => Promise<unknown>> = {
    'venta a crédito': async (ctx) => {
      ctx.creditSale();
      await ctx.invoice(10);
      ctx.collect(1190);
    },
    'factura con asiento propio': async (ctx) => {
      await ctx.invoice(10);
      ctx.collect(1190);
    },
    'venta POS pagada': async (ctx) => {
      ctx.posSale();
      await ctx.invoice(10);
    },
  };
  const expectReturnedOnce = (ctx: Ctx) => {
    for (const code of ['240802', '110505', '130505', '280505']) {
      expect([code, ctx.balance(code)]).toEqual([code, 0]);
    }
    expect(ctx.balance('413505') + ctx.balance('417505')).toBe(0);
  };

  for (const [name, sell] of Object.entries(lanes)) {
    for (const note_first of [true, false]) {
      it(`${name}, ${note_first ? 'nota' : 'reembolso'} por delante: una sola reversa`, async () => {
        const ctx = build();
        await sell(ctx);
        const events = [
          () => ctx.note(20, 1000, { refund_id: 31 }),
          () => ctx.refund(31, 1000),
        ];
        // Both documents exist before either one is posted.
        const post = jest.spyOn(ctx.service, 'onCreditNoteAccepted').mockResolvedValue(null as any);
        await events[0]();
        post.mockRestore();
        await Promise.all((note_first ? events : events.reverse()).map((run) => run()));
        expectReturnedOnce(ctx);
      });
    }
  }

  for (const [name, sell] of Object.entries(lanes)) {
    it(`${name}: la nota se crea y se acepta mientras se contabiliza el reembolso`, async () => {
      const ctx = build();
      await sell(ctx);
      // The refund starts when the order has no credit note yet.
      const refund = ctx.refund(31, 1000);
      expect(ctx.t.invoices.some((row) => row.invoice_type === 'credit_note')).toBe(false);
      await Promise.all([refund, ctx.note(20, 1000, { refund_id: 31 })]);
      expectReturnedOnce(ctx);
    });
  }

  it('muchas devoluciones a la vez: pocas ocupan conexión y todas terminan', async () => {
    const ctx = build();
    await lanes['venta a crédito'](ctx);
    const transaction = ctx.$transaction.getMockImplementation()!;
    let open = 0;
    let most = 0;
    let calls = 0;
    ctx.$transaction.mockImplementation(async (run) => {
      most = Math.max(most, ++open);
      try {
        // One of them cannot take the lock: its slot must be released too.
        if (++calls === 2) throw new Error('Unable to start a transaction');
        return await transaction(run);
      } finally {
        open--;
      }
    });
    await Promise.all(Array.from({ length: 10 }, (_, i) => ctx.refund(31 + i, 100)));
    expect(calls).toBe(10);
    expect(most).toBe(4);
    expect(ctx.balance('110505')).toBe(0);
    expect(ctx.balance('413505') + ctx.balance('417505')).toBe(0);
    expect(ctx.balance('240802')).toBe(0);
  });

  it('sin candado disponible, el asiento se contabiliza igual', async () => {
    const ctx = build();
    await lanes['venta a crédito'](ctx);
    ctx.$transaction.mockRejectedValue(new Error('Unable to start a transaction'));
    await ctx.refund(31, 1000);
    await ctx.note(20, 1000, { refund_id: 31 });
    expectReturnedOnce(ctx);
  });

  it('si el candado se pierde al cerrar, el asiento no se repite ni se reporta fallido', async () => {
    const ctx = build();
    await lanes['venta a crédito'](ctx);
    await ctx.refund(31, 1000);
    const run_note = jest.spyOn(ctx.service as any, 'postCreditNoteAccepted');
    ctx.$transaction.mockImplementation(async (run) => {
      await run({ ...ctx.db, $executeRaw: async () => 0 });
      throw new Error('Transaction already closed');
    });
    await ctx.note(20, 1000, { refund_id: 31 });
    expect(run_note).toHaveBeenCalledTimes(1);
    expectReturnedOnce(ctx);
  });

  it('un reembolso de una orden sin factura no espera candado', async () => {
    const ctx = build();
    ctx.posSale();
    await ctx.refund(31, 1000);
    expect(ctx.$transaction).not.toHaveBeenCalled();
  });

  it('el reembolso con transacción propia toma el candado en ella', async () => {
    const ctx = build();
    await lanes['venta a crédito'](ctx);
    await ctx.note(20, 1000, { refund_id: 31 });
    ctx.$transaction.mockClear();
    const $executeRaw = jest.fn(async (_sql: TemplateStringsArray, ..._key: number[]) => 0);
    await ctx.refund(31, 1000, { tx: { ...ctx.db, $executeRaw } });
    expect($executeRaw.mock.calls.map(([, ...key]) => key)).toEqual([[471211, ORDER]]);
    expect(ctx.$transaction).not.toHaveBeenCalled();
    expectReturnedOnce(ctx);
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

/**
 * QUI-1370 — Como responsable de la contabilidad, quiero decir si la nota
 * crédito incluye un reembolso ya hecho, para que los libros descuenten cada
 * unidad una sola vez. Venta de 10 unidades a $100 más IVA.
 */
describe('La nota crédito dice qué reembolsos incluye (QUI-1370)', () => {
  const round = (n: number) => Math.round(n * 100) / 100 || 0;
  const SALES = {
    'venta a crédito': async (ctx: Ctx) => {
      ctx.creditSale();
      await ctx.invoice(10, { units: 5 });
    },
    'venta pagada en el POS': async (ctx: Ctx) => {
      ctx.posSale();
      await ctx.invoice(10, { units: 5, status: 'not_applicable' });
    },
    'factura con su propio ingreso': async (ctx: Ctx) => {
      await ctx.invoice(10, { units: 5 });
      ctx.collect(1190);
    },
  };
  const sold = async (sale: keyof typeof SALES) => {
    const ctx = build();
    await SALES[sale](ctx);
    return ctx;
  };
  /** Income and tax went back for `base`, and the whole ledger balances. */
  const expectDeducted = (ctx: Ctx, base: number, refunded: number, sale: string) => {
    expect(round(1000 + ctx.balance('413505') + ctx.balance('417505'))).toBe(base);
    expect(round(190 + ctx.balance('240802'))).toBe(round(base * 0.19));
    if (sale !== 'venta a crédito') {
      // The till only gives back what was refunded.
      const cash = ctx.balance('110505') + ctx.balance('130505') + ctx.balance('280505');
      expect(round(cash)).toBe(round(1190 - base * 1.19));
    }
    expect(refunded).toBeLessThanOrEqual(base);
  };

  const CASES = [
    { name: 'reembolso de 2 y nota de 3 que incluye esas 2', refund: 2, note: 3, included: true, base: 300 },
    { name: 'reembolso de 3 y nota de 2 de otras unidades', refund: 3, note: 2, included: false, base: 500 },
    { name: 'reembolso de 2 y nota de 2 de otras unidades', refund: 2, note: 2, included: false, base: 400 },
  ];
  for (const sale of Object.keys(SALES) as (keyof typeof SALES)[]) {
    describe(sale, () => {
      for (const c of CASES) {
        for (const note_first of [false, true]) {
          it(`${c.name} → descuenta $${c.base}${note_first ? ' (la nota se contabiliza primero)' : ''}`, async () => {
            const ctx = await sold(sale);
            const refund = () => ctx.refund(31, c.refund * 100, { units: c.refund });
            const note = () =>
              ctx.note(20, c.note * 100, { units: c.note, answers: { 31: c.included } });
            for (const event of note_first ? [note, refund] : [refund, note]) await event();
            expectDeducted(ctx, c.base, c.refund * 100, sale);
            // Repeated events do not move the books.
            const entries = ctx.t.accounting_entries.length;
            await note();
            await refund();
            expect(ctx.t.accounting_entries).toHaveLength(entries);
          });
        }
      }

      it('la nota incluye dos reembolsos y deja por fuera un tercero', async () => {
        const ctx = await sold(sale);
        await ctx.refund(31, 100, { units: 1 });
        await ctx.refund(32, 100, { units: 1 });
        await ctx.refund(33, 100, { units: 1 });
        await ctx.note(20, 200, { units: 2, answers: { 31: true, 32: true, 33: false } });
        expectDeducted(ctx, 300, 300, sale);
      });

      it('sin reembolsos previos la nota descuenta lo suyo, como siempre', async () => {
        const ctx = await sold(sale);
        await ctx.note(20, 300, { units: 3 });
        expect(round(1000 + ctx.balance('413505') + ctx.balance('417505'))).toBe(300);
        expect(round(190 + ctx.balance('240802'))).toBe(57);
      });
    });
  }

  it('un reembolso posterior a la nota, por el que no se preguntó, sigue la regla de siempre', async () => {
    const ctx = await sold('venta a crédito');
    await ctx.refund(31, 100, { units: 1 });
    await ctx.note(20, 200, { units: 2, answers: { 31: false } });
    await ctx.refund(32, 200, { units: 2 });
    expectDeducted(ctx, 300, 300, 'venta a crédito');
  });

  for (const later of [
    { name: '«Es otra devolución»: 1 + 5 + 2', included: false, base: 800 },
    { name: 'incluye el primero: 5 + 2', included: true, base: 700 },
  ]) {
    it(`nota de 5 y otro reembolso de 2 después → descuenta $${later.base} (${later.name})`, async () => {
      const ctx = build();
      ctx.creditSale();
      await ctx.invoice(10, { units: 10, parts: { [A]: 1190 } });
      await ctx.refund(31, 100, { units: 1 });
      await ctx.note(20, 500, { units: 5, answers: { 31: later.included } });
      await ctx.refund(32, 200, { units: 2 });
      expectDeducted(ctx, later.base, 300, 'venta a crédito');
    });
  }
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
    const tx = { ...ctx.db, $executeRaw: jest.fn(async () => 0) };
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
    const tx = { ...ctx.db, $executeRaw: jest.fn(async () => 0) };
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

describe('Orden refacturada a otro titular sin solicitud de datos (QUI-1231)', () => {
  /** F1 → nota total → F2, con F1 ya cobrada. */
  const reinvoiced = async () => {
    const ctx = build();
    await ctx.invoice(10);
    ctx.collect(1190);
    await ctx.note(20, 1000, { of: 10, parts: { [A]: 595, [B]: 595 } });
    await ctx.invoice(40);
    return ctx;
  };
  /** F1 quedó en cero con su nota; de F2 se devolvió `base`. */
  const expectF2Returned = (ctx: Ctx, base: number) => {
    expect(ctx.balance('413505')).toBe(-2000);
    expect(ctx.balance('417505')).toBe(1000 + base);
    expect(ctx.balance('240802')).toBe(Math.round((-190 + base * 0.19) * 100) / 100 || 0);
    expect(ctx.balance('110505')).toBe(Math.round((1190 - base * 1.19) * 100) / 100 || 0);
    expect(ctx.balance('130505')).toBe(0);
  };

  for (const base of [1000, 400]) {
    const kind = base === 1000 ? 'total' : 'parcial';

    it(`reembolso ${kind} sin nota: reversa la venta de F2`, async () => {
      const ctx = await reinvoiced();
      await ctx.refund(31, base);
      expectF2Returned(ctx, base);
    });

    for (const refund_id of [31, undefined]) {
      const link = refund_id ? 'ligada' : 'sin ligar';
      it(`reembolso ${kind} y nota de F2 ${link}, en ambos órdenes: una sola reversa`, async () => {
        for (const note_first of [true, false]) {
          const ctx = await reinvoiced();
          const events = [
            () => ctx.note(50, base, { of: 40, refund_id }),
            () => ctx.refund(31, base),
          ];
          if (!note_first) events.reverse();
          for (const run of [...events, ...events]) await run();
          expectF2Returned(ctx, base);
        }
      });
    }
  }

  it('la autorretención del reembolso sale de F2', async () => {
    const ctx = build();
    await ctx.invoice(10, { self: 25 });
    ctx.collect(1190);
    await ctx.note(20, 1000, { of: 10 });
    await ctx.invoice(40, { self: 25 });
    await ctx.refund(31, 400);
    expect(ctx.balance('236570')).toBe(-15);
  });

  it('el reembolso de F1 que se contabiliza después de F2 sigue siendo de F1', async () => {
    for (const refund_id of [31, undefined]) {
      const ctx = build();
      await ctx.invoice(10);
      ctx.collect(1190);
      ctx.failing.add('refund.completed');
      await ctx.refund(31, 400).catch(() => undefined);
      ctx.t.accounting_entry_failures.length = 0;
      ctx.failing.clear();
      await ctx.note(20, 400, { refund_id });
      await ctx.note(21, 600, { product: B });
      await ctx.invoice(40, { base: 600 });
      await ctx.refund(31, 400);
      expect(ctx.balance('417505')).toBe(1000);
      expect(ctx.balance('413505')).toBe(-1600);
      expect(ctx.balance('240802')).toBe(-114);
      expect(ctx.balance('130505')).toBe(0);
    }
  });

  it('devolución total real, sin factura posterior (o solo un borrador): nada que reversar', async () => {
    for (const draft of [false, true]) {
      const ctx = build();
      await ctx.invoice(10);
      ctx.collect(1190);
      await ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } });
      if (draft) {
        await ctx.invoiceOf(40, [{ product: A, base: 1000, tax: 190, type: 'iva' }], {
          status: 'draft',
        });
      }
      await ctx.refund(31, 400);
      await ctx.refund(32, 600, { product: B });
      expect(ctx.balance('417505')).toBe(1000);
      expect(ctx.balance('240802')).toBe(0);
      expect(ctx.balance('110505')).toBe(0);
      expect(ctx.balance('130505')).toBe(0);
    }
  });

  it('cuentas divididas: la nota total de una no la vuelve sustituida por la otra', async () => {
    const half = (product: number): Part[] => [{ product, base: 500, tax: 95, type: 'iva' }];
    for (const second_before_note of [true, false]) {
      for (const note_first of [true, false]) {
        const ctx = build();
        // Split accounts bill participations: their lines have no product.
        const second = () => ctx.invoiceOf(second_before_note ? 11 : 40, half(B), {
          financial_account_id: 2,
        });
        await ctx.invoiceOf(10, half(A), { financial_account_id: 1 });
        if (second_before_note) await second();
        const events = [() => ctx.noteOf(20, half(A)), () => ctx.refundOf(31, half(A))];
        if (!note_first) events.reverse();
        await events[0]();
        if (!second_before_note) await second();
        await events[1]();
        expect(ctx.balance('417505')).toBe(500);
        expect(ctx.balance('240802')).toBe(-95);
      }
    }
  });
});

describe('Reverso parcial con impuestos distintos (QUI-1231)', () => {
  const EXEMPT: Part = { product: A, base: 400, tax: 0, type: 'iva' };
  const IVA19: Part = { product: B, base: 500, tax: 95, type: 'iva' };
  const IVA5: Part = { product: 503, base: 333.33, tax: 16.67, type: 'iva' };
  const INC8: Part = { product: 504, base: 250, tax: 20, type: 'inc' };
  const SHIPPING: Part = { product: null, base: 100, tax: 19, type: 'iva' };
  const ALL = [EXEMPT, IVA19, IVA5, INC8, SHIPPING];
  const round = (n: number) => Math.round(n * 100) / 100 || 0;

  const sold = async () => {
    const ctx = build();
    await ctx.invoiceOf(10, ALL);
    ctx.collect(grossOf(ALL));
    return ctx;
  };
  const expectReversed = (ctx: Ctx, returned: Part[], paid: Part[]) => {
    expect({
      ingreso: round(ctx.balance('417505') + ctx.balance('414505')),
      iva: ctx.balance('240802'),
      inc: ctx.balance('243605'),
      caja: ctx.balance('110505'),
      cartera: ctx.balance('130505'),
    }).toEqual({
      // 414505 starts at −100 (shipping income of the invoice).
      ingreso: round(sumOf(returned, (part) => part.base) - 100),
      iva: round(taxOf(returned, 'iva') - taxOf(ALL, 'iva')),
      inc: round(taxOf(returned, 'inc') - taxOf(ALL, 'inc')),
      caja: round(grossOf(ALL) - grossOf(paid)),
      cartera: round(grossOf(paid) - grossOf(returned)),
    });
    // Never more than what the invoice booked in each account.
    expect(ctx.balance('414505')).toBeLessThanOrEqual(0);
    expect(ctx.balance('240802')).toBeLessThanOrEqual(0);
    expect(ctx.balance('243605')).toBeLessThanOrEqual(0);
  };

  const cases: [string, Part[], Part[]][] = [
    ['exento + 19 %', [EXEMPT], [EXEMPT, IVA19]],
    ['19 % + exento', [IVA19], [EXEMPT, IVA19]],
    ['5 % + 19 %', [IVA5], [IVA5, IVA19]],
    ['INC + IVA 19 %', [INC8], [INC8, IVA19]],
    ['flete: falta el flete', [IVA19], [IVA19, SHIPPING]],
    ['flete: ya estaba el flete', [SHIPPING], [SHIPPING, EXEMPT]],
    ['devolución de toda la factura', [EXEMPT, INC8], ALL],
  ];
  for (const [name, part, whole] of cases) {
    for (const refund_id of [31, undefined]) {
      const link = refund_id ? 'nota ligada' : 'nota sin ligar';
      for (const note_first of [true, false]) {
        const order = note_first ? 'primero la nota' : 'primero el reembolso';
        it(`${name} · ${link} · ${order}`, async () => {
          for (const note_is_whole of [true, false]) {
            const ctx = await sold();
            const noted = note_is_whole ? whole : part;
            const paid = note_is_whole ? part : whole;
            const events = [
              () => ctx.noteOf(20, noted, { refund_id }),
              () => ctx.refundOf(31, paid),
            ];
            if (!note_first) events.reverse();
            for (const run of [...events, ...events]) await run();
            expectReversed(ctx, whole, paid);
          }
        });
      }
    }
  }

  it('el flete que falta se reversa contra la cuenta de fletes', async () => {
    const ctx = await sold();
    await ctx.noteOf(20, [IVA19], { refund_id: 31 });
    await ctx.refundOf(31, [IVA19, SHIPPING]);
    expect(ctx.balance('414505')).toBe(0);
    expect(ctx.balance('417505')).toBe(500);
  });

  it('reembolso solo del flete y nota de un producto: son devoluciones distintas', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [() => ctx.noteOf(20, [IVA5]), () => ctx.refundOf(31, [SHIPPING])];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      expectReversed(ctx, [IVA5, SHIPPING], [SHIPPING]);
    }
  });

  it('nota y reembolso que solo comparten un producto', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.noteOf(20, [EXEMPT, IVA19]),
        () => ctx.refundOf(31, [IVA19, INC8, IVA5]),
      ];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      expectReversed(ctx, [EXEMPT, IVA19, INC8, IVA5], [IVA19, INC8, IVA5]);
    }
  });

  it('varias devoluciones intercaladas cierran cada cuenta en cero', async () => {
    const ctx = await sold();
    await ctx.refundOf(31, [EXEMPT]);
    await ctx.noteOf(20, [INC8]);
    await ctx.refundOf(32, [INC8, IVA5]);
    await ctx.noteOf(21, [EXEMPT, IVA19, IVA5]);
    await ctx.refundOf(33, [IVA19, SHIPPING]);
    expectReversed(ctx, ALL, ALL);
  });

  it('orden anulada: reembolso sin líneas después de una nota parcial', async () => {
    for (const note_first of [true, false]) {
      const ctx = await sold();
      const events = [
        () => ctx.noteOf(20, [EXEMPT, INC8]),
        () => ctx.refundOf(31, ALL, { no_items: true }),
      ];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      expectReversed(ctx, ALL, ALL);
    }
  });
});

describe('Alcance de la factura y de sus reembolsos (QUI-1231)', () => {
  const one = (product: number, base: number): Part[] => [
    { product, base, tax: Math.round(base * 19) / 100, type: 'iva' },
  ];

  it('orden con una factura POS y otra con asiento propio: el reembolso reversa las dos', async () => {
    for (const note_first of [true, false]) {
      const ctx = build();
      await ctx.invoiceOf(10, one(A, 1000), { accounting_status: 'not_applicable' });
      await ctx.invoiceOf(11, one(B, 1000));
      const events = [
        () => ctx.noteOf(20, one(B, 1000), { of: 11 }),
        () => ctx.refundOf(31, [...one(A, 1000), ...one(B, 1000)]),
      ];
      if (!note_first) events.reverse();
      for (const run of events) await run();
      // Only F2 credited the tax here: F1 was booked by its POS payment.
      expect(ctx.balance('417505')).toBe(2000);
      expect(ctx.balance('240802')).toBe(190);
    }
  });

  it('nota ligada a un reembolso anterior a la factura: una sola reversa en ambos órdenes', async () => {
    for (const note_first of [true, false]) {
      const ctx = build();
      ctx.refundRow(30, one(A, 200));
      const events = [
        () => ctx.noteOf(20, one(A, 200), { refund_id: 30 }),
        () => ctx.refundOf(30, one(A, 200)),
      ];
      if (!note_first) await events[1]();
      await ctx.invoiceOf(10, one(A, 1000));
      await events[0]();
      if (note_first) await events[1]();
      expect(ctx.balance('417505')).toBe(200);
      expect(ctx.balance('240802')).toBe(-152);
    }
  });
});

describe('Líneas de factura sin producto (QUI-1231, QUI-1244)', () => {
  const custom = (item: number, name: string, base: number, billed_as?: string): Part => ({
    product: null, item, name, billed_as, base, tax: Math.round(base * 19) / 100, type: 'iva',
  });
  const INSTALL = custom(7, 'Instalación', 100);
  const TRANSPORT = custom(8, 'Transporte especial', 50);
  const CATALOG: Part = { product: A, item: 1, name: 'Cable', base: 400, tax: 76, type: 'iva' };
  const OTHER: Part = { product: B, item: 2, name: 'Tubo', base: 600, tax: 114, type: 'iva' };
  const SHIPPING: Part = { product: null, base: 30, tax: 5.7, type: 'iva' };
  const round = (n: number) => Math.round(n * 100) / 100 || 0;
  const SELF = 25;

  const permutations = <T,>(list: T[]): T[][] =>
    list.length < 2
      ? [list]
      : list.flatMap((head, i) =>
          permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [head, ...rest]),
        );

  /** Every arrival order, each event twice: `returned` goes back exactly once. */
  const check = async (params: {
    sold: Part[];
    notes: { parts: Part[]; refund_id?: number }[];
    refunds: Part[][];
    returned: Part[];
    split?: boolean;
  }) => {
    const { sold, notes, refunds, returned } = params;
    const documents = [...notes.map((_, i) => `n${i}`), ...refunds.map((_, i) => `r${i}`)];
    for (const order of permutations(documents)) {
      const ctx = build();
      await ctx.invoiceOf(10, sold, params.split ? { financial_account_id: 1 } : {}, SELF);
      ctx.collect(grossOf(sold));
      for (const doc of [...order, ...order]) {
        const i = Number(doc.slice(1));
        if (doc[0] === 'n') await ctx.noteOf(20 + i, notes[i].parts, { refund_id: notes[i].refund_id });
        else await ctx.refundOf(31 + i, refunds[i]);
      }
      const paid = refunds.flat();
      const freight = sumOf(sold.filter(isShipping), (part) => part.base);
      const self_left = round(SELF - (SELF * grossOf(returned)) / grossOf(sold));
      expect({
        order,
        ingreso: round(ctx.balance('417505') + ctx.balance('414505') + freight),
        iva: round(taxOf(sold) + ctx.balance('240802')),
        caja: ctx.balance('110505'),
        cartera: ctx.balance('130505'),
        autorretencion: ctx.balance('135510'),
        pasivo: ctx.balance('236570'),
      }).toEqual({
        order,
        ingreso: sumOf(returned, (part) => part.base),
        iva: taxOf(returned),
        caja: round(grossOf(sold) - grossOf(paid)),
        cartera: round(grossOf(paid) - grossOf(returned)),
        autorretencion: self_left,
        pasivo: round(-self_left),
      });
    }
  };

  for (const split of [false, true]) {
    const kind = split ? 'cuenta dividida' : 'factura de la orden';
    const sold = [INSTALL, TRANSPORT, CATALOG, SHIPPING];

    it(`${kind}: nota de un ítem personalizado y reembolso de otro`, async () => {
      await check({
        sold, split,
        notes: [{ parts: [INSTALL] }],
        refunds: [[TRANSPORT]],
        returned: [INSTALL, TRANSPORT],
      });
      // With the note linked to its own refund, and another one next to them.
      await check({
        sold, split,
        notes: [{ parts: [INSTALL], refund_id: 31 }],
        refunds: [[INSTALL], [TRANSPORT]],
        returned: [INSTALL, TRANSPORT],
      });
    });

    it(`${kind}: nota y reembolso del mismo ítem personalizado`, async () => {
      for (const refund_id of [31, undefined]) {
        await check({
          sold, split,
          notes: [{ parts: [INSTALL], refund_id }],
          refunds: [[INSTALL]],
          returned: [INSTALL],
        });
      }
    });

    it(`${kind}: nota de un ítem personalizado y reembolso que trae flete`, async () => {
      await check({
        sold, split,
        notes: [{ parts: [INSTALL] }],
        refunds: [[CATALOG, SHIPPING]],
        returned: [INSTALL, CATALOG, SHIPPING],
      });
      for (const refund_id of [31, undefined]) {
        await check({
          sold, split,
          notes: [{ parts: [INSTALL], refund_id }],
          refunds: [[INSTALL, SHIPPING]],
          returned: [INSTALL, SHIPPING],
        });
      }
    });

    it(`${kind}: nota y reembolso del mismo 40 %, de catálogo`, async () => {
      for (const refund_id of [31, undefined]) {
        await check({
          sold: [CATALOG, OTHER], split,
          notes: [{ parts: [CATALOG], refund_id }],
          refunds: [[CATALOG]],
          returned: [CATALOG],
        });
      }
    });

    it(`${kind}: nota del 40 % y reembolso de otro producto`, async () => {
      await check({
        sold: [CATALOG, OTHER], split,
        notes: [{ parts: [CATALOG] }],
        refunds: [[OTHER]],
        returned: [CATALOG, OTHER],
      });
    });
  }

  it('cuentas divididas: el reembolso reversa la autorretención de la cuenta que facturó el producto', async () => {
    for (const refund_id of [31, undefined]) {
      for (const note_first of [true, false]) {
        const ctx = build();
        await ctx.invoiceOf(10, [CATALOG, SHIPPING], { financial_account_id: 1 }, 10);
        await ctx.invoiceOf(11, [OTHER], { financial_account_id: 2 }, 15);
        ctx.collect(1190 + 35.7);
        const events = [
          () => ctx.noteOf(20, [OTHER], { of: 11, refund_id }),
          () => ctx.refundOf(31, [OTHER, SHIPPING]),
        ];
        if (!note_first) events.reverse();
        for (const run of [...events, ...events]) await run();
        expect(ctx.balance('236570')).toBe(-10);
        expect(ctx.balance('417505')).toBe(600);
        expect(ctx.balance('414505')).toBe(0);
        expect(ctx.balance('240802')).toBe(-76);
        expect(ctx.balance('130505')).toBe(0);
      }
    }
  });

  describe('dos ítems personalizados con el mismo nombre', () => {
    const FIRST = custom(7, 'Servicio', 100);
    const SECOND = custom(8, 'Servicio', 50);
    const sold = [FIRST, SECOND, CATALOG];

    it('cuenta dividida: la línea dice de qué ítem viene', async () => {
      await check({
        sold, split: true,
        notes: [{ parts: [FIRST] }],
        refunds: [[SECOND]],
        returned: [FIRST, SECOND],
      });
    });

    it('factura de la orden, nota ligada: exacto', async () => {
      await check({
        sold,
        notes: [{ parts: [FIRST], refund_id: 31 }],
        refunds: [[FIRST], [SECOND]],
        returned: [FIRST, SECOND],
      });
    });

    it('factura de la orden, sin ligar: no se distinguen y se toman como la misma', async () => {
      await check({
        sold,
        notes: [{ parts: [FIRST] }],
        refunds: [[SECOND]],
        returned: [FIRST],
      });
    });
  });

  it('la factura cambió el nombre del ítem: sigue siendo la misma devolución', async () => {
    const RENAMED = custom(7, 'Instalación', 100, 'Instalación de aire acondicionado');
    for (const refund_id of [31, undefined]) {
      await check({
        sold: [RENAMED, TRANSPORT, CATALOG],
        notes: [{ parts: [RENAMED], refund_id }],
        refunds: [[RENAMED]],
        returned: [RENAMED],
      });
    }
    // The other item kept its name: it is another return.
    await check({
      sold: [RENAMED, TRANSPORT, CATALOG],
      notes: [{ parts: [RENAMED] }],
      refunds: [[TRANSPORT]],
      returned: [RENAMED, TRANSPORT],
    });
  });

  it('línea sin producto, sin origen y sin nombre', async () => {
    const BLANK = custom(7, 'Instalación', 100, '');
    for (const refund_id of [31, undefined]) {
      await check({
        sold: [BLANK, TRANSPORT, CATALOG],
        notes: [{ parts: [BLANK], refund_id }],
        refunds: [[BLANK]],
        returned: [BLANK],
      });
    }
    await check({
      sold: [BLANK, TRANSPORT, CATALOG],
      notes: [{ parts: [BLANK] }],
      refunds: [[TRANSPORT, CATALOG]],
      returned: [BLANK, TRANSPORT, CATALOG],
    });
  });

  it('dos líneas renombradas: no se distinguen y la venta nunca se reversa dos veces', async () => {
    const X = custom(7, 'Instalación', 100, 'Servicio 1');
    const Y = custom(8, 'Transporte especial', 50, 'Servicio 2');
    await check({
      sold: [X, Y, CATALOG],
      notes: [{ parts: [X] }],
      refunds: [[Y]],
      returned: [X],
    });
  });

  it('producto de catálogo facturado como texto libre con su nombre', async () => {
    const ctx = build();
    await ctx.invoiceOf(10, [CATALOG, OTHER]);
    ctx.collect(1190);
    for (const row of ctx.t.invoices[0].invoice_items) row.product_id = null;
    await ctx.refundOf(31, [CATALOG]);
    await ctx.noteOf(20, [{ ...CATALOG, product: null }]);
    expect(ctx.balance('417505')).toBe(400);
    await ctx.noteOf(21, [{ ...OTHER, product: null }]);
    expect(ctx.balance('417505')).toBe(1000);
    expect(ctx.balance('240802')).toBe(0);
  });
});

describe('Autorretención original pendiente en la bandeja (QUI-1230)', () => {
  it('re-emisión: al reintentar la original queda una sola', async () => {
    const ctx = build();
    ctx.posSale();
    ctx.failing.add('invoice.self_withholding');
    await ctx.invoice(10, { self: 25 });
    ctx.failing.clear();
    ctx.t.invoice_data_requests.push({
      order_id: ORDER, invoice_id: 10, status: 'completed', new_invoice_id: 11,
    });
    await ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } });
    await ctx.invoice(11, { self: 25 });
    ctx.retryTray();
    expect(ctx.balance('236570')).toBe(-25);
    expect(ctx.balance('135510')).toBe(25);
  });
});

describe('Orden anulada con propina (QUI-1231)', () => {
  it('la propina sale de su pasivo y la cartera queda en cero, en ambos órdenes', async () => {
    for (const note_first of [true, false]) {
      const ctx = build();
      await ctx.invoice(10);
      ctx.collect(1190);
      // Tip collected with the sale: liability, never in the invoice.
      ctx.tipCollected(100);
      const events = [
        () => ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } }),
        () => ctx.refund(31, 1000, { no_items: true, tip: 100 }),
      ];
      if (!note_first) events.reverse();
      for (const run of [...events, ...events]) await run();
      expect(ctx.balance('417505')).toBe(1000);
      expect(ctx.balance('240802')).toBe(0);
      expect(ctx.balance('238005')).toBe(0);
      expect(ctx.balance('130505')).toBe(0);
      expect(ctx.balance('110505')).toBe(0);
    }
  });
});

it('un reembolso lee una sola vez las devoluciones de la orden', async () => {
  const ctx = build();
  await ctx.invoice(10, { self: 25 });
  ctx.collect(1190);
  await ctx.note(20, 400, { refund_id: 31 });
  ctx.db.invoice_data_requests.findMany.mockClear();
  await ctx.refund(31, 400);
  expect(ctx.db.invoice_data_requests.findMany).toHaveBeenCalledTimes(1);
});

describe('Entrega del reembolso manual con un fallo dentro de su transacción (QUI-1243)', () => {
  it('revierte todo, conserva el error original y el reintento lo contabiliza una vez', async () => {
    const ctx = build();
    const { t, db } = ctx;
    const sold: Part[] = [{ product: A, base: 1000, tax: 190, type: 'iva' }];
    const returned: Part[] = [{ product: A, base: 400, tax: 76, type: 'iva' }];
    await ctx.invoice(10, { self: 25 });
    ctx.collect(1190);
    ctx.refundRow(31, returned);
    t.accounting_entry_failures.push({
      id: 1,
      organization_id: ORG,
      store_id: STORE,
      source_type: 'manual_refund.delivery',
      source_id: 31,
      handler_key: MANUAL_REFUND_DELIVERY_KEY,
      error_message: 'PENDING',
      resolved_at: null,
      event_payload: {
        version: 1,
        refund_id: 31,
        order_id: ORDER,
        store_id: STORE,
        organization_id: ORG,
        user_id: 1,
        payout_channel: 'cash',
        prior_refund_ids: [],
      },
    });
    const order = {
      id: ORDER,
      store_id: STORE,
      stores: { organization_id: ORG },
      grand_total: grossOf(sold),
      tip_amount: 0,
      tax_amount: taxOf(sold),
      shipping_cost: 0,
      shipping_tax_amount: 0,
      shipping_tax_type: null,
      order_items: [{ order_item_taxes: [{ tax_type: 'iva', tax_amount: 190 }] }],
    };
    const tx = {
      ...db,
      $queryRaw: jest.fn(async () => [{ id: 1 }]),
      $executeRaw: jest.fn(async () => 0),
      orders: { findFirst: jest.fn(async () => order) },
      accounting_entry_failures: {
        ...db.accounting_entry_failures,
        update: jest.fn(async ({ where, data }: any) =>
          Object.assign(t.accounting_entry_failures.find((row) => row.id === where.id)!, data),
        ),
      },
    };
    /** Like PostgreSQL: an error leaves nothing of the transaction. */
    const $transaction = async (run: (client: any) => Promise<unknown>) => {
      const entries = [...t.accounting_entries];
      const failures = t.accounting_entry_failures.map((row) => ({ ...row }));
      try {
        return await run(tx);
      } catch (error) {
        t.accounting_entries = entries;
        t.accounting_entry_failures = failures;
        throw error;
      }
    };
    const recordAttempt = jest.fn().mockResolvedValue(undefined);
    const delivery = new ManualRefundDeliveryService(
      { withoutScope: () => ({ $transaction }) } as any,
      ctx.service,
      { recordAttempt } as any,
      { isSubflowEnabled: jest.fn(async () => true) } as any,
    );

    ctx.failing.add('refund.self_withholding_reversal');
    ctx.recordSkip.mockImplementation(async (_row: any, client: any) => {
      if (client) throw new Error('current transaction is aborted');
    });
    await expect(delivery.deliver(1)).rejects.toThrow('boom');
    expect(recordAttempt).toHaveBeenCalledWith(1, expect.objectContaining({ message: 'boom' }));
    expect(ctx.balance('417505')).toBe(0);
    expect(ctx.balance('236570')).toBe(-25);
    expect(t.accounting_entry_failures).toHaveLength(1);
    expect(t.accounting_entry_failures[0].resolved_at).toBeNull();

    ctx.failing.clear();
    await delivery.deliver(1);
    await delivery.deliver(1);
    expect(ctx.balance('417505')).toBe(400);
    expect(ctx.balance('240802')).toBe(-114);
    expect(ctx.balance('236570')).toBe(-15);
    expect(t.accounting_entry_failures[0].resolved_at).not.toBeNull();
  });
});

/**
 * QUI-1311 — como contador, quiero que el dinero que entró a cartera con una
 * factura en borrador vuelva a cartera cuando la orden queda sin productos, para
 * que no aparezca la devolución de una venta que nunca se registró.
 */
describe('Orden sin ítems activos: factura en cualquier estado, entrada y salida (QUI-1311)', () => {
  const GOODS: Part[] = [{ product: A, base: 1000, tax: 190, type: 'iva' }];
  const OTHER: Part[] = [{ product: B, base: 500, tax: 95, type: 'iva' }];
  const SHIPPING: Part[] = [{ product: null, base: 100, tax: 19, type: 'iva' }];
  const NOT_BOOKED = ['draft', 'validated', 'sent', 'rejected'];

  const order = () => {
    const ctx = build();
    ctx.t.order_items.push({ id: 1, order_id: ORDER, cancelled_at: null, quantity: 1, refunded_qty: 0 });
    jest
      .spyOn(ctx.service as any, 'resolveSaleRevenueLines')
      .mockImplementation(async (p: any) => [
        { account_code: '413505', description: p.label, debit_amount: 0, credit_amount: p.revenue_total },
      ]);
    const amounts = (parts: Part[], tip: number) => ({
      organization_id: ORG,
      store_id: STORE,
      order_id: ORDER,
      amount: Math.round((grossOf(parts) + tip) * 100) / 100,
      tax_amount: taxOf(parts),
      tax_breakdown: breakdownOf(parts),
      tip_amount: tip,
    });
    const base = (parts: Part[], shipping: boolean) =>
      sumOf(parts, (part) => (isShipping(part) === shipping ? part.base : 0));
    return {
      ...ctx,
      empty: () => ctx.t.order_items.forEach((line) => (line.cancelled_at = new Date())),
      /** `emptied` = entra con la orden ya vacía: `bookEmptiedOrderPayment` decidió los montos. */
      pay: (id: number, parts: Part[], opts: { tip?: number; emptied?: boolean } = {}) => {
        ctx.t.payments.push({ id, order_id: ORDER });
        return ctx.service.onPaymentReceived({
          ...amounts(parts, opts.tip ?? 0),
          payment_id: id,
          payment_method: 'cash',
          subtotal_amount: base(parts, false),
          shipping_amount: base(parts, true),
          ...(opts.emptied ? { emptied_order: true } : {}),
        });
      },
      giveBack: (id: number, parts: Part[], tip = 0) => {
        ctx.refundRow(id, parts, true);
        return ctx.service.onRefundCompleted({
          ...amounts(parts, tip),
          refund_id: id,
          subtotal: base(parts, false),
          shipping: sumOf(parts, (part) => (isShipping(part) ? part.base + part.tax : 0)),
          effective_channel: 'cash',
        });
      },
      invoiceAs: (status: string, parts: Part[]) => ctx.invoiceOf(10, parts, { status: 'draft' }).then(() => {
        ctx.t.invoices[0].status = status;
      }),
      /** La DIAN la acepta: recién ahí la factura registra la venta. */
      accept: (parts: Part[]) => {
        ctx.t.invoices[0].status = 'accepted';
        return ctx.service.onInvoiceValidated({
          invoice_id: 10,
          organization_id: ORG,
          store_id: STORE,
          subtotal: sumOf(parts, (part) => part.base),
          shipping_amount: base(parts, true),
          tax_amount: taxOf(parts),
          tax_breakdown: breakdownOf(parts),
          total: grossOf(parts),
        });
      },
    };
  };
  type Order = ReturnType<typeof order>;

  /** Nada colgado: cartera, caja, impuesto y propina en cero, y lo devuelto igual a lo vendido. */
  const expectClosed = (ctx: Order) => {
    for (const code of ['130505', '110505', '240802', '238005', '414505']) {
      expect([code, ctx.balance(code) || 0]).toEqual([code, 0]);
    }
    expect(ctx.balance('417505') + ctx.balance('413505')).toBeCloseTo(0, 2);
  };

  describe('pago antes de vaciar la orden, con la factura en un estado y la devolución en otro', () => {
    const cases = NOT_BOOKED.flatMap((at_payment) =>
      [...NOT_BOOKED, 'cancelled', 'voided'].map((at_refund) => [at_payment, at_refund]),
    );

    it.each(cases)('%s → %s: el dinero vuelve a cartera y no hay devolución en ventas', async (at_payment, at_refund) => {
      const ctx = order();
      const parts = [...GOODS, ...SHIPPING];
      await ctx.invoiceAs(at_payment, parts);
      await ctx.pay(900, parts, { tip: 50 });
      expect(ctx.balance('130505')).toBe(-1309);
      ctx.t.invoices[0].status = at_refund;
      ctx.empty();
      await ctx.giveBack(31, parts, 50);
      expectClosed(ctx);
      expect(ctx.balance('417505')).toBe(0);
    });

    it.each(NOT_BOOKED)('%s → aceptada antes de devolver: se reversa la venta que registró la factura', async (status) => {
      const ctx = order();
      await ctx.invoiceAs(status, GOODS);
      await ctx.pay(900, GOODS);
      await ctx.accept(GOODS);
      ctx.empty();
      await ctx.giveBack(31, GOODS);
      expectClosed(ctx);
      expect(ctx.balance('417505')).toBe(1000);
    });

    it.each(['validated', 'sent'])('%s, devuelto, y la DIAN la acepta después: la nota crédito la cierra', async (status) => {
      const ctx = order();
      await ctx.invoiceAs(status, GOODS);
      await ctx.pay(900, GOODS);
      ctx.empty();
      await ctx.giveBack(31, GOODS);
      await ctx.accept(GOODS);
      await ctx.noteOf(20, GOODS);
      expectClosed(ctx);
      expect(ctx.balance('417505')).toBe(1000);
    });

    it('borrador creado después del pago: la venta quedó registrada y se reversa como siempre', async () => {
      const ctx = order();
      await ctx.pay(900, GOODS);
      await ctx.invoiceAs('draft', GOODS);
      ctx.empty();
      await ctx.giveBack(31, GOODS);
      expectClosed(ctx);
      expect(ctx.balance('417505')).toBe(1000);
    });
  });

  describe('pago que entra con la orden ya vacía', () => {
    it.each(NOT_BOOKED)('%s: el envío se asienta como venta y sale por lo mismo, con su IVA', async (status) => {
      const ctx = order();
      await ctx.invoiceAs(status, [...GOODS, ...SHIPPING]);
      ctx.empty();
      await ctx.pay(900, SHIPPING, { tip: 50, emptied: true });
      expect(ctx.balance('130505')).toBe(0);
      expect([ctx.balance('414505'), ctx.balance('240802'), ctx.balance('238005')]).toEqual([-100, -19, -50]);
      await ctx.giveBack(31, SHIPPING, 50);
      expectClosed(ctx);
    });

    it('la venta aceptada y ya devuelta: un segundo pago va a cartera y vuelve de ahí', async () => {
      const ctx = order();
      await ctx.invoiceAs('draft', GOODS);
      await ctx.accept(GOODS);
      await ctx.pay(900, GOODS);
      ctx.empty();
      await ctx.giveBack(31, GOODS);
      await ctx.pay(901, GOODS);
      expect(ctx.balance('130505')).toBe(-1190);
      await ctx.giveBack(32, GOODS);
      expectClosed(ctx);
      expect(ctx.balance('417505')).toBe(1000);
    });

    it('un pago antes (cartera) y otro después (venta), devueltos en cualquier orden', async () => {
      for (const refunds of [[GOODS, SHIPPING], [SHIPPING, GOODS]]) {
        const ctx = order();
        await ctx.invoiceAs('draft', [...GOODS, ...SHIPPING]);
        await ctx.pay(900, GOODS);
        ctx.empty();
        await ctx.pay(901, SHIPPING, { emptied: true });
        await ctx.giveBack(31, refunds[0]);
        await ctx.giveBack(32, refunds[1]);
        expect(ctx.balance('130505') || 0).toBe(0);
        expect(ctx.balance('110505') || 0).toBe(0);
      }
    });
  });

  it('un pago antes del borrador y otro después: solo se reversa lo que se registró', async () => {
    const ctx = order();
    await ctx.pay(900, OTHER);
    await ctx.invoiceAs('draft', [...GOODS, ...OTHER]);
    await ctx.pay(901, GOODS);
    ctx.empty();
    await ctx.giveBack(31, [...GOODS, ...OTHER]);
    expectClosed(ctx);
    expect(ctx.balance('417505')).toBe(500);
  });

  it('dos reembolsos: el que vacía la orden también corrige el anterior', async () => {
    const ctx = order();
    const all = [...GOODS, ...OTHER, ...SHIPPING];
    await ctx.invoiceAs('draft', all);
    await ctx.pay(900, all);
    await ctx.giveBack(31, OTHER);
    // Con productos activos nada cambia: el borrador todavía se puede emitir.
    expect([ctx.balance('417505'), ctx.balance('240802')]).toEqual([500, 95]);
    ctx.empty();
    await ctx.giveBack(32, GOODS);
    expect([ctx.balance('417505'), ctx.balance('130505')]).toEqual([0, -119]);
    await ctx.giveBack(33, SHIPPING);
    expectClosed(ctx);
  });

  it('evento de devolución repetido: un solo asiento', async () => {
    const ctx = order();
    await ctx.invoiceAs('draft', GOODS);
    await ctx.pay(900, GOODS);
    ctx.empty();
    await ctx.giveBack(31, GOODS);
    await ctx.giveBack(31, GOODS);
    expect(ctx.t.accounting_entries).toHaveLength(2);
    expectClosed(ctx);
  });

  it('una venta a crédito no usa esta regla: su cartera la abrió la venta', async () => {
    const ctx = order();
    ctx.creditSale();
    await ctx.pay(900, GOODS);
    ctx.empty();
    await ctx.invoiceAs('draft', GOODS);
    await ctx.giveBack(31, GOODS);
    expectClosed(ctx);
    expect(ctx.balance('417505')).toBe(1000);
  });
});

describe('Nota crédito total de una venta POS que ya había devuelto una parte (QUI-1397)', () => {
  it.each([
    ['un reembolso', false],
    ['una orden de devolución', true],
  ])('%s antes de la nota: la nota resta lo que queda y la última devolución no lo repite', async (_n, return_order) => {
    const ctx = build();
    ctx.posSale();
    await ctx.invoice(10, { status: 'not_applicable' });
    await ctx.refund(31, 500, { return_order });
    await ctx.note(20, 1000, { parts: { [A]: 595, [B]: 595 } });
    expect(ctx.balance('417505')).toBe(1000);
    expect(ctx.balance('240802')).toBe(0);
    expect(ctx.balance('280505')).toBe(-595);
    await ctx.refund(32, 500, { product: B });
    expect(ctx.balance('417505')).toBe(1000);
    expect(ctx.balance('240802')).toBe(0);
    expect(ctx.balance('280505')).toBe(0);
    expect(ctx.balance('110505')).toBe(0);
  });
});
