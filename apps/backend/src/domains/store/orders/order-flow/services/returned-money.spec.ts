jest.mock('../../../payments/payments.service', () => ({ PaymentsService: class PaymentsService {} }));

import { Prisma } from '@prisma/client';
import { ErrorCodes } from 'src/common/errors';
import { colombiaToday } from 'src/common/services/official-fiscal-resolver';
import { AccountingEventsListener } from '../../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { ManualRefundDeliveryService } from '../../../accounting/auto-entries/manual-refund-delivery.service';
import { computeOrderUnpaidBalance } from '../../../invoicing/invoice-flow/invoice-flow.service';
import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import { getPaidTowardSale } from '../../../payments/services/payment-validator.service';
import { WebhookHandlerService } from '../../../payments/services/webhook-handler.service';
import { canCancel, getUnpaidBalanceForFinish } from '../order-action-policy.util';
import { RequestContextService } from '@common/context/request-context.service';
import { POS_SALE_COMPLETED_EVENT } from '../../../invoicing/pos/pos-sale-completed.event';
import { ServiceSessionsService } from '../../../service-sessions/service-sessions.service';
import { TableSessionsService } from '../../../tables/table-sessions.service';
import { PaymentType } from '../dto';
import { OrderFlowService } from '../order-flow.service';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { ReturnDecisionService } from './return-decision.service';
import { ReturnedMoneyService } from './returned-money.service';

/**
 * QUI-1397 — devolver dinero sin que vuelva el producto.
 *
 * Como dueño o cajero, quiero elegir si el cliente lo sigue debiendo o si queda como
 * descuento, para que el pedido, la cartera, la caja y la contabilidad digan lo mismo.
 *
 * Son reales la devolución, la pasarela de Vendix, el cierre, el saldo y los asientos.
 * Solo se simulan la base (en memoria), el procesador de pagos, la caja y la billetera.
 */
type Row = Record<string, any>;
type Effect = 'owed' | 'discount';

/** Copia para deshacer: `structuredClone` deja fechas de otro contexto, que no son `Date` en Jest. */
const copyTables = <T>(value: T): T => {
  const revive = (v: any): any => {
    if (Object.prototype.toString.call(v) === '[object Date]') return new Date(v.getTime());
    if (Array.isArray(v)) return Array.from(v, revive);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  };
  return revive(structuredClone(value));
};

const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'AND') return [cond].flat().every((c: any) => matches(row, c));
    if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
    const value = row?.[key] ?? null;
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return value === cond;
    const ops: Record<string, (c: any) => boolean> = {
      in: (c) => c.includes(value),
      notIn: (c) => !c.includes(value),
      not: (c) => value !== c,
      gt: (c) => Number(value) > c,
      startsWith: (c) => String(value ?? '').startsWith(c),
      contains: (c) => String(value ?? '').includes(c),
    };
    const keys = Object.keys(cond);
    if (keys.length && keys.every((k) => k in ops)) return keys.every((k) => ops[k](cond[k]));
    return value !== null && matches(value, cond);
  });

const CODES: Record<string, string> = {
  'payment.received.cash': '110505',
  'payment.received.bank': '111005',
  'payment.received.wompi': '111005',
  'payment.received.accounts_receivable': '130505',
  'payment.received.iva_payable': '240802',
  'payment.received.inc_payable': '243605',
  'payment.received.shipping_income': '414505',
  'payment.received.revenue': '413505',
  'payment.received.tip_payable': '238005',
  'payment.received.sales_discount': '417505',
  'credit_note.accepted.sales_returns': '417505',
  'credit_note.accepted.iva_payable': '240802',
  'credit_note.accepted.accounts_receivable': '130505',
  'credit_note.accepted.customer_refund_payable': '280505',
  'refund.completed.revenue': '417505',
  'refund.completed.iva_payable': '240802',
  'refund.completed.inc_payable': '243605',
  'refund.completed.vat_payable': '240802',
  'refund.completed.shipping_income_reversal': '414505',
  'refund.completed.original_payment': '111005',
  'refund.completed.cash': '110505',
  'refund.completed.bank_transfer': '111005',
  'refund.completed.store_credit': '280505',
  'withholding.suffered.retefuente_receivable': '135515',
};
const GROUP: Record<string, string> = {
  '110505': 'dinero', '111005': 'dinero', '413505': 'venta', '417505': 'venta',
  '240802': 'iva', '243605': 'inc', '414505': 'envio', '238005': 'propina', '130505': 'cartera',
  '135515': 'retencion', '280505': 'por_pagar',
};
const ORG = 1;
const STORE = 10;
const ORDER = 1;
const CUSTOMER = 5;
const USER = { id: 3 };
/** La base guarda números: un `Decimal` no se puede copiar al deshacer una transacción. */
const stored = (data: Row): Row =>
  Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, Prisma.Decimal.isDecimal(value) ? Number(value) : value]),
  );
const cents = (value: unknown) => Math.round(Number(value || 0) * 100);

interface Sale {
  items: {
    base: number; tax: number; type: 'iva' | 'inc'; rate: number; discount?: number; quantity?: number;
    /** El producto no tiene impuesto asignado: no guarda filas. */
    untaxed?: boolean;
  }[];
  shipping?: number;
  shipping_tax?: number;
  tip?: number;
  withheld?: number;
  credit?: boolean;
  state?: string;
}
/** 100.000 con IVA incluido. */
const SALE: Sale = { items: [{ base: 84033.61, tax: 15966.39, type: 'iva', rate: 0.19 }] };
const MIXED: Sale = {
  items: [
    { base: 40000, tax: 7600, type: 'iva', rate: 0.19 },
    { base: 20000, tax: 1600, type: 'inc', rate: 0.08 },
    { base: 10000, tax: 0, type: 'iva', rate: 0 },
  ],
  shipping: 11900, shipping_tax: 1900, tip: 5000,
};
/** Una promoción ya rebajó la primera línea: 10.000 sin impuesto. */
const PROMO: Sale = {
  items: [
    { base: 60000, tax: 9500, type: 'iva', rate: 0.19, discount: 10000 },
    { base: 20000, tax: 3800, type: 'iva', rate: 0.19 },
  ],
};

interface Charge { amount: number; method?: string; withheld?: number; state?: string }

function build(sold: Sale = SALE) {
  const add = (pick: (i: Sale['items'][number]) => number) =>
    sold.items.reduce((acc, item) => acc + cents(pick(item)), 0) / 100;
  const subtotal = add((i) => i.base);
  const discount = add((i) => i.discount ?? 0);
  const tax = add((i) => i.tax);
  const total =
    (cents(subtotal) - cents(discount) + cents(tax) + cents(sold.shipping) + cents(sold.tip)) / 100;
  let t: Record<string, Row[]> = {
    orders: [{
      id: ORDER, store_id: STORE, state: sold.state ?? 'finished', order_number: 'V-1',
      customer_id: CUSTOMER, payment_form: sold.credit ? '2' : '1', active_financial_split_id: null,
      currency: 'COP', subtotal_amount: subtotal, discount_amount: discount, tax_amount: tax,
      shipping_cost: sold.shipping ?? 0, shipping_tax_amount: sold.shipping_tax ?? 0,
      shipping_tax_type: sold.shipping_tax ? 'iva' : null, shipping_tax_rate: sold.shipping_tax ? 0.19 : null,
      tip_amount: sold.tip ?? 0, grand_total: total, total_paid: 0, remaining_balance: total,
      stores: { id: STORE, organization_id: ORG },
    }],
    order_items: sold.items.map((item, index) => ({
      id: 11 + index, order_id: ORDER, product_id: 7 + index, product_variant_id: null,
      product_name: `Producto ${index + 1}`, quantity: item.quantity ?? 1,
      unit_price: item.base / (item.quantity ?? 1), total_price: item.base,
      discount_amount: item.discount ?? 0, tax_amount_item: item.tax / (item.quantity ?? 1), weight: null, price_unit_quantity: 1,
      cancelled_at: null, refunded_amount: 0, refunded_qty: 0,
    })),
    order_item_taxes: sold.items.map((item, index) => ({
      id: 31 + index, order_item_id: 11 + index, tax_rate_id: 1, tax_name: item.type, tax_type: item.type,
      tax_rate: item.rate, tax_amount: item.tax, is_inclusive: false, is_compound: false,
    })).filter((_, index) => !sold.items[index].untaxed),
    withholding_calculations: sold.withheld
      ? [{
          id: 1, order_id: ORDER, role: 'suffered', withholding_type: 'retefuente', concept_code: 'RTE',
          withholding_rate: 0.025, base_amount: subtotal, withholding_amount: sold.withheld,
          concept: { code: 'RTE', withholding_type: 'retefuente' },
        }]
      : [],
  };
  const list = (name: string) => (t[name] ??= []);
  const view = (name: string, row: Row, args: any = {}): Row => {
    const pick = { ...(args?.include ?? {}), ...(args?.select ?? {}) };
    if (name === 'orders') {
      const of = (child: string) =>
        list(child)
          .filter((r) => r.order_id === row.id && matches(r, pick[child]?.where))
          .map((r) => view(child, r, pick[child]));
      return { ...row, order_items: of('order_items'), payments: of('payments'), refunds: of('refunds'),
        table_sessions: of('table_sessions') };
    }
    if (name === 'order_items') {
      return {
        ...row,
        order_item_taxes: list('order_item_taxes').filter((r) => r.order_item_id === row.id).map((r) => ({ ...r })),
      };
    }
    if (name === 'refunds') return { refund_items: [], ...row };
    if (name === 'payments') {
      const type = row.method ?? 'cash';
      return {
        ...row,
        orders: { ...list('orders')[0] },
        store_payment_method: {
          display_name: type,
          system_payment_method: {
            type, display_name: type, processing_mode: type === 'cash_on_delivery' ? 'ON_DELIVERY' : 'DIRECT',
          },
        },
      };
    }
    return { ...row };
  };
  const table = (name: string) => {
    const find = (where: any) => list(name).filter((row) => matches(row, where));
    const sort = (rows: Row[], orderBy: any) => {
      const [[key, way]] = Object.entries([orderBy ?? { id: 'asc' }].flat()[0] as Row);
      return [...rows].sort((a, b) => (a[key] > b[key] ? 1 : -1) * (way === 'desc' ? -1 : 1));
    };
    const one = async (args: any = {}) => {
      const rows = find(args.where);
      const [row] = args.orderBy ? sort(rows, args.orderBy) : rows;
      return row ? view(name, row, args) : null;
    };
    return {
      findMany: jest.fn(async (args: any = {}) =>
        sort(find(args.where), args.orderBy).map((row) => view(name, row, args))),
      findFirst: jest.fn(one),
      findUnique: jest.fn(one),
      count: jest.fn(async (args: any = {}) => find(args.where).length),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: name === 'refunds' ? 900 + list(name).length : list(name).length + 1,
          created_at: new Date(), attempt_count: 1, resolved_at: null,
          ...(name === 'refunds'
            ? {
                subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, withholding_reversed: 0,
                order_effect: null, order_discount_amount: 0, refund_transaction_id: null,
              }
            : {}),
          ...stored(data),
        };
        list(name).push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = find(where)[0];
        for (const [key, value] of Object.entries(stored(data))) if (value !== undefined) row[key] = value;
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = find(where);
        rows.forEach((row) => Object.assign(row, stored(data)));
        return { count: rows.length };
      }),
    };
  };
  let queue: Promise<unknown> = Promise.resolve();
  const tables: Record<string, any> = {};
  const prisma: any = new Proxy(
    {
      $queryRaw: jest.fn(async () => [{ id: 1, state: list('orders')[0].state }]),
      $executeRaw: jest.fn(async () => 1),
      $transaction: jest.fn((work: any) => {
        const turn = queue.then(async () => {
          const before = copyTables(t);
          try {
            return await work(prisma);
          } catch (error) {
            t = before;
            throw error;
          }
        });
        queue = turn.catch(() => undefined);
        return turn;
      }),
      withoutScope: () => prisma,
    } as Row,
    {
      get: (target, name: string) =>
        name in target || typeof name !== 'string' || name === 'then'
          ? target[name]
          : (tables[name] ??= table(name)),
    },
  );

  const autoEntry = new AutoEntryService(
    prisma,
    {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], source: 'default', origin: 'system' } : null),
      resolve: jest.fn(async ({ mapping_key }: any) =>
        CODES[mapping_key] ? { account_code: CODES[mapping_key] } : null),
    } as any,
    {} as any,
    { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any,
    { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
  );
  const post = (event: any) => {
    const lines = (event.lines as any[]).filter(Boolean);
    const side = (key: string) => lines.reduce((acc, line) => acc + cents(line[key]), 0);
    if (side('debit_amount') !== side('credit_amount')) throw new Error(`descuadrado: ${JSON.stringify(lines)}`);
    const found = list('accounting_entries').find(
      (e) => e.source_type === event.source_type && e.source_id === event.source_id,
    );
    if (found) return found;
    const entry = {
      id: list('accounting_entries').length + 1, organization_id: ORG, store_id: STORE, status: 'posted',
      source_type: event.source_type, source_id: event.source_id, description: event.description,
      total_credit: side('credit_amount') / 100,
      accounting_entry_lines: lines.map((line) => ({
        description: line.description, debit_amount: line.debit_amount, credit_amount: line.credit_amount,
        account: { code: line.account_code, accepts_entries: true },
      })),
    };
    list('accounting_entries').push(entry);
    return entry;
  };
  jest.spyOn(autoEntry, 'createAutoEntry').mockImplementation(async (event: any) => post(event) as any);
  jest.spyOn(autoEntry as any, 'resolveSaleRevenueLines').mockImplementation(async (p: any) => [
    { account_code: '413505', description: 'Ingreso por venta', debit_amount: 0, credit_amount: p.revenue_total ?? p.subtotal ?? p.amount },
  ]);

  const problems: Error[] = [];
  const delivery = new ManualRefundDeliveryService(
    prisma, autoEntry,
    { recordAttempt: jest.fn(async (_id: number, error: Error) => { problems.push(error); }), enqueueRetry: jest.fn() } as any,
    { isSubflowEnabled: async () => true } as any,
  );
  const listener = new AccountingEventsListener(
    autoEntry, {} as any, { isSubflowEnabled: async () => true } as any, {} as any,
    { recordFailure: jest.fn() } as any, delivery,
  );
  const heard: Promise<unknown>[] = [];
  const emitter: any = {
    emit: jest.fn((name: string, event: any) => {
      if (name === 'refund.completed') heard.push(listener.handleRefundCompleted(event));
      if (name === 'payment.received') heard.push(listener.handlePaymentReceived(event));
      if (name === 'payment.sale_corrected') heard.push(listener.handleBookedSaleCorrected(event));
      if (name === 'payment.voided') heard.push(listener.handlePaymentVoided(event));
      return true;
    }),
  };
  const settled = async () => {
    while (heard.length) await heard.shift();
    if (problems.length) throw problems[0];
  };

  const answer = { status: 'succeeded' };
  const processor = {
    refundPayment: jest.fn(async (_id: string, amount?: number) => ({
      success: answer.status === 'succeeded', status: answer.status, refundId: `re_${list('refunds').length}`,
      amount: amount ?? 0, gatewayResponse: { id: 're' },
    })),
  };
  const gateway = new PaymentGatewayService(prisma, {} as any, {} as any, undefined, undefined, emitter);
  gateway.registerProcessor('stripe', processor as any);
  gateway.registerProcessor('wompi', processor as any);
  const history = {
    record: jest.fn(async (_tx: unknown, event: any) => {
      const row = { id: 700 + list('order_events').length, ...event };
      list('order_events').push(row);
      return { id: row.id };
    }),
  };
  const wallet = { creditForRefund: jest.fn(async () => undefined) };
  const sessions = { assertSessionForSales: jest.fn(async () => undefined) };
  const flow = new RefundFlowService(
    prisma, emitter, new RefundCalculationService(prisma), {} as any, {} as any,
    sessions as any, { resolveSaleActor: jest.fn(async () => null) } as any,
    {} as any, {} as any, wallet as any, {} as any, gateway, delivery, undefined, undefined,
    { recomputeLineCache: jest.fn() } as any, history as any,
  );
  const cash_register: number[] = [];
  jest.spyOn(flow as any, 'recordRefundCashRegisterMovement')
    .mockImplementation(async (row: any) => { cash_register.push(row.amount); });
  jest.spyOn(flow as any, 'recordNonCashRefundMovements').mockResolvedValue(undefined);
  const methods = ['original_payment', 'cash', 'bank_transfer', 'store_credit'].map((value) => ({
    value, label: value, icon: 'x', available: true,
  }));
  const service = new ReturnedMoneyService(
    prisma, flow, { getAvailableMethods: jest.fn(async () => ({ methods })) } as any, sessions as any,
    history as any, delivery, emitter,
    {
      get: () => ({
        refundPayment: (id: string, dto: any) => gateway.refundPayment(id, dto.amount, dto.reason, dto.order_effect),
      }),
    } as any,
  );
  const webhook = new WebhookHandlerService(
    prisma, emitter, { runInStoreContext: (_s: number, work: any) => work() } as any,
    { recordGatewayVoid: (input: any) => flow.recordGatewayVoid(input) } as any, {} as any, {} as any, {} as any,
  );

  const order = () => list('orders')[0];
  const snapshot = () => view('orders', order());
  const invoice = () => {
    list('invoices').push({
      id: 50, order_id: ORDER, organization_id: ORG, store_id: STORE, status: 'accepted',
      invoice_type: 'sales_invoice', accounting_status: 'posted', total_amount: total - (sold.tip ?? 0),
      tax_amount: tax, created_at: new Date(2026, 0, 1), invoice_items: [], invoice_taxes: [],
    });
    const typed = (type: string) =>
      sold.items.filter((i) => i.type === type).reduce((acc, i) => acc + cents(i.tax), 0) / 100;
    post({
      source_type: 'invoice.validated', source_id: 50, description: 'Factura',
      lines: [
        { account_code: '130505', description: 'Accounts Receivable', debit_amount: total - (sold.tip ?? 0), credit_amount: 0 },
        { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: (cents(subtotal) - cents(discount)) / 100 },
        { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: typed('iva') + (sold.shipping_tax ?? 0) },
        { account_code: '243605', description: 'INC', debit_amount: 0, credit_amount: typed('inc') },
        { account_code: '414505', description: 'Flete', debit_amount: 0, credit_amount: (sold.shipping ?? 0) - (sold.shipping_tax ?? 0) },
      ].filter((line) => line.debit_amount || line.credit_amount),
    });
  };
  const pay = async (charge: Charge) => {
    const id = 100 + list('payments').length;
    const at = new Date(Date.now() + list('payments').length);
    list('payments').push({
      id, order_id: ORDER, state: charge.state ?? 'succeeded', amount: charge.amount,
      withheld_amount: charge.withheld ?? 0, transaction_id: `tx-${id}`,
      // Un cobro por una parte asienta su parte de la venta, como los de la caja.
      gateway_response:
        charge.amount < Number(order().grand_total) && ((charge.method ?? 'cash') === 'cash' || !list('refunds').length)
          ? { pos_reserved_payment: true }
          : {},
      currency: 'COP', store_payment_method_id: 1, method: charge.method ?? 'cash', created_at: at,
      paid_at: charge.state === 'pending' ? null : at,
    });
    if (charge.state === 'pending') return id;
    const row = order();
    if (sold.credit) {
      const [ar] = list('accounts_receivable');
      ar.paid_amount += charge.amount;
      ar.balance = (cents(ar.balance) - cents(charge.amount)) / 100;
      let left = cents(charge.amount);
      for (const fee of list('order_installments')) {
        const part = Math.min(left, cents(fee.remaining_balance));
        left -= part;
        fee.amount_paid += part / 100;
        fee.remaining_balance -= part / 100;
        fee.state = fee.remaining_balance === 0 ? 'paid' : fee.amount_paid > 0 ? 'partial' : 'pending';
      }
      row.total_paid += charge.amount;
      row.remaining_balance = (cents(row.remaining_balance) - cents(charge.amount)) / 100;
    } else {
      const paid = getPaidTowardSale(snapshot() as any).toNumber();
      row.total_paid = paid;
      row.remaining_balance = Math.max(cents(row.grand_total) - cents(paid), 0) / 100;
    }
    if (charge.withheld) {
      // La caja asienta la venta bruta y la retención que descontó el cliente.
      post({
        source_type: 'payment.received', source_id: id, description: `Venta POS #${id}`,
        lines: [
          { account_code: '110505', debit_amount: charge.amount, credit_amount: 0 },
          { account_code: '135515', debit_amount: charge.withheld, credit_amount: 0 },
          { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: subtotal },
          { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: tax },
        ],
      });
      return id;
    }
    await (webhook as any).emitPaymentReceivedAccounting(id);
    await settled();
    return id;
  };
  if (sold.credit) {
    const due_date = new Date(Date.now() + 86_400_000);
    list('accounts_receivable').push({
      id: 1, store_id: STORE, source_type: 'credit_sale', source_id: ORDER, original_amount: total,
      paid_amount: 0, balance: total, cancelled_amount: 0, status: 'open', due_date, created_at: new Date(2026, 0, 1),
      ar_payments: [],
    });
    [1, 2].forEach((installment_number) =>
      list('order_installments').push({
        id: installment_number, order_id: ORDER, installment_number, amount: total / 2, capital_amount: total / 2,
        amount_paid: 0, remaining_balance: total / 2, state: 'pending', due_date,
      }));
    post({
      source_type: 'credit_sale.created', source_id: ORDER, description: 'Venta a crédito #1',
      lines: [
        { account_code: '130505', description: 'CxC venta a crédito', debit_amount: total, credit_amount: 0 },
        { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: subtotal },
        { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: tax },
      ],
    });
  }

  /** QUI-1440 — el servicio real de órdenes, con el inventario simulado. */
  const stock = {
    getDefaultLocationForProduct: async () => 1, updateStock: jest.fn(async () => ({})),
    releaseReservationQuantity: jest.fn(async () => 0),
  };
  const commit = { commitOrderDelivery: jest.fn(async () => ({ totalCost: 0 })) };
  /** Mientras se cobra, la orden avisa de verdad a su mesa; el anticipo de la atención ya está en cero. */
  let charging = false;
  const whileCharging = (name: string | undefined): unknown => {
    if (!charging) return null;
    if (name === 'TableSessionsService') return tableService();
    return name === 'ServiceSessionsService'
      ? {
          previewHeldDepositOnCharge: async () => ({ applicable: 0 }),
          applyHeldDepositOnCharge: async () => ({ applied: 0 }),
        }
      : null;
  };
  const sales = new OrderFlowService(
    prisma, { ...emitter, emitAsync: jest.fn(async () => []) },
    { getSettings: async () => ({ invoicing: { pos: { auto_emit: true } } }) } as any,
    sessions as any, {} as any, stock as any,
    { computeEta: () => ({ readyAt: null, deliveredAt: null }) } as any, commit as any,
    { logCustom: jest.fn() } as any, {} as any, undefined,
    { get: (token: any) => (token?.name === 'ReturnedMoneyService' ? service : whileCharging(token?.name)) } as any,
    undefined, undefined, undefined, history as any,
  );
  jest.spyOn(sales, 'getOrder').mockImplementation(async () => snapshot() as any);
  const asStaff = <T>(work: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { user_id: USER.id, store_id: STORE, organization_id: ORG, is_super_admin: false, is_owner: true },
      work,
    );
  const TABLE = 77;
  const ATTENTION = 30;
  /** «Cerrar mesa» de verdad: solo se simulan sus avisos y la vista que devuelve. */
  const tableService = () => {
    const none = {} as any;
    return new TableSessionsService(
      prisma, none, { getSettings: async () => ({}) } as any, none, { push: jest.fn() } as any, { emit: jest.fn() } as any,
      none, none, { emitOpenDeliveryTicketsOfOrder: jest.fn(async () => undefined) } as any, none, sales, none, none, none,
    );
  };
  const closeTable = async () => {
    const tables_service = tableService();
    jest.spyOn(tables_service, 'findOne').mockResolvedValue({ id: TABLE } as any);
    jest.spyOn(tables_service as any, 'emitSessionClosed').mockImplementation(() => undefined);
    await asStaff(() => tables_service.closeSession(TABLE));
  };
  /** «Cerrar» la atención de una estación, de verdad. */
  const closeAttention = async () => {
    const none = {} as any;
    const attentions = new ServiceSessionsService(
      prisma, none, none, none, none, none, none, none, none, none, none, none, none, sales, { emit: jest.fn() } as any,
      none, none, none,
    );
    jest.spyOn(attentions, 'findOne').mockResolvedValue({
      id: ATTENTION, status: 'open', order_id: ORDER, booking_id: null, rental_order_id: null, deposit: null,
    } as any);
    for (const step of ['addRentalLine', 'ensureChargeBudget', 'writeProgress', 'emit']) {
      jest.spyOn(attentions as any, step).mockResolvedValue(undefined);
    }
    await asStaff(() => attentions.transition(ATTENTION, { action: 'close' } as any));
  };
  /** «Cobrar» desde el detalle, de verdad (`payOrder`). Su asiento tiene pruebas propias. */
  const charge = async () => {
    if (!list('store_payment_methods').length) {
      list('store_payment_methods').push({
        id: 1, system_payment_method: { type: 'cash', display_name: 'Efectivo', processing_mode: 'DIRECT' },
      });
    }
    jest.spyOn(sales as any, 'emitLegPaymentReceivedEvents').mockResolvedValue(undefined);
    charging = true;
    try {
      return await asStaff(() =>
        sales.payOrder(ORDER, { store_payment_method_id: 1, payment_type: PaymentType.DIRECT } as any));
    } finally {
      charging = false;
    }
  };

  return {
    prisma, total, order, invoice, pay, problems, service, flow, gateway, processor, emitter, answer, wallet, sessions, cash_register, autoEntry, settled,
    calculation: new RefundCalculationService(prisma),
    rows: (name: string) => list(name),
    snapshot,
    /** Lo que la factura toma como cobrado y como saldo. */
    toInvoice: () => {
      const { settled, remaining } = computeOrderUnpaidBalance({
        grand_total: order().grand_total,
        payments: list('payments').map((row) => ({
          state: row.state, amount: row.amount,
          refunds: list('refunds').filter((r) => r.payment_id === row.id && r.state === 'completed'),
        })),
      } as any);
      return { settled: settled.toNumber(), remaining: remaining.toNumber() };
    },
    /** La pasarela repite un aviso de ese pago. */
    notice: (id: string, status: string) => (webhook as any).updatePaymentStatus(id, status, { id }),
    /** `cancelOrder` real, con el reembolso y la pasarela de este arnés. */
    cancel: async () => {
      const cancelling = new OrderFlowService(
        prisma, { ...emitter, emitAsync: jest.fn(async () => []) }, {} as any, {} as any, {} as any,
        { releaseReservationsByReference: jest.fn(async () => undefined) } as any,
        {} as any, {} as any, { logCustom: jest.fn() } as any, undefined as any,
      );
      (cancelling as any).refundFlowService = flow;
      jest.spyOn(cancelling, 'getOrder').mockImplementation(async () => snapshot() as any);
      await cancelling.cancelOrder(ORDER, { reason: 'Ya no lo quiere' } as any);
    },
    /** QUI-1440 — cancelar un producto entregado, con la devolución real del sobrante. */
    cancelDelivered: async (item: number, surplus?: { method: 'cash' | 'store_credit'; amount: number }) => {
      const view: any = await asStaff(() =>
        sales.cancelDeliveredOrderItem(ORDER, item, 'No le gustó', 'restock', { surplus }),
      );
      await settled();
      return view;
    },
    commit, closeTable, closeAttention, charge,
    /** «Entregar» la orden enviada. */
    deliver: () => asStaff(() => sales.deliverOrder(ORDER, {} as any)),
    /** Lo que hace la tarea de cierres pendientes con esta orden. */
    sweep: () => asStaff(() => sales.resumeFinishPendingAfterPayment(ORDER)),
    refund: async (amount: number, order_effect: Effect | undefined, extra: Row = {}) => {
      const result = await service.refund(
        ORDER, { amount, order_effect, refund_method: 'original_payment', reason: 'Cortesía', ...extra } as any, USER,
      );
      await settled();
      return result;
    },
    mark: async (id = 900) => {
      const result = await service.markAsDiscount(ORDER, id, 'Se lo perdoné', USER.id);
      await settled();
      return result;
    },
    /** Lo que ve la persona en el pedido. */
    seen: () => ({
      total: Number(order().grand_total),
      paid: getPaidTowardSale(snapshot() as any).toNumber(),
      owed: getUnpaidBalanceForFinish(snapshot() as any),
    }),
    balance: () => {
      const out: Record<string, number> = {};
      for (const entry of list('accounting_entries')) {
        for (const line of entry.accounting_entry_lines) {
          const name = GROUP[line.account.code] ?? line.account.code;
          out[name] = (out[name] ?? 0) + cents(line.debit_amount) - cents(line.credit_amount);
        }
      }
      return Object.fromEntries(
        Object.entries(out).filter(([, value]) => value !== 0).map(([key, value]) => [key, value / 100]),
      );
    },
    /** El pedido suma: base − descuento + impuesto + envío + propina = total, por partes y por líneas. */
    adds: () => {
      const row = order();
      const lines = list('order_items').reduce(
        (acc, line) => acc + cents(line.total_price) - cents(line.discount_amount), 0,
      ) + list('order_item_taxes').reduce((acc, line) => acc + cents(line.tax_amount), 0);
      const extras = cents(row.shipping_cost) + cents(row.tip_amount);
      expect(lines + extras).toBe(cents(row.grand_total));
      expect(
        cents(row.subtotal_amount) - cents(row.discount_amount) + cents(row.tax_amount) + extras,
      ).toBe(cents(row.grand_total));
      for (const line of list('order_items')) {
        const taxes = list('order_item_taxes').filter((r) => r.order_item_id === line.id);
        expect(taxes.reduce((acc, r) => acc + cents(r.tax_amount), 0)).toBe(cents(line.tax_amount_item));
      }
    },
  };
}
type Harness = ReturnType<typeof build>;

/** Contabilidad dice lo mismo que el pedido pagado del todo. */
const booksMatchOrder = (h: Harness, tax_cents = 0) => {
  const row = h.order();
  const books = h.balance();
  expect(books.cartera ?? 0).toBe(0);
  const booked_tax = -cents(books.iva ?? 0) - cents(books.inc ?? 0);
  expect(Math.abs(booked_tax - cents(row.tax_amount) - cents(row.shipping_tax_amount))).toBeLessThanOrEqual(tax_cents);
  expect(-(books.propina ?? 0)).toBeCloseTo(Number(row.tip_amount), 2);
  expect((books.dinero ?? 0) + (books.retencion ?? 0)).toBeCloseTo(Number(row.grand_total), 2);
};

describe('QUI-1397 — devolver dinero sin que vuelva el producto', () => {
  describe('100.000 pagados, se devuelven 20.000', () => {
    it.each(['cash', 'bank_transfer', 'card', 'stripe'])('«lo sigue debiendo» (%s): debe 20.000 y al pagarlos queda al día', async (method) => {
      const h = build();
      await h.pay({ amount: 100000, method });
      const once = h.balance();
      await h.refund(20000, 'owed');
      expect(h.seen()).toEqual({ total: 100000, paid: 80000, owed: 20000 });
      expect(h.order().remaining_balance).toBe(20000);
      expect(h.balance().dinero).toBe(80000);
      await h.pay({ amount: 20000, method });
      expect(h.seen()).toEqual({ total: 100000, paid: 100000, owed: 0 });
      expect(h.balance()).toEqual(once);
      h.adds();
    });

    it.each(['cash', 'bank_transfer', 'card', 'stripe'])('«como descuento» (%s): no debe nada, vale 80.000 y se puede terminar', async (method) => {
      const h = build();
      await h.pay({ amount: 100000, method });
      await h.refund(20000, 'discount');
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
      expect(h.order()).toMatchObject({ state: 'finished', remaining_balance: 0, tax_amount: 12773.11 });
      expect(h.balance()).toEqual({ dinero: 80000, venta: -67226.89, iva: -12773.11 });
      h.adds();
      booksMatchOrder(h);
    });

    it('la caja registra una sola salida, y la pasarela también', async () => {
      const cash = build();
      await cash.pay({ amount: 100000 });
      await cash.refund(20000, 'discount');
      expect(cash.cash_register).toEqual([20000]);
      const card = build();
      await card.pay({ amount: 100000, method: 'stripe' });
      await card.refund(20000, 'discount');
      expect(card.cash_register).toEqual([]);
      expect(card.processor.refundPayment).toHaveBeenCalledTimes(1);
    });

    it('a la billetera entra lo devuelto', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'discount', { refund_method: 'store_credit' });
      expect(h.wallet.creditForRefund).toHaveBeenCalledWith(CUSTOMER, 20000, expect.anything());
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
    });

    describe('pago con datáfono, por «Pago original»', () => {
      const entryOf = (h: Harness, id: number) =>
        h.rows('accounting_entries').find((e) => e.source_type === 'refund.completed' && e.source_id === id)!
          .accounting_entry_lines.filter((line: any) => line.credit_amount > 0)
          .map((line: any) => [line.account.code, line.credit_amount]);
      const nonCash = (h: Harness) =>
        (h.flow as any).recordNonCashRefundMovements.mock.calls.flatMap(([row]: any) => row.tramos);

      it.each([
        ['una parte, como descuento', 20000, 'discount'],
        ['una parte, lo sigue debiendo', 20000, 'owed'],
        ['todo, como descuento', 100000, 'discount'],
      ] as [string, number, Effect][])('%s: sale por el datáfono y no suma saldo a favor', async (_name, amount, effect) => {
        const h = build();
        await h.pay({ amount: 100000, method: 'voucher' });
        const result: any = await h.refund(amount, effect);
        expect(h.wallet.creditForRefund).not.toHaveBeenCalled();
        expect(result.wallet_credited).toBeUndefined();
        expect(h.rows('refunds')[0]).toMatchObject({
          state: 'completed', refund_method: 'original_payment', payment_id: 100, amount,
        });
        expect(nonCash(h)).toEqual([{ payment_id: 100, amount, method: 'voucher' }]);
        expect(h.cash_register).toEqual([]);
        // El mismo canal y la misma cuenta que «Procesar Reembolso» de ese pago.
        expect(h.emitter.emit).toHaveBeenCalledWith('refund.completed', expect.objectContaining({
          amount, refund_method: 'original_payment', effective_channel: 'store_credit',
        }));
        expect(entryOf(h, 900)).toEqual([['280505', amount]]);
      });

      it('«Procesar Reembolso» → «Una parte»: igual, sale por el datáfono y no suma saldo a favor', async () => {
        const h = build();
        await h.pay({ amount: 100000, method: 'voucher' });
        const decisions = new ReturnDecisionService(
          h.prisma, h.flow, h.service,
          ...([{}, {}, {}, {}, {}, {}, {}, h.emitter] as unknown as [any, any, any, any, any, any, any, any]),
        ) as any;
        // Registrar los productos no mueve dinero: aquí solo importa lo que sale.
        jest.spyOn(decisions, 'record').mockResolvedValue(1);
        jest.spyOn(decisions, 'isRecorded').mockResolvedValue(false);
        jest.spyOn(decisions, 'linkPartialRefund').mockResolvedValue(undefined);
        const result = jest.spyOn(decisions, 'result').mockResolvedValue({});
        await decisions.decide(ORDER, {
          request_key: 'k', reason: 'Llegó dañado',
          lines: [{ order_item_id: 11, quantity: 1, decision: 'partial_refund', inventory_action: 'no_return' }],
          partial: { amount: 5000, order_effect: 'discount', refund_method: 'original_payment' },
        }, USER);
        await h.settled();
        expect(result).toHaveBeenCalledWith(ORDER, expect.anything(), false, null);
        expect(h.rows('refunds')).toEqual([
          expect.objectContaining({ state: 'completed', amount: 5000, refund_method: 'original_payment' }),
        ]);
        expect(nonCash(h)).toEqual([{ payment_id: 100, amount: 5000, method: 'voucher' }]);
        expect(h.wallet.creditForRefund).not.toHaveBeenCalled();
      });

      it('sin cliente: no queda anotada como saldo a favor de nadie', async () => {
        const h = build();
        h.order().customer_id = null;
        await h.pay({ amount: 100000, method: 'voucher' });
        await h.refund(20000, 'discount');
        expect(h.wallet.creditForRefund).not.toHaveBeenCalled();
        expect(h.rows('refunds')[0]).toMatchObject({ state: 'completed', refund_method: 'original_payment' });
      });

      it('«Saldo a favor» elegido a propósito sí lo suma, una vez', async () => {
        const h = build();
        await h.pay({ amount: 100000, method: 'voucher' });
        await h.refund(20000, 'discount', { refund_method: 'store_credit' });
        expect(h.wallet.creditForRefund).toHaveBeenCalledTimes(1);
        expect(h.rows('refunds')[0].refund_method).toBe('store_credit');
      });

      it('venta mixta: cada parte vuelve por su medio, sin duplicar', async () => {
        const h = build();
        await h.pay({ amount: 30000 });
        await h.pay({ amount: 40000, method: 'voucher' });
        await h.pay({ amount: 30000, method: 'wallet' });
        await h.refund(10000, 'discount', { payment_id: 101 });
        expect(h.wallet.creditForRefund).not.toHaveBeenCalled();
        await h.refund(5000, 'discount', { payment_id: 100 });
        await h.refund(7000, 'discount', { payment_id: 102 });
        expect(h.cash_register).toEqual([5000]);
        expect(nonCash(h)).toEqual([
          { payment_id: 101, amount: 10000, method: 'voucher' },
          { payment_id: 102, amount: 7000, method: 'wallet' },
        ]);
        expect(h.wallet.creditForRefund).toHaveBeenCalledTimes(1);
        expect(h.wallet.creditForRefund).toHaveBeenCalledWith(CUSTOMER, 7000, expect.anything());
        expect(h.rows('refunds').map((row) => row.refund_method)).toEqual([
          'original_payment', 'cash', 'store_credit',
        ]);
      });
    });

    it('«Pago original» de un pago con billetera vuelve al saldo una sola vez', async () => {
      const h = build();
      await h.pay({ amount: 100000, method: 'wallet' });
      await h.refund(20000, 'discount');
      expect(h.wallet.creditForRefund).toHaveBeenCalledTimes(1);
      expect(h.wallet.creditForRefund).toHaveBeenCalledWith(CUSTOMER, 20000, expect.anything());
    });

    it.each([['cash', 'cash'], ['cash_on_delivery', 'cash'], ['bank_transfer', 'bank_transfer'], ['card', 'gateway']])(
      '«Pago original» en %s sigue saliendo por %s, sin saldo a favor', async (method, saved) => {
        const h = build();
        await h.pay({ amount: 100000, method });
        await h.refund(20000, 'discount');
        expect(h.rows('refunds')[0]).toMatchObject({ state: 'completed', refund_method: saved });
        expect(h.sessions.assertSessionForSales).toHaveBeenCalledTimes(saved === 'cash' ? 2 : 0);
        expect(h.wallet.creditForRefund).not.toHaveBeenCalled();
      });

    it('los reportes no la cuentan también como devolución de productos', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'discount');
      expect(h.rows('refunds')[0]).toMatchObject({
        state: 'completed', amount: 20000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
        order_effect: 'discount', order_discount_amount: 20000,
      });
    });

    it('queda quién, cuándo y por qué, en la devolución y en el historial', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'discount');
      expect(h.rows('refunds')[0]).toMatchObject({
        order_effect_reason: 'Cortesía', order_effect_by_user_id: USER.id, order_effect_at: expect.any(Date),
      });
      expect(h.rows('order_events').find((e) => e.type === 'refund_discounted')).toMatchObject({
        amount: '20000', actorUserId: USER.id, payload: { refund_id: 900, reason: 'Cortesía' },
      });
    });
  });

  it('una integración que no elige conserva lo de hoy: queda debiendo', async () => {
    const h = build();
    await h.pay({ amount: 100000, method: 'stripe' });
    await h.gateway.refundPayment('tx-100', 20000, 'Integración');
    await h.settled();
    expect(h.seen()).toEqual({ total: 100000, paid: 80000, owed: 20000 });
    expect(h.rows('refunds')[0].order_effect).toBeNull();
  });

  it('antes de confirmar se ven el total, lo pagado y el saldo de las dos opciones', async () => {
    const h = build();
    await h.pay({ amount: 100000 });
    expect(await h.service.preview(ORDER, { amount: 20000 })).toMatchObject({
      now: { total: 100000, paid: 100000, balance: 0 },
      owed: { total: 100000, paid: 80000, balance: 20000 },
      discount: { total: 80000, paid: 80000, balance: 0 },
      discount_blocked_reason: null, discount_closes_order: false,
    });
    expect(h.rows('refunds')).toHaveLength(0);
  });

  it.each([
    ['dos impuestos, exento, envío y propina', MIXED, 15000.01],
    ['promoción', PROMO, 12345.67],
    ['un centavo', SALE, 0.01],
    ['casi todo', SALE, 99999.99],
  ])('descuento con %s: el pedido suma y contabilidad dice lo mismo', async (_name, sold, amount) => {
    for (const invoiced of [false, true]) {
      const h = build(sold);
      if (invoiced) h.invoice();
      await h.pay({ amount: h.total, method: 'stripe' });
      await h.refund(amount, 'discount');
      expect(h.seen().owed).toBe(0);
      expect(cents(h.seen().total)).toBe(cents(h.total) - cents(amount));
      expect(h.order()).toMatchObject({ shipping_cost: sold.shipping ?? 0, tip_amount: sold.tip ?? 0 });
      h.adds();
      booksMatchOrder(h);
    }
  });

  describe('devolver unidades antes y después de un descuento', () => {
    /** El cliente devuelve unidades del producto: lo que calcula el sistema y queda guardado. */
    const giveBack = async (h: Harness, quantity: number) => {
      const result = await h.calculation.calculate({
        order_id: ORDER, include_shipping: false, include_pending_states: true,
        items: [{ order_item_id: 11, quantity, inventory_action: 'no_return' }],
      });
      const [item] = result.items;
      h.rows('refunds').push({
        id: 900 + h.rows('refunds').length, order_id: ORDER, payment_id: 100, state: 'completed',
        amount: result.total_refund, subtotal_refund: result.subtotal_refund, tax_refund: result.tax_refund,
        shipping_refund: 0, withholding_reversed: 0, order_effect: null, order_discount_amount: 0,
        refund_method: 'cash', gateway_response: null, created_at: new Date(), processed_at: new Date(),
        refund_items: [{ order_item_id: 11, quantity, refund_amount: item.refund_amount }],
      });
      const line = h.rows('order_items')[0];
      line.refunded_amount = (cents(line.refunded_amount) + cents(item.refund_amount)) / 100;
      line.refunded_qty += quantity;
      return result.total_refund;
    };
    const sale = (quantity: number, taxed = false): Sale => ({
      items: [taxed
        ? { base: 100000, tax: 19000, type: 'iva', rate: 0.19, quantity }
        : { base: 100000, tax: 0, type: 'iva', rate: 0, quantity, untaxed: true }],
    });

    it.each([
      ['2 unidades, vuelve 1 y después la otra', 2, 1, [1], [30000]],
      ['3 unidades, vuelve 1 y después las otras 2', 3, 1, [2], [46666.67]],
      ['3 unidades de a una: las que quedan valen lo mismo', 3, 1, [1, 1], [23333.34, 23333.33]],
      ['4 unidades, vuelven 3 y después la otra', 4, 3, [1], [5000]],
      ['2 unidades, el descuento va primero', 2, 0, [2], [80000]],
    ])('sin impuesto, %s', async (_name, quantity, first, later, expected) => {
      const h = build(sale(quantity));
      await h.pay({ amount: 100000 });
      if (first) await giveBack(h, first);
      await h.refund(20000, 'discount');
      const got: number[] = [];
      for (const units of later) got.push(await giveBack(h, units));
      expect(got).toEqual(expected);
      expect(h.rows('refunds').reduce((sum, row) => sum + cents(row.amount), 0)).toBe(cents(100000));
    });

    it('un descuento grande no deja en cero la siguiente unidad, con impuesto o sin él', async () => {
      for (const taxed of [false, true]) {
        const h = build(sale(10, taxed));
        await h.pay({ amount: h.total });
        await giveBack(h, 5);
        const left = h.total / 2 - 40000;
        await h.refund(40000, 'discount');
        for (let unit = 0; unit < 5; unit += 1) {
          expect(Math.abs((await giveBack(h, 1)) - left / 5)).toBeLessThanOrEqual(0.05);
        }
        const out = h.rows('refunds').reduce((sum, row) => sum + cents(row.amount), 0);
        expect(out).toBeLessThanOrEqual(cents(h.total));
        expect(cents(h.total) - out).toBeLessThanOrEqual(5);
      }
    });
  });

  it('si el saldo no entra a la billetera, la respuesta lo dice', async () => {
    const h = build();
    await h.pay({ amount: 100000 });
    h.wallet.creditForRefund.mockRejectedValueOnce(new Error('billetera inactiva'));
    expect(await h.refund(20000, 'owed', { refund_method: 'store_credit' })).toMatchObject({
      state: 'completed', wallet_credited: false,
    });
    expect(await h.refund(20000, 'owed', { refund_method: 'store_credit' })).not.toHaveProperty('wallet_credited');
  });

  it('en efectivo también se dice si el descuento ya no cabía al cerrar', async () => {
    const h = build({ ...SALE, shipping: 30000 });
    await h.pay({ amount: 130000 });
    const resolve = h.flow.manuallyResolveRefund.bind(h.flow);
    jest.spyOn(h.flow, 'manuallyResolveRefund').mockImplementationOnce(((...args: Parameters<typeof resolve>) => {
      h.rows('order_items')[0].refunded_amount = 90000;
      return resolve(...args);
    }) as never);
    expect(await h.refund(20000, 'discount')).toMatchObject({ state: 'completed', left_owed: true });
    expect(h.seen()).toEqual({ total: 130000, paid: 110000, owed: 20000 });
  });

  it('una parte pagada: el descuento baja el total y el cliente debe solo lo que faltaba', async () => {
    for (const effect of ['owed', 'discount'] as const) {
      const h = build();
      await h.pay({ amount: 60000 });
      await h.refund(20000, effect);
      expect(h.seen()).toEqual(
        effect === 'owed'
          ? { total: 100000, paid: 40000, owed: 60000 }
          : { total: 80000, paid: 40000, owed: 40000 },
      );
      expect(h.order().remaining_balance).toBe(effect === 'owed' ? 60000 : 40000);
      await h.pay({ amount: effect === 'owed' ? 60000 : 40000 });
      expect(h.seen().owed).toBe(0);
      h.adds();
      // El primer cobro no guardó su porción: base e IVA pueden diferir en 1 centavo de redondeo.
      booksMatchOrder(h, 1);
    }
  });

  it('varios medios: se devuelve de uno y no más de lo que tiene', async () => {
    const h = build();
    await h.pay({ amount: 30000 });
    await h.pay({ amount: 70000, method: 'stripe' });
    await expect(h.refund(40000, 'discount', { payment_id: 100 })).rejects.toThrow('supera lo que queda');
    await h.refund(30000, 'discount', { payment_id: 100 });
    await h.refund(10000, 'owed', { payment_id: 101 });
    expect(h.seen()).toEqual({ total: 70000, paid: 60000, owed: 10000 });
    await h.pay({ amount: 10000 });
    booksMatchOrder(h);
  });

  it.each(['cash', 'stripe'])('un pago devuelto entero (%s) no impide devolver el otro, y su deuda se puede perdonar', async (method) => {
    const h = build();
    await h.pay({ amount: 40000, method });
    await h.pay({ amount: 60000, method });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.refund(40000, 'owed', { payment_id: 100 });
    expect(h.order().state).toBe('finished');
    const { payments, debts } = await h.service.getOptions(ORDER);
    expect(payments.map((row) => [row.id, row.available])).toEqual([[101, 60000]]);
    expect(debts).toEqual([{ refund_id: 900, amount: 40000, blocked_reason: null }]);
    await h.refund(10000, 'discount', { payment_id: 101 });
    expect(h.seen()).toEqual({ total: 90000, paid: 50000, owed: 40000 });
    await h.mark();
    expect(h.seen()).toEqual({ total: 50000, paid: 50000, owed: 0 });
    h.adds();
    booksMatchOrder(h, 1);
  });

  it('todos los pagos devueltos a mano y «lo sigue debiendo»: el pedido sigue abierto y se cobra otra vez', async () => {
    const h = build();
    await h.pay({ amount: 40000 });
    await h.pay({ amount: 60000 });
    await h.refund(40000, 'owed', { payment_id: 100 });
    await h.refund(60000, 'owed', { payment_id: 101 });
    expect(h.order().state).toBe('finished');
    expect(h.seen()).toEqual({ total: 100000, paid: 0, owed: 100000 });
    await h.pay({ amount: 100000 });
    booksMatchOrder(h, 1);
  });

  it('con factura pagada en parte: lo perdonado no se saca otra vez de la cartera al cerrar la venta', async () => {
    const h = build();
    h.invoice();
    await h.pay({ amount: 60000, method: 'stripe' });
    await h.refund(20000, 'owed');
    await h.mark();
    expect(h.balance().cartera).toBe(40000);
    await h.gateway.refundPayment('tx-100', 40000, 'Integración');
    await h.settled();
    expect(h.order().state).toBe('refunded');
    // Los 40.000 que nunca entraron siguen en cartera, como sin el descuento.
    expect(h.balance().dinero).toBeUndefined();
    expect(h.balance().cartera).toBe(40000);
  });

  describe('otro pago después de un descuento, con propina o envío', () => {
    const TIP: Sale = { ...SALE, tip: 10000 };
    const SHIPPING: Sale = { ...SALE, shipping: 11900, shipping_tax: 1900 };

    /** Centavos en que los libros se apartan del pedido ya pagado, en cada cuenta. */
    const booksOff = (h: Harness) => {
      const row = h.order();
      const books = h.balance();
      const taxed = (type: string) => h.rows('order_item_taxes')
        .filter((tax) => tax.tax_type === type).reduce((sum, tax) => sum + cents(tax.tax_amount), 0);
      const shipping_tax = cents(row.shipping_tax_amount);
      const expected: Record<string, number> = {
        dinero: cents(row.grand_total), cartera: 0, propina: -cents(row.tip_amount),
        envio: shipping_tax - cents(row.shipping_cost), iva: -taxed('iva') - shipping_tax, inc: -taxed('inc'),
      };
      const off = Object.entries(expected).map(([name, value]) => [name, cents(books[name] ?? 0) - value] as const);
      return Object.fromEntries(off.filter(([, value]) => value !== 0));
    };
    const worst = (off: Record<string, number>) => Math.max(0, ...Object.values(off).map(Math.abs));
    /** A crédito manda el saldo guardado. */
    const owedBy = (h: Harness): number =>
      h.order().payment_form === '2' ? h.order().remaining_balance : h.seen().owed;
    const payRest = async (h: Harness) => {
      const owed = owedBy(h);
      if (owed > 0) await h.pay({ amount: owed });
    };

    it.each([
      ['propina', TIP], ['envío', SHIPPING], ['impuestos mezclados, envío y propina', MIXED],
    ])('abona, se devuelve una parte como descuento y paga el resto: %s', async (_name, sold) => {
      for (const invoiced of [false, true]) {
        const h = build(sold);
        if (invoiced) h.invoice();
        await h.pay({ amount: 60000 });
        await h.refund(20000, 'discount');
        await payRest(h);
        h.adds();
        expect(worst(booksOff(h))).toBeLessThanOrEqual(1);
      }
    });

    it('una parte queda debiendo, otra como descuento y paga lo que debe', async () => {
      const h = build(TIP);
      await h.pay({ amount: h.total });
      await h.refund(30000, 'owed');
      await h.refund(20000, 'discount');
      await h.pay({ amount: 30000 });
      expect(worst(booksOff(h))).toBeLessThanOrEqual(1);
    });

    it('la que quedó debiendo se deja después como descuento y paga el resto', async () => {
      const h = build(TIP);
      await h.pay({ amount: 60000 });
      await h.refund(20000, 'owed');
      await h.mark();
      await payRest(h);
      expect(worst(booksOff(h))).toBeLessThanOrEqual(1);
    });

    it('con factura, todo el abono vuelve como descuento: no queda cartera ni propina de más', async () => {
      const h = build(MIXED);
      h.invoice();
      await h.pay({ amount: 40421.2 });
      await h.refund(40421.2, 'discount');
      await payRest(h);
      expect(booksOff(h)).toEqual({});
    });

    it('una vieja sin desglose que se deja como descuento tampoco mueve la propina', async () => {
      const h = build(TIP);
      await h.pay({ amount: 60000 });
      await h.refund(20000, 'owed');
      delete h.rows('refunds')[0].gateway_response.returned_charge;
      h.rows('refunds')[0].order_effect = 'owed';
      await h.mark();
      await payRest(h);
      expect(worst(booksOff(h))).toBeLessThanOrEqual(1);
    });

    it('secuencias al azar de pagar, devolver y perdonar: los libros terminan como el pedido', async () => {
      let seed = 1397;
      const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
      const between = (max: number) => Math.max(1, Math.round(random() * cents(max))) / 100;
      const sales: Sale[] = [
        TIP, SHIPPING, MIXED, { ...PROMO, tip: 7000, shipping: 11900, shipping_tax: 1900 }, SALE, { ...SALE, credit: true },
      ];
      const failed: string[] = [];
      for (let run = 0; run < 240; run++) {
        const h = build(sales[run % 6]);
        const steps: string[] = [];
        jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
        if (run % 12 >= 6 && !h.order().payment_form.startsWith('2')) { h.invoice(); steps.push('factura'); }
        for (let step = 0; step < 6; step++) {
          const owed = owedBy(h);
          const { paid } = h.seen();
          jest.setSystemTime(Date.now() + 1000);
          const kind = random();
          try {
            if (owed > 0 && (paid === 0 || kind < 0.4)) {
              const amount = random() < 0.4 ? owed : between(owed);
              steps.push(`paga ${amount}`);
              await h.pay({ amount });
            } else if (kind < 0.85) {
              const { payments } = await h.service.getOptions(ORDER);
              const from = payments[Math.floor(random() * payments.length)];
              if (!from) continue;
              const amount = random() < 0.2 ? from.available : between(from.available);
              const effect: Effect = random() < 0.5 ? 'owed' : 'discount';
              steps.push(`devuelve ${amount} ${effect}`);
              await h.refund(amount, effect, { payment_id: from.id });
            } else {
              const debt = (await h.service.getOptions(ORDER)).debts.find((row) => !row.blocked_reason);
              if (!debt) continue;
              steps.push(`perdona ${debt.amount}`);
              await h.mark(debt.refund_id);
            }
          } catch (error: any) {
            if (!error.errorCode) throw new Error(`${steps.join(' · ')}: ${error.stack}`);
            steps.push('(rechazado)');
          }
          if (h.order().state === 'refunded') break;
        }
        if (h.order().state === 'refunded') continue;
        jest.setSystemTime(Date.now() + 1000);
        await payRest(h);
        h.adds();
        const off = booksOff(h);
        if (worst(off) > 5) failed.push(`#${run} ${steps.join(' · ')} → ${JSON.stringify(off)}`);
      }
      jest.useRealTimers();
      expect(failed).toEqual([]);
    });
  });

  it('dos devoluciones seguidas, una de cada una, en cualquier orden', async () => {
    for (const effects of [['owed', 'discount'], ['discount', 'owed'], ['discount', 'discount']] as Effect[][]) {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, effects[0]);
      await h.refund(15000, effects[1]);
      const owed = effects[0] === 'owed' ? 20000 : effects[1] === 'owed' ? 15000 : 0;
      expect(h.seen()).toEqual({ total: 65000 + owed, paid: 65000, owed });
      if (owed) await h.pay({ amount: owed });
      h.adds();
      booksMatchOrder(h);
    }
  });

  it('dos personas a la vez: una sola devolución', async () => {
    for (const method of ['cash', 'stripe']) {
      const h = build();
      await h.pay({ amount: 100000, method });
      const results = await Promise.allSettled([
        h.refund(20000, 'discount', { expected_paid: 100000 }),
        h.refund(20000, 'discount', { expected_paid: 100000 }),
      ]);
      expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
      expect(h.rows('refunds').filter((row) => row.state === 'completed')).toHaveLength(1);
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
    }
  });

  it('devolver todo como descuento cierra el pedido como reembolsado; debiendo, sigue abierto', async () => {
    const closed = build();
    await closed.pay({ amount: 100000 });
    expect(await closed.service.preview(ORDER, { amount: 100000 })).toMatchObject({ discount_closes_order: true });
    await closed.refund(100000, 'discount');
    expect(closed.order().state).toBe('refunded');
    expect(closed.balance()).toEqual({});
    const open = build();
    await open.pay({ amount: 100000 });
    await open.refund(100000, 'owed');
    expect(open.order().state).toBe('finished');
    expect(open.seen()).toEqual({ total: 100000, paid: 0, owed: 100000 });
    await open.pay({ amount: 100000 });
    booksMatchOrder(open);
  });

  describe('pago en línea devuelto completo por la pasarela', () => {
    const returned = async (method: string, effect: Effect) => {
      const h = build({ ...SALE, state: 'processing' });
      await h.pay({ amount: 100000, method });
      await h.refund(100000, effect);
      return h;
    };

    it.each(['wompi', 'stripe'])('«lo sigue debiendo» (%s): el pago queda devuelto, la factura no lo toma como pagado y se cobra otra vez', async (method) => {
      const h = await returned(method, 'owed');
      expect(h.rows('payments')[0].state).toBe('refunded');
      expect(h.order().state).toBe('processing');
      expect(h.seen()).toEqual({ total: 100000, paid: 0, owed: 100000 });
      expect(h.toInvoice()).toEqual({ settled: 0, remaining: 100000 });
      await h.pay({ amount: 100000 });
      expect(h.seen()).toEqual({ total: 100000, paid: 100000, owed: 0 });
      expect(h.order()).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
      expect(h.toInvoice()).toEqual({ settled: 100000, remaining: 0 });
      booksMatchOrder(h);
    });

    it('«lo sigue debiendo»: después se puede cancelar y no se devuelve otra vez', async () => {
      const h = await returned('wompi', 'owed');
      expect(canCancel(h.snapshot() as any)).toEqual({ enabled: true });
      await h.cancel();
      expect(h.order().state).toBe('cancelled');
      expect(h.processor.refundPayment).toHaveBeenCalledTimes(1);
      expect(h.rows('refunds')).toHaveLength(1);
      expect(h.rows('payments')[0].state).toBe('refunded');
    });

    it('«como descuento»: el pago queda devuelto, el pedido cerrado y los libros en cero', async () => {
      const h = await returned('wompi', 'discount');
      expect(h.rows('payments')[0].state).toBe('refunded');
      expect(h.order().state).toBe('refunded');
      expect(h.balance()).toEqual({});
    });

    it('«como descuento» de uno de dos pagos: el otro cubre lo que queda', async () => {
      const h = build();
      await h.pay({ amount: 40000, method: 'wompi' });
      await h.pay({ amount: 60000 });
      await h.refund(40000, 'discount', { payment_id: 100 });
      expect(h.rows('payments').map((row) => row.state)).toEqual(['refunded', 'succeeded']);
      expect(h.seen()).toEqual({ total: 60000, paid: 60000, owed: 0 });
      expect(h.toInvoice()).toEqual({ settled: 60000, remaining: 0 });
      booksMatchOrder(h, 1);
    });

    it.each(['owed', 'discount'] as Effect[])('la pasarela repite sus avisos (%s): nada cambia ni se asienta otra vez', async (effect) => {
      const h = await returned('wompi', effect);
      const before = { payment: { ...h.rows('payments')[0] }, seen: h.seen(), books: h.balance() };
      await h.notice('tx-100', 'succeeded');
      await h.notice('tx-100', 'cancelled');
      await h.flow.recordGatewayVoid({ paymentId: 100, orderId: ORDER, storeId: STORE });
      await h.settled();
      expect({ payment: h.rows('payments')[0], seen: h.seen(), books: h.balance() }).toEqual(before);
      expect(h.rows('refunds')).toHaveLength(1);
    });

    it('la pasarela confirma tarde y se cierra a mano: queda igual que si confirmara al momento', async () => {
      const h = build({ ...SALE, state: 'processing' });
      await h.pay({ amount: 100000, method: 'stripe' });
      h.answer.status = 'pending';
      await h.refund(100000, 'owed');
      expect(h.rows('payments')[0].state).toBe('succeeded');
      await h.flow.recordGatewayVoid({ paymentId: 100, orderId: ORDER, storeId: STORE });
      await h.flow.manuallyResolveRefund(
        ORDER, 900, 'completed', 'Confirmado', USER.id, 'RE-1', 'gateway' as any,
      );
      await h.settled();
      expect(h.rows('payments')[0].state).toBe('refunded');
      const now = await returned('stripe', 'owed');
      expect(h.seen()).toEqual(now.seen());
      expect(h.balance()).toEqual(now.balance());
    });

    it('una parte no da el pago por devuelto', async () => {
      const h = build();
      await h.pay({ amount: 100000, method: 'stripe' });
      await h.refund(20000, 'owed');
      expect(h.rows('payments')[0].state).toBe('succeeded');
    });
  });

  it('con la mesa abierta no se deja como descuento: al recalcular la cuenta se volvería a cobrar', async () => {
    const h = build({ ...SALE, state: 'created' });
    await h.pay({ amount: 100000, method: 'stripe' });
    const TABLE = { errorCode: ErrorCodes.REF_ORDER_EFFECT_TABLE_001.code };
    h.rows('table_sessions').push({ id: 1, order_id: ORDER, closed_at: null });

    expect((await h.service.preview(ORDER, { amount: 20000 })).discount_blocked_reason)
      .toBe(ErrorCodes.REF_ORDER_EFFECT_TABLE_001.devMessage);
    await expect(h.refund(20000, 'discount')).rejects.toMatchObject(TABLE);
    // Sin pasar por la pantalla (Vex, pasarela directa) tampoco: antes de pedir el dinero.
    await expect(h.gateway.refundPayment('tx-100', 20000, 'x', 'discount')).rejects.toMatchObject(TABLE);
    expect(h.processor.refundPayment).not.toHaveBeenCalled();

    await h.refund(20000, 'owed');
    expect(h.seen()).toEqual({ total: 100000, paid: 80000, owed: 20000 });
    await expect(h.mark()).rejects.toMatchObject(TABLE);
    // Con la mesa cerrada ya se puede.
    h.rows('table_sessions')[0].closed_at = new Date();
    await h.mark();
    expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
  });

  it('a crédito, cerrar a mano la devolución de un pago con sobrante no cierra toda la venta', async () => {
    const h = build({ ...SALE, credit: true });
    await h.pay({ amount: 50000 });
    await h.pay({ amount: 50000, method: 'stripe' });
    // El cliente pagó 100.000 en línea y solo cabían 50.000.
    Object.assign(h.rows('payments')[1], {
      amount: 100000, gateway_response: { reconciliation_required: true, applied_amount: 50000 },
    });
    h.rows('refunds').push({
      id: 900, order_id: ORDER, payment_id: 101, amount: 100000, state: 'processing', reason: 'Cortesía',
      refund_method: 'bank_transfer', refund_transaction_id: null, gateway_response: null,
      subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, withholding_reversed: 0,
      order_effect: 'discount', order_effect_reason: 'Cortesía', order_effect_by_user_id: USER.id,
      order_discount_amount: 0, created_at: new Date(),
    });
    await h.flow.manuallyResolveRefund(
      ORDER, 900, 'completed', 'Transferido', USER.id, 'TR-1', 'bank_transfer' as any,
    );
    expect(h.order()).toMatchObject({ state: 'finished', grand_total: 50000, remaining_balance: 0 });
    expect(h.rows('refunds')[0]).toMatchObject({ order_effect: 'discount', order_discount_amount: 50000 });
  });

  describe('a crédito, pago en línea de 100.000 del que solo cabían 50.000', () => {
    const withSurplus = async () => {
      const h = build({ ...SALE, credit: true });
      await h.pay({ amount: 50000 });
      await h.pay({ amount: 50000, method: 'stripe' });
      Object.assign(h.rows('payments')[1], {
        amount: 100000,
        gateway_response: {
          ...h.rows('payments')[1].gateway_response, reconciliation_required: true, applied_amount: 50000,
        },
      });
      return h;
    };
    const says = (h: Harness, total: number, owed: number) => {
      expect(h.order()).toMatchObject({ state: 'finished', grand_total: total, remaining_balance: owed });
      expect(h.rows('accounts_receivable')[0].balance).toBe(owed);
      expect(h.rows('order_installments').reduce((sum, row) => sum + Number(row.remaining_balance), 0)).toBe(owed);
      const books = h.balance();
      expect(books.cartera ?? 0).toBe(owed);
      expect(-cents(books.venta) - cents(books.iva)).toBe(cents(total));
      h.adds();
    };

    // El sobrante sale solo cuando la pasarela devuelve todo lo que el pago aportó a la venta.
    it.each([
      ['original_payment', 20000, 20000],
      ['original_payment', 50000, 100000],
      ['cash', 20000, null],
      ['cash', 50000, null],
      ['bank_transfer', 20000, null],
    ] as [string, number, number | null][])(
      'por %s se devuelven %d: pedido, cartera, cuotas y contabilidad dicen lo mismo',
      async (refund_method, amount, sent) => {
        for (const effect of ['owed', 'discount'] as Effect[]) {
          const h = await withSurplus();
          await h.refund(amount, effect, { payment_id: 101, refund_method });
          expect(h.processor.refundPayment.mock.calls.map(([, value]) => value)).toEqual(sent ? [sent] : []);
          says(h, effect === 'owed' ? 100000 : 100000 - amount, effect === 'owed' ? amount : 0);
          if (effect === 'discount') continue;
          await h.pay({ amount, method: 'stripe' });
          says(h, 100000, 0);
        }
      },
    );

    it('se devuelve en dos partes, y una deuda anterior se deja como descuento', async () => {
      const h = await withSurplus();
      await h.refund(20000, 'owed', { payment_id: 101 });
      await h.refund(30000, 'discount', { payment_id: 101, refund_method: 'cash' });
      says(h, 70000, 20000);
      await h.mark();
      says(h, 50000, 0);
    });
  });

  it('la pasarela rechaza o no confirma: el pedido no cambia', async () => {
    for (const status of ['failed', 'pending']) {
      const h = build();
      await h.pay({ amount: 100000, method: 'stripe' });
      const books = h.balance();
      h.answer.status = status;
      await h.refund(20000, 'discount').catch(() => undefined);
      expect(h.seen()).toEqual({ total: 100000, paid: 100000, owed: 0 });
      expect(h.balance()).toEqual(books);
    }
  });

  it('si el descuento ya no cabe cuando responde la pasarela, queda debiendo y se dice', async () => {
    const h = build({ ...SALE, shipping: 30000 });
    await h.pay({ amount: 130000, method: 'stripe' });
    h.processor.refundPayment.mockImplementationOnce(async (_id: string, amount?: number) => {
      h.rows('order_items')[0].refunded_amount = 90000;
      return { success: true, status: 'succeeded', refundId: 're_1', amount: amount ?? 0, gatewayResponse: { id: 're' } };
    });
    expect(await h.refund(20000, 'discount')).toMatchObject({ pending: false, left_owed: true });
    expect(h.rows('refunds')[0].order_effect).toBe('owed');
    expect(h.seen()).toEqual({ total: 130000, paid: 110000, owed: 20000 });
  });

  it('guarda el impuesto que bajó, para que la declaración lo reste en su período', async () => {
    const h = build(MIXED);
    await h.pay({ amount: h.total });
    const before = cents(h.order().tax_amount);
    await h.refund(15000, 'discount');
    const taxes: { tax_type: string; tax_rate: number; tax_amount: number }[] =
      h.rows('refunds')[0].gateway_response.discounted_taxes;
    expect(taxes.map((row) => [row.tax_type, row.tax_rate])).toEqual([['iva', 0.19], ['inc', 0.08]]);
    expect(taxes.reduce((sum, row) => sum + cents(row.tax_amount), 0)).toBe(before - cents(h.order().tax_amount));
  });

  it('contra entrega: el cobro pendiente pide lo que el pedido debe ahora', async () => {
    for (const [effect, asks] of [['owed', 60000], ['discount', 40000]] as [Effect, number][]) {
      const h = build({ ...SALE, state: 'shipped' });
      await h.pay({ amount: 60000, method: 'stripe' });
      await h.pay({ amount: 40000, method: 'cash_on_delivery', state: 'pending' });
      await h.refund(20000, effect, { payment_id: 100 });
      expect(h.rows('payments')[1].amount).toBe(asks);
    }
  });

  it('con retención: devolver el pago completo también devuelve la retención', async () => {
    const h = build({ ...SALE, withheld: 2100 });
    await h.pay({ amount: 97900, withheld: 2100 });
    await h.refund(97900, 'discount');
    expect(h.order().state).toBe('refunded');
    expect(h.rows('refunds')[0]).toMatchObject({ amount: 100000, withholding_reversed: 2100 });
    expect(h.cash_register).toEqual([97900]);
    expect(h.balance()).toEqual({});
  });

  it('el descuento no puede pasar del valor de los productos: el envío y la propina no bajan', async () => {
    const h = build({ ...SALE, shipping: 30000 });
    await h.pay({ amount: 130000 });
    expect((await h.service.preview(ORDER, { amount: 110000 })).discount_blocked_reason).toBeTruthy();
    await expect(h.refund(110000, 'discount')).rejects.toMatchObject({
      errorCode: ErrorCodes.REF_ORDER_EFFECT_DISCOUNT_001.code,
    });
    expect(h.cash_register).toEqual([]);
    expect(h.rows('refunds')).toHaveLength(0);
  });

  describe('venta a crédito', () => {
    const credit = async () => {
      const h = build({ ...SALE, credit: true });
      await h.pay({ amount: 60000, method: 'stripe' });
      return h;
    };
    const receivable = (h: Harness) => h.rows('accounts_receivable')[0];
    const fees = (h: Harness) => h.rows('order_installments').map((row) => [row.amount_paid, row.remaining_balance, row.state]);

    it('«lo sigue debiendo»: sube la cartera, se reabren las cuotas y la venta no baja', async () => {
      const h = await credit();
      expect(fees(h)).toEqual([[50000, 0, 'paid'], [10000, 40000, 'partial']]);
      await h.refund(20000, 'owed');
      expect(h.order()).toMatchObject({ grand_total: 100000, total_paid: 40000, remaining_balance: 60000 });
      expect(receivable(h)).toMatchObject({ paid_amount: 40000, balance: 60000 });
      expect(fees(h)).toEqual([[40000, 10000, 'partial'], [0, 50000, 'pending']]);
      expect(h.balance()).toEqual({ dinero: 40000, cartera: 60000, venta: -84033.61, iva: -15966.39 });
      await h.pay({ amount: 60000, method: 'stripe' });
      expect(h.balance()).toEqual({ dinero: 100000, venta: -84033.61, iva: -15966.39 });
    });

    it('«como descuento»: la deuda no sube y la venta baja', async () => {
      const h = await credit();
      await h.refund(20000, 'discount');
      expect(h.order()).toMatchObject({ grand_total: 80000, remaining_balance: 40000 });
      expect(receivable(h)).toMatchObject({ balance: 40000 });
      expect(fees(h).reduce((sum, [, left]) => sum + Number(left), 0)).toBe(40000);
      expect(h.balance()).toEqual({ dinero: 40000, cartera: 40000, venta: -67226.89, iva: -12773.11 });
      h.adds();
    });

    it('sin elegir (integraciones) la deuda no cambia, como hoy', async () => {
      const h = await credit();
      await h.gateway.refundPayment('tx-100', 20000, 'Integración');
      await h.settled();
      expect(h.order().remaining_balance).toBe(40000);
      expect(receivable(h).balance).toBe(40000);
    });

    it('una cuenta castigada sigue castigada, con cualquiera de las dos', async () => {
      for (const [effect, balance] of [['owed', 60000], ['discount', 40000]] as [Effect, number][]) {
        const h = await credit();
        receivable(h).status = 'written_off';
        await h.refund(20000, effect);
        expect(receivable(h)).toMatchObject({ status: 'written_off', balance });
        expect(h.order().remaining_balance).toBe(balance);
      }
    });

    it('la cuenta vence con la primera cuota que vuelve a deberse', async () => {
      const h = await credit();
      // Dos días: de noche en Colombia, «hace 24 horas» en UTC todavía es hoy.
      const past = new Date(Date.now() - 2 * 86_400_000);
      h.rows('order_installments')[0].due_date = past;
      await h.refund(20000, 'owed');
      expect(receivable(h)).toMatchObject({ due_date: past, status: 'overdue', days_overdue: 2 });
    });

    describe('con la primera cuota vencida y ya pagada', () => {
      const day = 86_400_000;
      const past = new Date(Date.now() - 30 * day);
      const future = new Date(Date.now() + 30 * day);
      const paidFirst = async (second = future) => {
        const h = build({ ...SALE, credit: true });
        await h.pay({ amount: 50000, method: 'stripe' });
        h.rows('order_installments')[0].due_date = past;
        h.rows('order_installments')[1].due_date = second;
        Object.assign(receivable(h), { due_date: second, status: 'partial' });
        return h;
      };

      it('«como descuento»: la cuenta sigue al día y vence con la segunda', async () => {
        const h = await paidFirst();
        await h.refund(20000, 'discount');
        expect(receivable(h)).toMatchObject({ balance: 50000, status: 'partial', due_date: future });
        expect(fees(h)).toEqual([[30000, 0, 'paid'], [0, 50000, 'pending']]);
      });

      it('marcarla después también quita el vencimiento y los días de mora', async () => {
        const h = await paidFirst();
        await h.refund(20000, 'owed');
        expect(receivable(h)).toMatchObject({ status: 'overdue', due_date: past });
        expect(receivable(h).days_overdue).toBe(30);
        await h.mark();
        expect(receivable(h)).toMatchObject({
          balance: 50000, status: 'partial', due_date: future, days_overdue: 0,
        });
      });

      it('si lo que falta sí está vencido, sigue vencida', async () => {
        const late = new Date(Date.now() - 2 * day);
        const h = await paidFirst(late);
        await h.refund(20000, 'discount');
        expect(receivable(h)).toMatchObject({ balance: 50000, status: 'overdue', due_date: late });
      });

      it('con acuerdo de pago vence con la cuota del acuerdo', async () => {
        const h = await paidFirst();
        const agreed = new Date(Date.now() + 10 * day);
        h.rows('agreement_installments').push({
          id: 1, installment_number: 1, state: 'pending', due_date: agreed,
          payment_agreement: { accounts_receivable_id: 1 },
        });
        await h.refund(20000, 'discount');
        expect(receivable(h)).toMatchObject({ status: 'partial', due_date: agreed });
      });

      it('«lo sigue debiendo» con acuerdo de pago: vence con la cuota del acuerdo, no con la vieja', async () => {
        const h = await paidFirst();
        const agreed = new Date(Date.now() + 10 * day);
        h.rows('agreement_installments').push({
          id: 1, installment_number: 1, state: 'pending', due_date: agreed,
          payment_agreement: { accounts_receivable_id: 1 },
        });
        await h.refund(20000, 'owed');
        expect(receivable(h)).toMatchObject({ balance: 70000, status: 'partial', due_date: agreed });
      });

      it('lo que vence hoy todavía no está vencido', async () => {
        const today = new Date(`${colombiaToday()}T00:00:00.000Z`);
        for (const effect of ['owed', 'discount'] as const) {
          const h = await paidFirst(today);
          h.rows('order_installments')[0].due_date = today;
          await h.refund(20000, effect);
          expect(receivable(h)).toMatchObject({ status: 'partial', due_date: today });
          expect(fees(h).map(([, , state]) => state)).not.toContain('overdue');
        }
      });

      it('castigada sigue castigada', async () => {
        const h = await paidFirst();
        receivable(h).status = 'written_off';
        await h.refund(20000, 'discount');
        expect(receivable(h)).toMatchObject({ balance: 50000, status: 'written_off' });
      });
    });

    it('un abono posterior de otra cuota no impide dejarla como descuento', async () => {
      const h = await credit();
      await h.refund(20000, 'owed');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await h.pay({ amount: 10000, method: 'stripe' });
      await h.mark();
      expect(h.order()).toMatchObject({ grand_total: 80000, remaining_balance: 30000 });
      expect(receivable(h).balance).toBe(30000);
    });

    it('la que quedó debiendo se puede dejar después como descuento', async () => {
      const h = await credit();
      await h.refund(20000, 'owed');
      await h.mark();
      expect(h.order()).toMatchObject({ grand_total: 80000, remaining_balance: 40000 });
      expect(receivable(h).balance).toBe(40000);
      expect(h.balance()).toEqual({ dinero: 40000, cartera: 40000, venta: -67226.89, iva: -12773.11 });
    });

    describe('con cuota inicial de 40.000 y dos cuotas de 30.000', () => {
      const withInitial = async () => {
        const h = build({ ...SALE, credit: true });
        await h.pay({ amount: 40000 });
        // La inicial no es una cuota: las cuotas nacen sobre lo que falta, sin nada abonado.
        for (const row of h.rows('order_installments')) {
          Object.assign(row, {
            amount: 30000, capital_amount: 30000, amount_paid: 0, remaining_balance: 30000, state: 'pending',
          });
        }
        return h;
      };
      /** Las cuotas, el pedido y la cartera deben lo mismo, y cada cuota suma. */
      const owesEverywhere = (h: Harness, owed: number) => {
        const rows = h.rows('order_installments');
        const sum = (key: string) => rows.reduce((acc, row) => acc + cents(row[key]), 0) / 100;
        expect([sum('remaining_balance'), Number(h.order().remaining_balance), Number(receivable(h).balance)])
          .toEqual([owed, owed, owed]);
        rows.forEach((row) => expect(cents(row.amount)).toBe(cents(row.amount_paid) + cents(row.remaining_balance)));
        const { original_amount, paid_amount, cancelled_amount } = receivable(h);
        expect(cents(original_amount) - cents(paid_amount) - cents(cancelled_amount)).toBe(cents(owed));
      };

      it('«lo sigue debiendo»: lo devuelto se suma a la primera cuota sin pagar', async () => {
        const h = await withInitial();
        await h.refund(20000, 'owed');
        owesEverywhere(h, 80000);
        expect(fees(h)).toEqual([[0, 50000, 'pending'], [0, 30000, 'pending']]);
        await h.pay({ amount: 80000 });
        owesEverywhere(h, 0);
        expect(h.balance()).toEqual({ dinero: 100000, venta: -84033.61, iva: -15966.39 });
      });

      it('«como descuento»: las cuotas quedan como estaban', async () => {
        const h = await withInitial();
        await h.refund(20000, 'discount');
        owesEverywhere(h, 60000);
        expect(fees(h)).toEqual([[0, 30000, 'pending'], [0, 30000, 'pending']]);
      });

      it('la que quedó debiendo se deja después como descuento: vuelven a como estaban', async () => {
        const h = await withInitial();
        await h.refund(20000, 'owed');
        await h.mark();
        owesEverywhere(h, 60000);
        expect(fees(h)).toEqual([[0, 30000, 'pending'], [0, 30000, 'pending']]);
      });

      it('con un abono a la primera cuota, lo que no cabe en ese abono también se vuelve a deber', async () => {
        const h = await withInitial();
        await h.pay({ amount: 10000 });
        await h.refund(40000, 'owed', { payment_id: 100 });
        owesEverywhere(h, 90000);
        await h.mark();
        owesEverywhere(h, 50000);
      });

      it('la primera cuota vencida sigue vencida y la cuenta también', async () => {
        const h = await withInitial();
        const past = new Date(Date.now() - 2 * 86_400_000);
        h.rows('order_installments')[0].due_date = past;
        await h.refund(20000, 'owed');
        expect(fees(h)[0]).toEqual([0, 50000, 'overdue']);
        expect(receivable(h)).toMatchObject({ status: 'overdue', due_date: past });
      });

      it('secuencias al azar de abonar, devolver y perdonar: las tres cuentas deben siempre lo mismo', async () => {
        let seed = 2209;
        const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const between = (max: number) => Math.max(1, Math.round(random() * cents(max))) / 100;
        let moves = 0;
        for (let run = 0; run < 60; run++) {
          const h = await withInitial();
          for (let step = 0; step < 6 && h.order().state !== 'refunded'; step++) {
            const kind = random();
            const { payments, debts } = await h.service.getOptions(ORDER);
            const debt = debts.find((row) => !row.blocked_reason);
            const owed = Number(h.order().remaining_balance);
            try {
              if (kind < 0.35 && owed > 0) await h.pay({ amount: between(owed) });
              else if (kind < 0.8 && payments.length) {
                const from = payments[Math.floor(random() * payments.length)];
                await h.refund(between(from.available), random() < 0.5 ? 'owed' : 'discount', { payment_id: from.id });
              } else if (debt) await h.mark(debt.refund_id);
              else continue;
              moves++;
            } catch (error: any) {
              if (!error.errorCode) throw error;
            }
            if (h.order().state !== 'refunded') owesEverywhere(h, Number(h.order().remaining_balance));
          }
        }
        expect(moves).toBeGreaterThan(100);
      });
    });

    it('hotel: lo pagado antes de cargar el saldo a crédito también vuelve a la cartera', async () => {
      const hotel = async () => {
        const h = build({ ...SALE, credit: true });
        await h.pay({ amount: 40000 });
        h.rows('order_installments').length = 0;
        // La cuenta nace por el saldo: el pago anterior no figura en ella.
        Object.assign(receivable(h), { original_amount: 60000, paid_amount: 0, balance: 60000 });
        return h;
      };
      const owed = await hotel();
      await owed.refund(20000, 'owed');
      expect(owed.order().remaining_balance).toBe(80000);
      expect(receivable(owed)).toMatchObject({ original_amount: 80000, paid_amount: 0, balance: 80000 });
      await owed.mark();
      expect(owed.order().remaining_balance).toBe(60000);
      expect(receivable(owed)).toMatchObject({ balance: 60000, cancelled_amount: 20000 });

      const discount = await hotel();
      await discount.refund(20000, 'discount');
      expect(discount.order().remaining_balance).toBe(60000);
      expect(receivable(discount).balance).toBe(60000);
    });
  });

  describe('dejar como descuento una devolución que dejó deuda', () => {
    it.each([['sin factura', false], ['con factura', true]])('%s: ya no debe, no sale dinero otra vez y los libros cuadran', async (_name, invoiced) => {
      const h = build();
      if (invoiced) h.invoice();
      await h.pay({ amount: 100000, method: 'stripe' });
      await h.refund(20000, 'owed');
      if (invoiced) expect(h.balance().cartera).toBe(20000);
      expect((await h.service.getOptions(ORDER)).debts).toEqual([{ refund_id: 900, amount: 20000, blocked_reason: null }]);
      expect(await h.mark()).toEqual({ refund_id: 900, discount: 20000, accounting_review: false });
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
      expect(h.balance()).toEqual({ dinero: 80000, venta: -67226.89, iva: -12773.11 });
      expect(h.processor.refundPayment).toHaveBeenCalledTimes(1);
      expect(h.rows('refunds')).toHaveLength(1);
      expect(h.rows('refunds')[0]).toMatchObject({
        order_effect: 'discount', order_effect_reason: 'Se lo perdoné', order_effect_by_user_id: USER.id,
      });
      h.adds();
      expect((await h.service.getOptions(ORDER)).debts).toEqual([]);
    });

    it('también una de antes, que nadie eligió', async () => {
      const h = build();
      await h.pay({ amount: 100000, method: 'stripe' });
      await h.gateway.refundPayment('tx-100', 20000, 'Antes');
      await h.settled();
      await h.mark();
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
      booksMatchOrder(h);
    });

    it('si el cliente ya volvió a pagar, no se permite', async () => {
      for (const again of [20000, 5000]) {
        const h = build();
        await h.pay({ amount: 100000 });
        await h.refund(20000, 'owed');
        await new Promise((resolve) => setTimeout(resolve, 5));
        await h.pay({ amount: again });
        await expect(h.mark()).rejects.toMatchObject({ errorCode: ErrorCodes.REF_ORDER_EFFECT_PAID_001.code });
        expect(h.order().grand_total).toBe(100000);
      }
    });

    /** Una devolución de antes: no guardó su desglose. */
    const withoutSplit = (h: Harness) => {
      delete h.rows('refunds')[0].gateway_response.returned_charge;
      h.rows('refunds')[0].order_effect = null;
    };

    it('una vieja sin desglose pero con su asiento: contabilidad baja igual que el pedido', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'owed');
      withoutSplit(h);
      expect(await h.mark()).toEqual({ refund_id: 900, discount: 20000, accounting_review: false });
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
      expect(h.balance()).toEqual({ dinero: 80000, venta: -67226.89, iva: -12773.11 });
      booksMatchOrder(h);
    });

    it('una vieja sin desglose ni asiento: queda pendiente para contabilidad y se avisa', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      const books = h.balance();
      await h.refund(20000, 'owed');
      withoutSplit(h);
      const entries = h.rows('accounting_entries');
      entries.splice(entries.findIndex((entry) => entry.source_type === 'refund.completed'), 1);
      expect(await h.service.markAsDiscount(ORDER, 900, 'Se lo perdoné', USER.id)).toMatchObject({
        discount: 20000, accounting_review: true,
      });
      expect(h.seen()).toEqual({ total: 80000, paid: 80000, owed: 0 });
      expect(h.balance()).toEqual(books);
      expect(h.rows('accounting_entry_failures').filter((row) => !row.resolved_at)).toHaveLength(1);
      expect(h.problems.splice(0)[0].message).toContain('Registra a mano');
    });

    it('si lo devuelto incluye envío o propina que no caben en los productos, dice por qué y no se ofrece', async () => {
      const h = build(MIXED);
      await h.pay({ amount: h.total });
      await h.refund(h.total, 'owed');
      const [debt] = (await h.service.getOptions(ORDER)).debts;
      expect(debt.blocked_reason).toBe(ErrorCodes.REF_ORDER_EFFECT_PRODUCTS_001.devMessage);
      await expect(h.mark()).rejects.toMatchObject({ errorCode: ErrorCodes.REF_ORDER_EFFECT_PRODUCTS_001.code });
      expect(h.order().grand_total).toBe(h.total);
    });

    it('dos personas a la vez: se rebaja una sola vez', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'owed');
      const results = await Promise.allSettled([h.mark(), h.mark()]);
      expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
      expect(h.order().grand_total).toBe(80000);
    });

    it('una que ya quedó como descuento no debe nada', async () => {
      const h = build();
      await h.pay({ amount: 100000 });
      await h.refund(20000, 'discount');
      await expect(h.mark()).rejects.toMatchObject({ errorCode: ErrorCodes.REF_ORDER_EFFECT_NO_DEBT_001.code });
    });
  });

  it('con la factura ya emitida, la nota crédito del descuento no resta la venta otra vez', async () => {
    const h = build();
    h.invoice();
    await h.pay({ amount: 100000, method: 'stripe' });
    await h.refund(20000, 'discount');
    const books = h.balance();
    h.rows('invoices').push({
      id: 60, order_id: ORDER, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'credit_note',
      accounting_status: 'blocked', total_amount: 20000, tax_amount: 3193.28, refund_id: null,
      refund_answers: [{ refund_id: 900, is_included: true }], related_invoice_id: 50,
      related_invoice: h.rows('invoices')[0], created_at: new Date(), invoice_items: [],
      invoice_taxes: [{ tax_type: 'iva', tax_amount: 3193.28, tax_rate: 19 }],
    });
    await h.autoEntry.onCreditNoteAccepted({
      invoice_id: 60, organization_id: ORG, store_id: STORE, subtotal: 16806.72, tax_amount: 3193.28,
      tax_breakdown: [{ tax_type: 'iva', tax_amount: 3193.28 }], total: 20000,
    } as any);
    expect(h.balance()).toEqual(books);
  });
});

/**
 * QUI-1440 — como encargado, quiero cancelar un producto entregado y decidir qué pasa con
 * lo que el cliente pagó de más, también con la mesa abierta, sin que la plata salga dos veces.
 */
describe('sobrante al cancelar un producto entregado (QUI-1440)', () => {
  const ITEM = 12;
  /** Consumo de 80.000: se cancela el producto de 20.000. */
  const account = (state: string, ...paid: number[]) => accountOf({ state }, ...paid);
  const accountOf = async (sale: Partial<Sale>, ...paid: number[]) => {
    const s = build({
      items: [
        { base: 60000, tax: 0, type: 'iva', rate: 0, untaxed: true },
        { base: 20000, tax: 0, type: 'iva', rate: 0, untaxed: true },
      ],
      ...sale,
    });
    for (const row of s.rows('order_items')) {
      Object.assign(row, {
        delivered_at: new Date(), kitchen_ticket_items: [], order_item_options: [], inventory_committed: true,
        stock_units_consumed: null, fulfillment_destination: null, addons_consumed_at: null,
        products: { product_type: 'physical', is_combo: false },
      });
    }
    Object.assign(s.order(), { channel: 'pos', delivery_type: 'direct_delivery' });
    for (const amount of paid) await s.pay({ amount });
    return s;
  };
  /** La cuenta es de una mesa que sigue abierta. */
  const seat = (s: Awaited<ReturnType<typeof account>>) => {
    s.rows('tables').push({ id: 5, store_id: STORE, status: 'occupied' });
    s.rows('table_sessions').push({
      id: 77, store_id: STORE, table_id: 5, order_id: ORDER, closed_at: null, paid_at: null,
    });
    return s;
  };
  const line = (s: Awaited<ReturnType<typeof account>>) => s.rows('order_items').find((row) => row.id === ITEM)!;
  const cash = { method: 'cash' as const, amount: 10000 };

  it.each(['draft', 'processing'])('cuenta en %s, sin mesa: pregunta, devuelve una vez y la venta se cierra', async (state) => {
    const s = await account(state, 70000);
    const asked: any = await s.cancelDelivered(ITEM).catch((error) => error);
    expect(asked.getResponse().details).toMatchObject({ surplus: 10000, new_total: 60000, paid: 70000 });
    expect(asked.getResponse().details.methods.length).toBeGreaterThan(0);
    expect(s.rows('refunds')).toHaveLength(0);

    const view = await s.cancelDelivered(ITEM, cash);
    expect(view.returned_surplus).toMatchObject({ amount: 10000, method: 'cash', refunds: [{ amount: 10000 }] });
    expect(s.rows('refunds').map((row) => [row.state, Number(row.amount)])).toEqual([['completed', 10000]]);
    expect(line(s).cancelled_at).toBeInstanceOf(Date);
    expect(s.order().state).toBe('finished');
    expect(view.state).toBe('finished');
    expect(s.seen()).toMatchObject({ total: 60000, paid: 60000, owed: 0 });
    expect(Number(s.order().remaining_balance)).toBe(0);
  });

  describe('la venta pagada se cierra una sola vez', () => {
    type Account = Awaited<ReturnType<typeof account>>;
    const invoices = (s: Account) =>
      s.emitter.emit.mock.calls.filter(([name]: [string]) => name === POS_SALE_COMPLETED_EVENT);
    const pending = (s: Account) =>
      JSON.parse(s.order().internal_notes ?? '{}')._flow_metadata?.finish_pending_after_payment ?? null;
    /** Cerrada como la cierra el último cobro: estado, factura, inventario y saldo, una sola vez. */
    const closedOnce = (s: Account, total = 60000) => {
      expect(s.order().state).toBe('finished');
      expect(s.order().completed_at).toBeInstanceOf(Date);
      expect(invoices(s)).toEqual([
        [POS_SALE_COMPLETED_EVENT, expect.objectContaining({ order_id: ORDER, auto_emit: true })],
      ]);
      expect(s.commit.commitOrderDelivery).toHaveBeenCalledTimes(1);
      expect(s.rows('order_events').filter((row) => row.type === 'state_changed')).toHaveLength(1);
      expect(s.seen()).toMatchObject({ total, paid: total, owed: 0 });
      expect(pending(s)).toBeNull();
      expect(s.order().finish_pending_at).toBeNull();
    };
    const stillOpen = (s: Account, state = 'draft') => {
      expect(s.order().state).toBe(state);
      expect(invoices(s)).toHaveLength(0);
      expect(s.commit.commitOrderDelivery).not.toHaveBeenCalled();
      expect(pending(s)).toBeNull();
    };
    const attend = (s: Account) => {
      s.rows('service_sessions').push({
        id: 30, store_id: STORE, status: 'open', order_id: ORDER, rental_order_id: null,
      });
      return s;
    };
    const PAID = [
      ['con saldo exacto', 60000, undefined],
      ['con sobrante devuelto', 70000, cash],
    ] as const;

    it.each(PAID)('sin mesa ni atención, %s: al cancelar', async (_label, paid, surplus) => {
      const s = await account('draft', paid);
      const view = await s.cancelDelivered(ITEM, surplus);
      closedOnce(s);
      expect(view.state).toBe('finished');
      // La caja solo entregó el sobrante.
      expect(s.cash_register).toEqual(surplus ? [10000] : []);
      booksMatchOrder(s);
    });

    it.each(PAID)('mesa abierta, %s: sigue abierta al cancelar y se cierra con la mesa', async (_label, paid, surplus) => {
      const s = seat(await account('draft', paid));
      await s.cancelDelivered(ITEM, surplus);
      stillOpen(s);
      await s.closeTable();
      closedOnce(s);
      expect(s.rows('table_sessions')[0].closed_at).toBeInstanceOf(Date);
      booksMatchOrder(s);
    });

    it.each(PAID)('estación abierta, %s: sigue abierta al cancelar y se cierra con la atención', async (_label, paid, surplus) => {
      const s = attend(await account('draft', paid));
      await s.cancelDelivered(ITEM, surplus);
      stillOpen(s);
      await s.closeAttention();
      closedOnce(s);
      expect(s.rows('service_sessions')[0].status).toBe('closed');
      booksMatchOrder(s);
    });

    const addProduct = (s: Account) => {
      s.rows('order_items').push({ ...line(s), id: 19, cancelled_at: null });
      const row = s.order();
      Object.assign(row, {
        subtotal_amount: Number(row.subtotal_amount) + 20000,
        grand_total: Number(row.grand_total) + 20000,
        remaining_balance: 20000,
      });
    };

    it('la mesa agrega otro producto después de cancelar: se cierra con la mesa por el total nuevo', async () => {
      const s = seat(await account('draft', 70000));
      await s.cancelDelivered(ITEM, cash);
      addProduct(s);
      await s.pay({ amount: 20000 });
      stillOpen(s);
      await s.closeTable();
      closedOnce(s, 80000);
    });

    it('agrega otro producto y no lo paga: la mesa se cierra debiendo y la venta sigue abierta, como hoy', async () => {
      const s = seat(await account('draft', 70000));
      await s.cancelDelivered(ITEM, cash);
      addProduct(s);
      await s.closeTable();
      stillOpen(s);
      expect(s.seen()).toMatchObject({ total: 80000, paid: 60000, owed: 20000 });
      expect(s.rows('table_sessions')[0].closed_at).toBeInstanceOf(Date);
    });

    it('dos personas cierran la mesa a la vez y otra vez después: la venta se cierra una sola vez', async () => {
      const s = seat(await account('draft', 60000));
      await s.cancelDelivered(ITEM);
      await Promise.all([s.closeTable(), s.closeTable()]);
      await s.closeTable();
      await s.sweep();
      closedOnce(s);
    });

    it('falla el cierre de la venta: la mesa queda cerrada, la orden como estaba y la tarea lo termina', async () => {
      const s = seat(await account('draft', 70000));
      await s.cancelDelivered(ITEM, cash);
      s.commit.commitOrderDelivery.mockRejectedValueOnce(new Error('sin conexión'));
      await s.closeTable();
      expect(s.rows('table_sessions')[0].closed_at).toBeInstanceOf(Date);
      expect(s.order().state).toBe('draft');
      expect(s.order().finish_pending_at).toBeInstanceOf(Date);
      expect(pending(s)).toMatchObject({ kind: 'paid_by_cancel', from_state: 'draft', user_id: USER.id });
      expect(pending(s).claimed_at).toBeUndefined();
      expect(invoices(s)).toHaveLength(0);

      s.commit.commitOrderDelivery.mockClear();
      await expect(s.sweep()).resolves.toBe('resolved');
      closedOnce(s);
      await expect(s.sweep()).resolves.toBe('skipped');
      closedOnce(s);
    });

    it.each(['finished', 'delivered'])('se corta después de dejarla en %s: la tarea solo envía lo que faltaba', async (state) => {
      const s = await account('draft', 60000);
      await s.cancelDelivered(ITEM);
      s.emitter.emit.mockClear();
      s.commit.commitOrderDelivery.mockClear();
      const marker = {
        kind: 'paid_by_cancel', at: 'x', payment_ids: [], user_id: USER.id, from_state: 'draft', error: '',
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      };
      Object.assign(s.order(), {
        state, internal_notes: JSON.stringify({ _flow_metadata: { finish_pending_after_payment: marker }, notes: '' }),
      });
      await expect(s.sweep()).resolves.toBe('resolved');
      expect(s.order().state).toBe(state);
      expect(invoices(s)).toHaveLength(1);
      expect(s.commit.commitOrderDelivery).not.toHaveBeenCalled();
      expect(pending(s)).toBeNull();
    });

    it('alguien la está cobrando en ese momento: espera, y no la cierra encima', async () => {
      const s = seat(await account('draft', 60000));
      await s.cancelDelivered(ITEM);
      s.commit.commitOrderDelivery.mockRejectedValueOnce(new Error('sin conexión'));
      await s.closeTable();
      s.commit.commitOrderDelivery.mockClear();
      Object.assign(s.order(), { state: 'processing', updated_at: new Date() });
      await expect(s.sweep()).resolves.toBe('waiting');
      expect(s.commit.commitOrderDelivery).not.toHaveBeenCalled();
      expect(pending(s)).toMatchObject({ kind: 'paid_by_cancel' });
    });

    it('con platos en cocina queda en proceso, como en un cobro, y la factura sale igual', async () => {
      const s = seat(await account('draft', 60000));
      s.rows('order_items')[0].delivered_at = null;
      await s.cancelDelivered(ITEM);
      const find = s.prisma.order_items.findMany.getMockImplementation()!;
      s.prisma.order_items.findMany.mockImplementation(async (args: any) =>
        args?.where?.kitchen_ticket_items
          ? [{ id: 11, product_name: 'Producto 1', kitchen_ticket_items: [{ status: 'preparing', quantity: 1 }] }]
          : find(args));
      await s.closeTable();
      expect(s.order().state).toBe('processing');
      expect(invoices(s)).toHaveLength(1);
      expect(s.commit.commitOrderDelivery).not.toHaveBeenCalled();
      expect(pending(s)).toBeNull();
    });

    it('orden para servir en mesa con todo entregado: queda «Entregada» y cuenta como venta', async () => {
      const s = seat(await account('draft', 70000));
      s.order().delivery_type = 'dine_in';
      await s.cancelDelivered(ITEM, cash);
      await s.closeTable();
      expect(s.order().state).toBe('delivered');
      expect(invoices(s)).toHaveLength(1);
      expect(s.commit.commitOrderDelivery).toHaveBeenCalledTimes(1);
    });

    it.each<[string, number, (s: Account) => void]>([
      ['debe una parte', 50000, () => undefined],
      ['no tiene pagos', 0, () => undefined],
      ['vale $0', 60000, (s) => Object.assign(s.order(), { grand_total: 0, remaining_balance: 0 })],
      ['es a crédito', 60000, (s) => { s.order().payment_form = '2'; }],
      ['está dividida', 60000, (s) => { s.order().active_financial_split_id = 4; }],
      ['es la cuenta de un huésped', 60000, (s) => { s.order().lodging_folio = { id: 40 }; }],
      ['lo pagado es un anticipo por liquidar', 60000, (s) => { s.rows('payments')[0].transaction_id = 'SVC-9-ADVANCE-1'; }],
    ])('cerrar la mesa no cierra la venta si %s', async (_label, paid, change) => {
      const s = seat(await account('draft', ...(paid ? [paid] : [])));
      await s.cancelDelivered(ITEM);
      change(s);
      await s.closeTable();
      stillOpen(s);
      expect(s.rows('table_sessions')[0].closed_at).toBeInstanceOf(Date);
    });

    it('cerrar la mesa de una orden cancelada no la revive', async () => {
      const s = seat(await account('draft', 60000));
      await s.cancelDelivered(ITEM);
      s.order().state = 'cancelled';
      await s.closeTable();
      stillOpen(s, 'cancelled');
    });
  });

  /** Con parte de un abono devuelta, lo pagado es lo que quedó: el cobro que falta factura una vez. */
  describe('se cobra desde el detalle lo que se agregó después', () => {
    type Account = Awaited<ReturnType<typeof account>>;
    const invoices = (s: Account) =>
      s.emitter.emit.mock.calls.filter(([name]: [string]) => name === POS_SALE_COMPLETED_EVENT);
    const addProduct = (s: Account) => {
      s.rows('order_items').push({ ...line(s), id: 19, cancelled_at: null });
      const row = s.order();
      Object.assign(row, {
        subtotal_amount: Number(row.subtotal_amount) + 20000,
        grand_total: Number(row.grand_total) + 20000,
        remaining_balance: 20000,
      });
    };
    /** Abona 70.000, cancela lo entregado, se le devuelven 10.000 y pide otro de 20.000. */
    const cancelAndAdd = async (s: Account) => {
      await s.cancelDelivered(ITEM, cash);
      expect(s.rows('payments')[0].state).toBe('partially_refunded');
      addProduct(s);
      expect(invoices(s)).toHaveLength(0);
      expect(s.seen()).toMatchObject({ total: 80000, paid: 60000, owed: 20000 });
    };
    const paidAndInvoicedOnce = (s: Account) => {
      expect(s.rows('payments').map((row) => [row.state, Number(row.amount)])).toEqual([
        ['partially_refunded', 70000], ['succeeded', 20000],
      ]);
      expect(s.seen()).toMatchObject({ total: 80000, paid: 80000, owed: 0 });
      expect(invoices(s)).toEqual([
        [POS_SALE_COMPLETED_EVENT, expect.objectContaining({ order_id: ORDER, auto_emit: true })],
      ]);
    };

    it('estación: cobra solo lo que falta y factura; cerrar la atención no factura otra vez', async () => {
      const s = await account('draft', 70000);
      s.rows('service_sessions').push({
        id: 30, store_id: STORE, status: 'open', order_id: ORDER, rental_order_id: null,
      });
      await cancelAndAdd(s);
      s.order().service_session_id = 30;
      s.rows('service_budgets').push({ id: 1, store_id: STORE, session_id: 30, version: 1, is_system: true });
      await s.charge();
      paidAndInvoicedOnce(s);
      expect(s.order().state).toBe('finished');
      await s.closeAttention();
      paidAndInvoicedOnce(s);
    });

    it('mesa: cobra desde el detalle, queda pagada y factura; cerrarla no factura otra vez', async () => {
      const s = seat(await account('draft', 70000));
      s.order().delivery_type = 'dine_in';
      await cancelAndAdd(s);
      await s.charge();
      paidAndInvoicedOnce(s);
      expect(s.rows('table_sessions')[0].paid_at).toBeInstanceOf(Date);
      await s.closeTable();
      paidAndInvoicedOnce(s);
    });

    it('mesa que se cerró debiendo: el cobro entra y factura', async () => {
      const s = seat(await account('draft', 70000));
      s.order().delivery_type = 'dine_in';
      await cancelAndAdd(s);
      await s.closeTable();
      await s.charge();
      paidAndInvoicedOnce(s);
    });

    it('se cobra y se cierra la mesa a la vez: una sola factura', async () => {
      const s = seat(await account('draft', 70000));
      s.order().delivery_type = 'dine_in';
      await cancelAndAdd(s);
      await Promise.all([s.charge(), s.closeTable()]);
      await s.sweep();
      paidAndInvoicedOnce(s);
    });

    describe('domicilio: factura cuando está entregado y pagado', () => {
      const toDeliver = async () => {
        const s = await account('processing', 70000);
        Object.assign(s.order(), { delivery_type: 'home_delivery', shipping_method_id: 1 });
        s.rows('order_items')[0].delivered_at = null;
        await cancelAndAdd(s);
        s.order().state = 'shipped';
        return s;
      };

      it('se cobra en camino y después se entrega', async () => {
        const s = await toDeliver();
        await s.charge();
        expect(invoices(s)).toHaveLength(0);
        await s.deliver();
        paidAndInvoicedOnce(s);
      });

      it('se entrega debiendo y después se cobra', async () => {
        const s = await toDeliver();
        await s.deliver();
        expect(invoices(s)).toHaveLength(0);
        await s.charge();
        paidAndInvoicedOnce(s);
      });
    });

    it('una venta sin devoluciones se cobra y factura como siempre', async () => {
      const s = await account('draft');
      await s.charge();
      expect(s.order().state).toBe('finished');
      expect(s.seen()).toMatchObject({ total: 80000, paid: 80000, owed: 0 });
      expect(invoices(s)).toHaveLength(1);
    });

    it.each<[string, string, number, number]>([
      ['todo: no factura', 'refunded', 80000, 0],
      ['una parte: factura lo que el cliente conserva', 'partially_refunded', 20000, 1],
    ])('se devuelven productos antes de facturar, %s', async (_label, state, amount, expected) => {
      const s = await account('shipped', 80000);
      Object.assign(s.order(), { delivery_type: 'home_delivery', shipping_method_id: 1 });
      const [payment] = s.rows('payments');
      payment.state = state;
      s.rows('refunds').push({
        id: 900, order_id: ORDER, payment_id: payment.id, state: 'completed', amount,
        subtotal_refund: amount, tax_refund: 0, shipping_refund: 0, order_effect: null, order_discount_amount: 0,
        refund_items: [{ order_item_id: ITEM, quantity: 1, refund_amount: amount, tax_amount: 0, order_items: { cancelled_at: null } }],
      });
      await s.deliver();
      expect(invoices(s)).toHaveLength(expected);
    });
  });

  it('«Devolver dinero» sigue cerrado para una cuenta en borrador', async () => {
    const s = await account('draft', 70000);
    expect((await s.service.getOptions(ORDER)).blocked_reason).toBe('Este pedido ya está cerrado.');
    await expect(s.refund(10000, 'owed', { refund_method: 'cash' })).rejects.toThrow('Este pedido ya está cerrado.');
    expect(s.rows('refunds')).toHaveLength(0);
  });

  it.each(['antes de leer lo pagado', 'antes de reservar el dinero'])(
    'otra persona devuelve el mismo sobrante %s: no sale dos veces',
    async (moment) => {
      const s = await account('processing', 70000);
      const refund = s.service.refund.bind(s.service);
      const other = () =>
        refund(ORDER, { amount: 10000, order_effect: 'owed', refund_method: 'cash', reason: 'Otra persona' } as any, USER);
      if (moment === 'antes de leer lo pagado') {
        const options = s.service.getOptions.bind(s.service);
        jest.spyOn(s.service, 'getOptions').mockImplementationOnce(async (...args) => {
          await other();
          return options(...args);
        });
      } else {
        jest.spyOn(s.service, 'refund').mockImplementationOnce(async (...args) => {
          await other();
          return refund(...args);
        });
      }
      await expect(s.cancelDelivered(ITEM, cash)).rejects.toMatchObject({
        errorCode: moment === 'antes de leer lo pagado' ? 'ORD_ITEM_CANCEL_SURPLUS_001' : 'REF_ORDER_EFFECT_CHANGED_001',
      });
      expect(s.rows('refunds')).toHaveLength(1);
      expect(line(s).cancelled_at).toBeNull();

      // Al repetir, ya no sobra nada: se cancela sin mover más dinero.
      await s.cancelDelivered(ITEM);
      expect(s.rows('refunds')).toHaveLength(1);
      expect(s.seen()).toMatchObject({ total: 60000, paid: 60000, owed: 0 });
    },
  );

  it('dos abonos y falla el segundo: avisa que ya salió una parte y al repetir pide solo el resto', async () => {
    const s = await account('processing', 6000, 5000, 64000);
    // Solo quedan los dos abonos pequeños con dinero en la tienda para el sobrante.
    const options = s.service.getOptions.bind(s.service);
    jest.spyOn(s.service, 'getOptions').mockImplementation(async (...args) => {
      const all = await options(...args);
      return { ...all, payments: all.payments.filter((payment) => payment.available < 10000) };
    });
    const refund = s.service.refund.bind(s.service);
    let calls = 0;
    const spy = jest.spyOn(s.service, 'refund').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('caja cerrada');
      return refund(...args);
    });
    const failed: any = await s.cancelDelivered(ITEM, { method: 'cash', amount: 15000 }).catch((error) => error);
    expect(failed.errorCode).toBe('ORD_ITEM_CANCEL_SURPLUS_001');
    expect(failed.message).toContain('Una parte del sobrante ya se devolvió');
    expect(failed.getResponse().details).toMatchObject({
      surplus_returned: true, returned_surplus: { amount: 6000, method: 'cash', refunds: [{ amount: 6000 }] },
    });
    expect(s.rows('refunds').map((row) => Number(row.amount))).toEqual([6000]);
    expect(line(s).cancelled_at).toBeNull();

    const again: any = await s.cancelDelivered(ITEM).catch((error) => error);
    expect(again.getResponse().details).toMatchObject({ surplus: 9000, paid: 69000 });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('un abono con retención y otro sin ella: salen los dos y la cuenta queda saldada', async () => {
    const s = await accountOf({ state: 'processing', withheld: 1000 }, 6000, 5000, 60000);
    s.rows('payments')[0].withheld_amount = 1000;
    const options = s.service.getOptions.bind(s.service);
    jest.spyOn(s.service, 'getOptions').mockImplementation(async (...args) => {
      const all = await options(...args);
      return { ...all, payments: all.payments.filter((payment) => payment.available < 10000) };
    });
    // Pagó 72.000, 1.000 de ellos en retención: sobran 12.000 y en dinero salen 11.000.
    const view = await s.cancelDelivered(ITEM, { method: 'cash', amount: 12000 });
    expect(view.returned_surplus).toMatchObject({ amount: 11000, refunds: [{ amount: 6000 }, { amount: 5000 }] });
    expect(s.rows('refunds').map((row) => [Number(row.amount), Number(row.withholding_reversed)])).toEqual([
      [7000, 1000], [5000, 0],
    ]);
    expect(line(s).cancelled_at).toBeInstanceOf(Date);
    expect(s.seen()).toMatchObject({ total: 60000, paid: 60000, owed: 0 });
  });

  it('la salida de caja quedó pendiente: la respuesta lo dice', async () => {
    const s = await account('processing', 70000);
    jest.spyOn(s.flow as any, 'recordRefundCashRegisterMovement').mockResolvedValue({ status: 'pending' });
    const view = await s.cancelDelivered(ITEM, cash);
    expect(view.returned_surplus.refunds).toEqual([{ amount: 10000, cash_movement: { status: 'pending' } }]);
  });

  it('el saldo no entró a la billetera: la respuesta lo dice de esa devolución', async () => {
    const s = await account('processing', 70000);
    jest.spyOn(s.flow as any, 'auditCancellationRefundIssue').mockResolvedValue(undefined);
    s.wallet.creditForRefund.mockRejectedValueOnce(new Error('billetera caída'));
    const view = await s.cancelDelivered(ITEM, { method: 'store_credit', amount: 10000 });
    expect(view.returned_surplus.refunds).toEqual([
      expect.objectContaining({ amount: 10000, wallet_credited: false }),
    ]);
  });

  it('otra persona cambia la línea con el sobrante ya devuelto: la respuesta lo dice', async () => {
    const s = await account('processing', 70000);
    const refund = s.service.refund.bind(s.service);
    jest.spyOn(s.service, 'refund').mockImplementationOnce(async (...args) => {
      const done = await refund(...args);
      line(s).cancelled_at = new Date();
      return done;
    });
    const view = await s.cancelDelivered(ITEM, cash);
    expect(view.returned_surplus).toMatchObject({ amount: 10000, method: 'cash', refunds: [{ amount: 10000 }] });
    expect(s.rows('refunds')).toHaveLength(1);
  });

  it('un abono que entra mientras se cancela cuenta en el saldo y en el contra entrega', async () => {
    const s = await account('processing');
    await s.pay({ amount: 80000, method: 'cash_on_delivery', state: 'pending' });
    const work = s.prisma.$transaction.getMockImplementation()!;
    s.prisma.$transaction.mockImplementationOnce(async (run: any) => {
      await s.pay({ amount: 50000 });
      return work(run);
    });
    await s.cancelDelivered(ITEM);
    expect(s.order()).toMatchObject({ total_paid: 50000, remaining_balance: 10000 });
    expect(Number(s.rows('payments').find((row) => row.state === 'pending')!.amount)).toBe(10000);
  });

  describe('impuestos distintos en la misma cuenta: los libros quedan con el impuesto de la orden', () => {
    const exempt = { base: 60000, tax: 0, type: 'iva' as const, rate: 0, untaxed: true };
    /** 20.000 con IVA incluido. */
    const taxed = { base: 16806.72, tax: 3193.28, type: 'iva' as const, rate: 0.19 };
    const corrections = (s: Awaited<ReturnType<typeof account>>) =>
      s.rows('accounting_entries').filter((row) => row.source_type === 'payment.sale_corrected');
    /** Pide otro producto con IVA de 20.000. */
    const orderMore = (s: Awaited<ReturnType<typeof account>>) => {
      s.rows('order_items').push({
        ...line(s), id: 19, cancelled_at: null, unit_price: taxed.base, total_price: taxed.base,
        tax_amount_item: taxed.tax,
      });
      s.rows('order_item_taxes').push({ ...s.rows('order_item_taxes')[0], id: 39, order_item_id: 19 });
      const row = s.order();
      for (const [key, value] of [['subtotal_amount', taxed.base], ['tax_amount', taxed.tax], ['grand_total', 20000]] as const) {
        row[key] = (cents(row[key]) + cents(value)) / 100;
      }
    };

    it.each(['draft', 'processing'])('%s: abona 50.000, cancela el gravado y paga el resto', async (state) => {
      const s = await accountOf({ state, items: [exempt, taxed] }, 50000);
      expect(s.balance().iva).toBe(-1995.8);
      await s.cancelDelivered(ITEM);
      expect(s.balance()).toEqual({ dinero: 50000, venta: -50000 });
      expect(corrections(s)).toHaveLength(1);
      await s.pay({ amount: 10000 });
      expect(s.balance()).toEqual({ dinero: 60000, venta: -60000 });
      booksMatchOrder(s);
    });

    it('paga 70.000, cancela el gravado y se le devuelven 10.000', async () => {
      const s = seat(await accountOf({ state: 'draft', items: [exempt, taxed] }, 70000));
      expect(s.balance().iva).toBe(-2794.12);
      await s.cancelDelivered(ITEM, cash);
      expect(s.balance()).toEqual({ dinero: 60000, venta: -60000 });
      booksMatchOrder(s);
      // La cuenta sigue abierta: lo que pida después asienta su impuesto completo.
      orderMore(s);
      await s.pay({ amount: 20000 });
      expect(s.balance()).toEqual({ dinero: 80000, venta: -76806.72, iva: -3193.28 });
      booksMatchOrder(s);
    });

    it('cancela el exento: lo que queda reconoce todo su IVA', async () => {
      const s = await accountOf({ state: 'draft', items: [taxed, exempt] }, 50000);
      await s.cancelDelivered(ITEM, { method: 'cash', amount: 30000 });
      expect(s.balance()).toEqual({ dinero: 20000, venta: -16806.72, iva: -3193.28 });
      booksMatchOrder(s);
    });

    it('varios abonos, IVA con INC, envío y propina', async () => {
      const s = await accountOf(
        {
          state: 'processing', shipping: 11900, shipping_tax: 1900, tip: 5000,
          items: [
            { base: 40000, tax: 7600, type: 'iva', rate: 0.19 },
            { base: 20000, tax: 1600, type: 'inc', rate: 0.08 },
            { base: 10000, tax: 0, type: 'iva', rate: 0 },
          ],
        },
        30000, 25000,
      );
      await s.cancelDelivered(ITEM);
      expect(s.balance().inc ?? 0).toBe(0);
      await s.pay({ amount: Number(s.order().remaining_balance) });
      expect(s.balance()).toMatchObject({ iva: -9500, envio: -10000, propina: -5000 });
      booksMatchOrder(s);
    });

    it('la misma tarifa en toda la cuenta también cuadra', async () => {
      const s = await accountOf(
        { state: 'draft', items: [{ base: 50420.17, tax: 9579.83, type: 'iva', rate: 0.19 }, taxed] }, 50000,
      );
      await s.cancelDelivered(ITEM);
      expect(corrections(s)).toHaveLength(0);
      await s.pay({ amount: 10000 });
      booksMatchOrder(s);
    });

    it('un anticipo sin consumir todavía no es venta: no se corrige', async () => {
      const s = await accountOf({ state: 'draft', items: [exempt, taxed] });
      s.rows('payments').push({
        id: 150, order_id: ORDER, state: 'succeeded', amount: 50000, withheld_amount: 0,
        transaction_id: 'SVC-9-ADVANCE-1', gateway_response: null, method: 'cash', created_at: new Date(), paid_at: new Date(),
      });
      await s.cancelDelivered(ITEM);
      expect(corrections(s)).toHaveLength(0);
      expect(s.rows('payments')[0].gateway_response).toBeNull();
    });

    it('anular después el abono corregido deshace también su corrección', async () => {
      const s = await accountOf({ state: 'processing', items: [exempt, taxed] }, 50000);
      await s.cancelDelivered(ITEM);
      const [payment] = s.rows('payments');
      payment.state = 'cancelled';
      s.emitter.emit('payment.voided', { payment_id: payment.id, organization_id: ORG, store_id: STORE, order_id: ORDER });
      await s.settled();
      expect(s.balance()).toEqual({});
      await s.pay({ amount: 60000 });
      booksMatchOrder(s);
    });

    it('con la factura emitida entre medio, no cancela', async () => {
      const s = await accountOf({ state: 'processing', items: [exempt, taxed] }, 50000);
      const work = s.prisma.$transaction.getMockImplementation()!;
      s.prisma.$transaction.mockImplementationOnce(async (run: any) => {
        s.invoice();
        return work(run);
      });
      await expect(s.cancelDelivered(ITEM)).rejects.toMatchObject({ errorCode: 'ORD_INVOICED_LOCKED_001' });
      expect(line(s).cancelled_at).toBeNull();
    });
  });
});
