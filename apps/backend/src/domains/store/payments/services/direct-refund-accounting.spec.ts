import { AccountingEventsListener } from '../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { ManualRefundDeliveryService } from '../../accounting/auto-entries/manual-refund-delivery.service';
import { RefundPayoutChannel } from '../../orders/order-flow/dto/resolve-refund.dto';
import { RefundCalculationService } from '../../orders/order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../../orders/order-flow/services/refund-flow.service';
import { resolvePaymentReceivedSaleFields, withRecognizedSale } from '../utils/payment-sale-share.util';
import { WalletPaymentProcessor } from '../../wallet/services/wallet-payment.processor';
import { PaymentGatewayService } from './payment-gateway.service';
import { WebhookHandlerService } from './webhook-handler.service';

/**
 * QUI-1397 (punto 6) — devolver un pago en línea sin decir productos.
 *
 * Como dueño de una tienda, quiero que el dinero que devuelvo de un pago en línea
 * quede en la contabilidad, para que el banco y las ventas digan lo que pasó.
 *
 * Son reales la pasarela de Vendix, el cierre a mano, el aviso de pago recibido, el
 * asiento y su entrega. Solo se simulan la base (en memoria) y el procesador.
 */
type Row = Record<string, any>;

const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'AND') return [cond].flat().every((c: any) => matches(row, c));
    if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
    const value = row?.[key] ?? null;
    if (cond === null || typeof cond !== 'object') return value === cond;
    const ops: Record<string, (c: any) => boolean> = {
      in: (c) => c.includes(value),
      notIn: (c) => !c.includes(value),
      not: (c) => value !== c,
      gt: (c) => Number(value) > c,
      startsWith: (c) => String(value ?? '').startsWith(c),
      some: (c) => Array.isArray(value) && value.some((item) => matches(item, c)),
    };
    const keys = Object.keys(cond);
    if (keys.length && keys.every((k) => k in ops)) return keys.every((k) => ops[k](cond[k]));
    return value !== null && matches(value, cond);
  });

const CODES: Record<string, string> = {
  'invoice.validated.accounts_receivable': '130505',
  'invoice.validated.iva_payable': '240802',
  'invoice.validated.inc_payable': '243605',
  'invoice.validated.shipping_income': '414505',
  'invoice.validated.revenue': '413505',
  'payment.received.cash': '110505',
  'payment.received.bank': '111005',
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
  'refund.completed.bank_transfer': '111005',
  'withholding.suffered.retefuente_receivable': '135515',
};
/** Cuentas de la prueba: banco (caja o banco), venta neta, impuesto, envío, propina, cartera. */
const GROUP: Record<string, string> = {
  '110505': 'banco', '111005': 'banco', '413505': 'venta', '417505': 'venta',
  '240802': 'iva', '243605': 'inc', '414505': 'envio', '238005': 'propina', '130505': 'cartera',
  '135515': 'retencion',
};

const ORG = 1;
const STORE = 10;
const ORDER = 1;
const TX = 'tx-1';
const cents = (value: unknown) => Math.round(Number(value || 0) * 100);

interface Sale {
  items: { base: number; tax: number; type: 'iva' | 'inc'; rate: number }[];
  /** Total de la orden cuando no coincide con sus partes. */
  total?: number;
  discount?: number;
  shipping?: number;
  shipping_tax?: number;
  tip?: number;
  withheld?: number;
  payment_form?: string;
}
const SIMPLE: Sale = { items: [{ base: 100000, tax: 19000, type: 'iva', rate: 0.19 }] };
/** Descuento de la orden, con impuesto incluido, como lo guarda la tienda en línea. */
const DISCOUNTED: Sale = { ...SIMPLE, discount: 10000 };
const MIXED: Sale = {
  items: [
    { base: 33333.33, tax: 6333.33, type: 'iva', rate: 0.19 },
    { base: 20000, tax: 1600, type: 'inc', rate: 0.08 },
  ],
  shipping: 11900, shipping_tax: 1900, tip: 5000,
};

function build(sold: Sale = SIMPLE) {
  const sum = (pick: (i: Sale['items'][number]) => number) =>
    sold.items.reduce((acc, item) => acc + cents(pick(item)), 0) / 100;
  const subtotal = sum((i) => i.base);
  const tax = sum((i) => i.tax);
  const discount = sold.discount ?? 0;
  const total = sold.total ?? (cents(subtotal) - cents(discount) + cents(tax) + cents(sold.shipping) + cents(sold.tip)) / 100;
  const withheld = sold.withheld ?? 0;
  let t: Record<string, Row[]> = {
    orders: [{
      id: ORDER, store_id: STORE, state: 'finished', order_number: 'V-1', customer_id: null,
      payment_form: sold.payment_form ?? '1', active_financial_split_id: null, currency: 'COP',
      subtotal_amount: subtotal, discount_amount: discount, tax_amount: tax,
      shipping_cost: sold.shipping ?? 0, shipping_tax_amount: sold.shipping_tax ?? 0,
      shipping_tax_type: sold.shipping_tax ? 'iva' : null, shipping_tax_rate: sold.shipping_tax ? 0.19 : null,
      tip_amount: sold.tip ?? 0, grand_total: total, total_paid: total, remaining_balance: 0,
      stores: { id: STORE, organization_id: ORG },
    }],
    order_items: sold.items.map((item, index) => ({
      id: 11 + index, order_id: ORDER, product_id: 7 + index, quantity: 1, total_price: item.base,
      discount_amount: 0, tax_amount_item: item.tax, weight: null, price_unit_quantity: 1, cancelled_at: null,
      order_item_taxes: [{ tax_type: item.type, tax_amount: item.tax, tax_rate: item.rate }],
    })),
    payments: [{
      id: 100, order_id: ORDER, state: 'succeeded', amount: total - withheld, withheld_amount: withheld,
      transaction_id: TX, gateway_response: {}, currency: 'COP', store_payment_method_id: 1,
    }],
    withholding_calculations: withheld
      ? [{
          id: 1, order_id: ORDER, role: 'suffered', withholding_type: 'retefuente', concept_code: 'RTE',
          withholding_rate: 0.025, base_amount: subtotal, withholding_amount: withheld, concept: { code: 'RTE', withholding_type: 'retefuente' },
        }]
      : [],
  };
  const list = (name: string) => (t[name] ??= []);
  const view = (name: string, row: Row, args: any = {}): Row => {
    const pick = { ...(args.include ?? {}), ...(args.select ?? {}) };
    if (name === 'orders') {
      const of = (child: string) =>
        list(child).filter((r) => r.order_id === row.id && matches(r, pick[child]?.where));
      return {
        ...row, order_items: of('order_items'),
        payments: of('payments').map((r) => ({ ...r })),
        refunds: of('refunds').map((r) => view('refunds', r)),
      };
    }
    if (name === 'refunds') return { refund_items: [], ...row };
    if (name === 'payments') {
      return {
        ...row,
        orders: { ...list('orders')[0] },
        store_payment_method: { system_payment_method: { type: row.method ?? 'card', display_name: 'Medio' } },
      };
    }
    return { ...row };
  };
  const table = (name: string) => {
    const find = (where: any) => list(name).filter((row) => matches(row, where));
    return {
      findMany: jest.fn(async (args: any = {}) => find(args.where).map((row) => view(name, row, args))),
      findFirst: jest.fn(async (args: any = {}) => {
        const row = find(args.where)[0];
        return row ? view(name, row, args) : null;
      }),
      findUnique: jest.fn(async (args: any) => {
        const row = find(args.where)[0];
        return row ? view(name, row, args) : null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: name === 'refunds' ? 900 + list(name).length : list(name).length + 1,
          created_at: new Date(), attempt_count: 1, resolved_at: null,
          // Valores por defecto de la tabla.
          ...(name === 'refunds' ? { subtotal_refund: 0, tax_refund: 0, shipping_refund: 0 } : {}),
          ...data,
        };
        list(name).push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(find(where)[0], data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = find(where);
        rows.forEach((row) => Object.assign(row, data));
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
          const before = structuredClone(t);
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
  let ledgerDown: boolean | number = false;
  const post = (event: any) => {
    if (ledgerDown === true || ledgerDown === event.source_id) throw new Error('contabilidad caída');
    const lines = (event.lines as any[]).filter(Boolean);
    const side = (key: string) => lines.reduce((acc, line) => acc + cents(line[key]), 0);
    if (side('debit_amount') !== side('credit_amount')) {
      throw new Error(`descuadrado: ${JSON.stringify(lines)}`);
    }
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

  const retries: number[] = [];
  const problems: Error[] = [];
  const delivery = new ManualRefundDeliveryService(
    prisma, autoEntry,
    {
      // Un asiento que falla sin que la prueba lo pida se ve aquí, no como un saldo raro.
      recordAttempt: jest.fn(async (_id: number, error: Error) => { if (!ledgerDown) problems.push(error); }),
      enqueueRetry: jest.fn(async (id: number) => { retries.push(id); }),
    } as any,
    { isSubflowEnabled: async () => true } as any,
  );
  const listener = new AccountingEventsListener(
    autoEntry, {} as any, { isSubflowEnabled: async () => true } as any, {} as any,
    { recordFailure: jest.fn() } as any, delivery,
  );
  const heard: Promise<unknown>[] = [];
  const emitter = {
    emit: jest.fn((name: string, event: any) => {
      if (name === 'refund.completed') heard.push(listener.handleRefundCompleted(event));
      if (name === 'payment.received') heard.push(listener.handlePaymentReceived(event));
      return true;
    }),
  };
  const settled = async () => {
    while (heard.length) await heard.shift();
    if (problems.length) throw problems[0];
  };

  const answer: { status: string; reports: boolean; amount?: number } = { status: 'succeeded', reports: true };
  const processor = {
    refundPayment: jest.fn(async (_id: string, amount?: number) => {
      if (answer.status === 'throws') throw new Error('sin conexión');
      return {
        success: answer.status === 'succeeded', status: answer.status, refundId: 're_1',
        amount: answer.reports ? (amount ?? answer.amount ?? list('payments')[0].amount) : 0, gatewayResponse: { id: 're_1' },
      };
    }),
  };
  const gateway = new PaymentGatewayService(
    prisma, {} as any, {} as any, undefined, undefined, emitter as any,
  );
  gateway.registerProcessor('card', processor as any);
  gateway.registerProcessor('wallet', new WalletPaymentProcessor({} as any));
  const flow = new RefundFlowService(
    prisma, emitter as any, new RefundCalculationService(prisma), {} as any, {} as any,
    { assertSessionForSales: jest.fn() } as any, { resolveSaleActor: jest.fn(async () => null) } as any,
    {} as any, {} as any, {} as any, {} as any, gateway, delivery, undefined, undefined,
    { recomputeLineCache: jest.fn() } as any, { record: jest.fn() } as any,
  );
  const webhook = new WebhookHandlerService(
    prisma, emitter as any, { runInStoreContext: (_s: number, work: any) => work() } as any,
    { recordGatewayVoid: (input: any) => flow.recordGatewayVoid(input) } as any, {} as any, {} as any, {} as any,
  );

  const book = async (payment_id: number) => {
    await (webhook as any).emitPaymentReceivedAccounting(payment_id);
    await settled();
  };
  return {
    delivery, emitter, processor, retries, answer, total, tax, settled,
    rows: (name: string) => list(name),
    /** Con un número, solo falla el asiento de esa devolución. */
    ledgerDown: (down: boolean | number) => { ledgerDown = down; },
    /** El cobro en línea y su asiento. */
    charge: async () => {
      if (withheld) {
        // La caja asienta la venta bruta y la retención que descontó el cliente.
        post({
          source_type: 'payment.received', source_id: 100, description: 'Venta POS #100',
          lines: [
            { account_code: '110505', debit_amount: total - withheld, credit_amount: 0 },
            { account_code: '135515', debit_amount: withheld, credit_amount: 0 },
            { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: subtotal },
            { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: tax },
          ],
        });
      } else await book(100);
    },
    /** La factura electrónica: asienta la venta contra cartera. La propina no va en ella. */
    invoice: (posted = true) => {
      list('invoices').push({
        id: 50 + list('invoices').length, order_id: ORDER, organization_id: ORG, status: 'accepted',
        invoice_type: 'sales_invoice', accounting_status: posted ? 'posted' : 'blocked',
        total_amount: total - (sold.tip ?? 0), tax_amount: tax, created_at: new Date(2026, 0, 1),
        invoice_items: [], invoice_taxes: [],
      });
      if (!posted) return;
      const shipping = (sold.shipping ?? 0) - (sold.shipping_tax ?? 0);
      const typed = (type: string) =>
        sold.items.filter((i) => i.type === type).reduce((acc, i) => acc + cents(i.tax), 0) / 100;
      post({
        source_type: 'invoice.validated', source_id: list('invoices').at(-1)!.id, description: 'Factura',
        lines: [
          { account_code: '130505', description: 'CxC', debit_amount: total - (sold.tip ?? 0), credit_amount: 0 },
          { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: subtotal },
          { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: typed('iva') + (sold.shipping_tax ?? 0) },
          { account_code: '243605', description: 'INC', debit_amount: 0, credit_amount: typed('inc') },
          { account_code: '414505', description: 'Flete', debit_amount: 0, credit_amount: shipping },
        ].filter((line) => line.debit_amount || line.credit_amount),
      });
    },
    creditSale: () => post({
      source_type: 'credit_sale.created', source_id: ORDER, description: 'Venta a crédito #1',
      lines: [
        { account_code: '130505', description: 'CxC', debit_amount: total, credit_amount: 0 },
        { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: subtotal },
        { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: tax },
      ],
    }),
    /**
     * Nota crédito aceptada por la DIAN: de toda la factura o de un solo producto.
     * `answers`: lo que respondió la persona, devolución por devolución.
     */
    creditNote: async (item?: number, answers: { refund_id: number; is_included: boolean }[] = []) => {
      const related = list('invoices')[0];
      const line = item == null ? { base: subtotal, tax } : sold.items[item];
      const noted = item == null ? related.total_amount : (cents(line.base) + cents(line.tax)) / 100;
      list('invoices').push({
        id: 60, order_id: ORDER, organization_id: ORG, status: 'accepted', invoice_type: 'credit_note',
        accounting_status: 'blocked', total_amount: noted, tax_amount: line.tax, refund_id: null,
        related_invoice_id: related.id, related_invoice: related, created_at: new Date(), invoice_items: [],
        refund_answers: answers.map((row, index) => ({ id: index + 1, ...row })),
        invoice_taxes: [{ tax_type: 'iva', tax_amount: line.tax, tax_rate: 19 }],
      });
      await autoEntry.onCreditNoteAccepted({
        invoice_id: 60, organization_id: ORG, store_id: STORE, subtotal: line.base, tax_amount: line.tax,
        tax_breakdown: [{ tax_type: 'iva', tax_amount: line.tax }], total: noted,
      });
    },
    direct: async (amount?: number) => {
      const result = await gateway.refundPayment(TX, amount, 'Vex').catch((error) => error);
      await settled();
      return result;
    },
    resolve: async (state: 'completed' | 'failed', id = 900, channel = RefundPayoutChannel.GATEWAY) => {
      list('refunds').forEach((row) => {
        if (row.gateway_response?.late_void_until) {
          row.gateway_response = {
            ...row.gateway_response, late_void_until: new Date(Date.now() - 1).toISOString(),
          };
        }
      });
      const result = await flow.manuallyResolveRefund(
        ORDER, id, state, 'Revisado', 3,
        ...(state === 'completed' ? ['COMP-1', channel] as const : []),
      ).catch((error) => error);
      await settled();
      return result;
    },
    notice: async () => {
      await flow.recordGatewayVoid({ paymentId: 100, orderId: ORDER, storeId: STORE });
      await settled();
    },
    /** El cliente vuelve a pagar en línea lo que quedó debiendo. */
    pay: async (amount: number, id = 101, gateway_response: Row = {}) => {
      list('payments').push({
        id, order_id: ORDER, state: 'succeeded', amount, withheld_amount: 0, transaction_id: `tx-${id}`,
        gateway_response, currency: 'COP', store_payment_method_id: 1,
      });
      await book(id);
    },
    /** Varios pagos por la venta completa (99, 100, 101…); cada uno asienta su parte. */
    chargeIn: async (...amounts: number[]) => {
      const [first] = list('payments');
      list('payments').length = 0;
      for (const [index, amount] of amounts.entries()) {
        const id = 99 + index;
        list('payments').push({ ...first, id, amount, transaction_id: `tx-${id}` });
        const sale = await resolvePaymentReceivedSaleFields(prisma, { order_id: ORDER, payment_id: id, amount });
        if (list('invoices').length) {
          list('payments').at(-1)!.gateway_response = withRecognizedSale({}, sale);
          await book(id);
          continue;
        }
        const typed = (type: string) =>
          (sale.tax_breakdown ?? []).filter((r) => r.tax_type === type).reduce((acc, r) => acc + cents(r.tax_amount), 0) / 100;
        post({
          source_type: 'payment.received', source_id: id, description: `Venta POS #${id}`,
          lines: [
            { account_code: '111005', debit_amount: amount, credit_amount: 0 },
            { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: (cents(sale.subtotal_amount) - cents(sale.discount_amount)) / 100 },
            { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: typed('iva') },
            { account_code: '243605', description: 'INC', debit_amount: 0, credit_amount: typed('inc') },
            { account_code: '414505', description: 'Flete', debit_amount: 0, credit_amount: sale.shipping_amount ?? 0 },
            { account_code: '238005', description: 'Propina por pagar', debit_amount: 0, credit_amount: sale.tip_amount },
          ].filter((line) => line.debit_amount || line.credit_amount),
        });
      }
    },
    /**
     * Se factura con saldo pendiente: los pagos `before` asentaron su parte de la venta
     * (99, 100…), la factura asienta solo lo que falta y los `after` la recaudan. Cada uno
     * guarda su parte, como en la mesa: así su asiento lleva solo su propina.
     */
    async chargeAroundInvoice(before: number[], after: number[]): Promise<void> {
      await this.chargeIn(...before);
      const rest = (cents(total) - before.reduce((acc, amount) => acc + cents(amount), 0)) / 100;
      const sale = await resolvePaymentReceivedSaleFields(prisma, { order_id: ORDER, payment_id: 0, amount: rest });
      const typed = (type: string) =>
        (sale.tax_breakdown ?? []).filter((r) => r.tax_type === type).reduce((acc, r) => acc + cents(r.tax_amount), 0) / 100;
      this.invoice(false);
      list('invoices')[0].accounting_status = 'posted';
      post({
        source_type: 'invoice.validated', source_id: list('invoices')[0].id, description: 'Factura',
        lines: [
          { account_code: '130505', description: 'Accounts Receivable', debit_amount: (cents(rest) - cents(sale.tip_amount)) / 100, credit_amount: 0 },
          { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: (cents(sale.subtotal_amount) - cents(sale.discount_amount)) / 100 },
          { account_code: '240802', description: 'IVA', debit_amount: 0, credit_amount: typed('iva') },
          { account_code: '243605', description: 'INC', debit_amount: 0, credit_amount: typed('inc') },
          { account_code: '414505', description: 'Flete', debit_amount: 0, credit_amount: sale.shipping_amount ?? 0 },
        ].filter((line) => line.debit_amount || line.credit_amount),
      });
      for (const [index, amount] of after.entries()) {
        const id = 99 + before.length + index;
        const share = await resolvePaymentReceivedSaleFields(prisma, { order_id: ORDER, payment_id: id, amount });
        await this.pay(amount, id, withRecognizedSale({}, share) as Row);
      }
    },
    /** Devolución de un producto desde la orden, en efectivo, con su asiento (`engine`: el real). */
    returnItem: async (index: number, state = 'partially_refunded', engine = false) => {
      const item = sold.items[index];
      const amount = (cents(item.base) + cents(item.tax)) / 100;
      const line = list('order_items')[index];
      const id = 900 + list('refunds').length;
      list('refunds').push({
        id, order_id: ORDER, payment_id: 99, state: 'completed', amount, notes: null, refund_method: 'cash',
        subtotal_refund: item.base, tax_refund: item.tax, shipping_refund: 0, gateway_response: null,
        refund_items: [{
          order_item_id: line.id, quantity: 1, refund_amount: amount, tax_amount: item.tax,
          order_items: { cancelled_at: null, order_item_taxes: line.order_item_taxes },
        }],
      });
      list('payments')[0].state = state;
      if (engine) {
        await autoEntry.onRefundCompleted({
          refund_id: id, order_id: ORDER, organization_id: ORG, store_id: STORE, amount, subtotal: item.base,
          tax_amount: item.tax, tax_breakdown: [{ tax_type: item.type, tax_amount: item.tax }], shipping: 0,
          refund_method: 'original_payment', effective_channel: 'gateway',
        } as any);
        return;
      }
      post({
        source_type: 'refund.completed', source_id: id, description: `Devolución #${id}`,
        lines: [
          { account_code: '417505', description: 'Devolución en ventas', debit_amount: item.base, credit_amount: 0 },
          { account_code: item.type === 'iva' ? '240802' : '243605', description: 'Impuesto', debit_amount: item.tax, credit_amount: 0 },
          { account_code: '111005', description: 'Reembolso', debit_amount: 0, credit_amount: amount },
        ].filter((row) => row.debit_amount || row.credit_amount),
      });
    },
    /** Devuelve en línea, sin productos, un pago cualquiera. */
    directOf: async (payment_id: number, amount?: number) => {
      const row = list('payments').find((payment) => payment.id === payment_id)!;
      answer.amount = amount ?? row.amount;
      const result = await gateway.refundPayment(row.transaction_id, amount, 'Vex').catch((error) => error);
      answer.amount = undefined;
      await settled();
      return result;
    },
    entries: (source = 'refund.completed') =>
      list('accounting_entries').filter((entry) => entry.source_type === source),
    /** Saldo por cuenta: débitos menos créditos. Las cuentas en cero no salen. */
    balance: (source?: string) => {
      const out: Record<string, number> = {};
      for (const entry of list('accounting_entries')) {
        if (source && entry.source_type !== source) continue;
        for (const line of entry.accounting_entry_lines) {
          const name = GROUP[line.account.code] ?? line.account.code;
          out[name] = (out[name] ?? 0) + cents(line.debit_amount) - cents(line.credit_amount);
        }
      }
      return Object.fromEntries(
        Object.entries(out).filter(([, value]) => value !== 0).map(([key, value]) => [key, value / 100]),
      );
    },
    events: (name: string) => emitter.emit.mock.calls.filter((call) => call[0] === name).map((call) => call[1]),
  };
}
type Harness = ReturnType<typeof build>;
const deliveries = (h: Harness) => h.rows('accounting_entry_failures');

describe('QUI-1397 — devolución directa de un pago en línea', () => {
  it('total sin factura: la venta sale de los libros y el banco baja', async () => {
    const h = build();
    await h.charge();
    expect(h.balance()).toEqual({ banco: 119000, venta: -100000, iva: -19000 });
    await h.direct();
    expect(h.events('refund.completed')).toHaveLength(1);
    expect(h.events('refund.completed')[0]).toMatchObject({
      refund_id: 900, order_id: ORDER, organization_id: ORG, store_id: STORE, amount: 119000,
      subtotal: 100000, tax_amount: 19000, is_full_refund: true, effective_channel: 'gateway',
    });
    expect(h.entries()).toHaveLength(1);
    expect(h.balance()).toEqual({});
    expect(h.rows('refunds')[0]).toMatchObject({ subtotal_refund: 100000, tax_refund: 19000, shipping_refund: 0 });
    expect(deliveries(h)[0].resolved_at).toBeInstanceOf(Date);
  });

  it('total con dos impuestos, envío y propina: cada cuenta queda en cero', async () => {
    const h = build(MIXED);
    await h.charge();
    expect(h.balance()).toMatchObject({ inc: -1600, envio: -10000, propina: -5000 });
    await h.direct();
    expect(h.balance()).toEqual({});
    expect(h.rows('refunds')[0]).toMatchObject({
      subtotal_refund: 53333.33, tax_refund: 7933.33, shipping_refund: 11900,
    });
  });

  it.each([
    ['sin factura', false, SIMPLE, 20000],
    ['con factura', true, SIMPLE, 20000],
    ['sin factura, con descuento', false, DISCOUNTED, 33333.33],
    ['sin factura, dos impuestos, envío y propina', false, MIXED, 12345.67],
    ['con factura, dos impuestos, envío y propina', true, MIXED, 12345.67],
  ])('parcial y nuevo cobro (%s): cobro + devolución + cobro = un solo cobro', async (_n, invoiced, sold, value) => {
    const h = build(sold);
    if (invoiced) h.invoice();
    await h.charge();
    const once = h.balance();
    await h.direct(value);
    expect(h.entries()).toHaveLength(1);
    expect(h.balance('refund.completed').banco).toBe(-value);
    // El pedido lo vuelve a deber: los reportes conservan la venta.
    expect(h.rows('refunds')[0].subtotal_refund ?? 0).toBe(0);
    if (invoiced) expect(h.balance().venta).toBe(once.venta);
    await h.pay(value);
    expect(h.balance()).toEqual(once);
  });

  // Venta de 119.000; se devuelven 20.000 y el pedido los vuelve a deber.
  it.each([
    ['con factura, vuelven a cartera', 'invoice', { banco: 99000, venta: -100000, iva: -19000, cartera: 20000 }],
    ['sin factura, bajan la venta', 'none', { banco: 99000, venta: -83193.28, iva: -15806.72 }],
    ['a crédito, bajan la venta', 'credit', { banco: 99000, venta: -83193.28, iva: -15806.72 }],
  ])('devolver una parte %s', async (_name, sold, books) => {
    const h = build(sold === 'credit' ? { ...SIMPLE, payment_form: '2' } : SIMPLE);
    if (sold === 'invoice') h.invoice();
    if (sold === 'credit') h.creditSale();
    await h.charge();
    await h.direct(20000);
    expect(h.balance()).toEqual(books);
  });

  it('dos parciales que devuelven todo: queda en cero, con y sin factura', async () => {
    for (const invoiced of [false, true]) {
      const h = build(MIXED);
      if (invoiced) h.invoice();
      await h.charge();
      await h.direct(30000);
      h.rows('payments')[0].state = 'succeeded';
      await h.direct(h.total - 30000);
      expect(h.entries()).toHaveLength(2);
      expect(h.rows('orders')[0].state).toBe('refunded');
      expect(h.balance()).toEqual({});
    }
  });

  it.each([['asentada', true], ['sin asiento propio', false]])(
    'la nota crédito de la factura (%s) después de devolver no resta la venta otra vez',
    async (_name, posted) => {
      const h = build();
      if (posted) h.invoice();
      await h.charge();
      if (!posted) h.invoice(false);
      await h.direct();
      expect(h.balance()).toEqual({});
      await h.creditNote();
      expect(h.balance()).toEqual({});
    },
  );

  it('un pago con billetera no se devuelve por aquí: ni asiento ni reembolso hecho', async () => {
    const h = build();
    await h.charge();
    h.rows('payments')[0].method = 'wallet';
    const books = h.balance();
    const result = await h.direct();
    expect(result).toMatchObject({ success: false, status: 'failed' });
    expect(result.message).toContain('desde su orden');
    expect(h.rows('refunds')[0].state).toBe('failed');
    expect(h.entries()).toHaveLength(0);
    expect(deliveries(h)).toHaveLength(0);
    expect(h.balance()).toEqual(books);
  });

  describe('con factura y centavos pagados de más', () => {
    it.each([0.01, 0.05])('sobran %s: devolver un pago deja debiendo y el nuevo cobro lo completa', async (extra) => {
      const h = build();
      h.invoice();
      await h.chargeIn(59500, 59500 + extra);
      const once = h.balance();
      await h.directOf(99);
      expect(h.rows('refunds')[0].gateway_response.returned_charge).toMatchObject({ amount: 59500, left_debt: true });
      // El pedido sigue vendido: los reportes no lo restan.
      expect(reported(h)).toBe(0);
      h.rows('payments')[0].state = 'refunded';
      await h.pay(59500);
      expect(h.balance()).toEqual(once);
    });

    it('devolver los dos pagos deja todo en cero', async () => {
      const h = build();
      h.invoice();
      await h.chargeIn(59500, 59500.01);
      await h.directOf(99);
      h.rows('payments')[0].state = 'refunded';
      await h.directOf(100);
      expect(h.balance()).toEqual({});
    });
  });

  describe.each([['sin factura', false], ['con factura', true]])('mesa pagada de más en línea (%s)', (_n, invoiced) => {
    /** Otro comensal pagó en línea: quedó por conciliar, sin asiento. */
    const table = async (extra: number) => {
      const h = build();
      if (invoiced) h.invoice();
      await h.charge();
      h.rows('payments').push({
        ...h.rows('payments')[0], id: 101, amount: extra, transaction_id: 'tx-101',
        gateway_response: { reconciliation_required: true, reconciliation_reason: 'table_overpaid' },
      });
      return h;
    };

    it.each([['el asentado', 100, 101], ['el que sobra', 101, 100]])(
      'pagada dos veces: devolver %s no resta la venta; devolver también el otro, sí',
      async (_which, first, second) => {
        const h = await table(119000);
        const once = h.balance();
        await h.directOf(first);
        expect(h.rows('orders')[0].state).not.toBe('refunded');
        expect(h.balance()).toEqual(once);
        expect(reported(h)).toBe(0);
        await h.directOf(second);
        expect(h.rows('orders')[0].state).toBe('refunded');
        expect(h.balance()).toEqual({});
        expect(reported(h)).toBe(119000);
      },
    );

    it('sobran 20.000: devolver el asentado deshace solo lo que el pedido vuelve a deber', async () => {
      const h = await table(20000);
      const once = h.balance();
      await h.directOf(100);
      expect(h.rows('refunds')[0].gateway_response).toMatchObject({
        unbooked_amount: 20000, returned_charge: { amount: 99000, left_debt: true },
      });
      expect(h.balance('refund.completed').banco).toBe(-99000);
      expect(reported(h)).toBe(0);
      await h.pay(99000, 102);
      expect(h.balance()).toEqual(once);
    });

    it('sobran 20.000: devolver los dos deja todo en cero', async () => {
      const h = await table(20000);
      await h.directOf(100);
      await h.directOf(101);
      expect(h.rows('orders')[0].state).toBe('refunded');
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(119000);
    });

    it('devuelto el asentado, una parte del otro queda debiendo y el nuevo cobro la completa', async () => {
      const h = await table(119000);
      const once = h.balance();
      await h.directOf(100);
      await h.directOf(101, 20000);
      expect(h.balance().banco).toBe(99000);
      if (invoiced) expect(h.balance()).toMatchObject({ venta: once.venta, cartera: 20000 });
      await h.pay(20000, 102);
      expect(h.balance()).toEqual(once);
    });
  });

  describe.each([['sin factura', false], ['con factura', true]])('pendiente y cerrada a mano (%s)', (_n, invoiced) => {
    const start = async (charged: number[], unbooked?: number) => {
      const h = build();
      if (invoiced) h.invoice();
      await h.chargeIn(...charged);
      if (unbooked) {
        h.rows('payments').push({
          ...h.rows('payments')[0], id: 101, amount: unbooked, transaction_id: 'tx-101',
          gateway_response: { reconciliation_required: true, reconciliation_reason: 'table_overpaid' },
        });
      }
      return h;
    };
    const byHand = async (h: Harness, payment_id: number, channel?: RefundPayoutChannel) => {
      h.answer.status = 'pending';
      await h.directOf(payment_id);
      h.answer.status = 'succeeded';
      const closed = await h.resolve('completed', h.rows('refunds').at(-1)!.id, channel);
      expect(closed).not.toBeInstanceOf(Error);
    };
    const state = (h: Harness) => h.rows('orders')[0].state;
    const payments = (h: Harness) => Object.fromEntries(h.rows('payments').map((row) => [row.id, row.state]));

    it.each([
      ['119.000', 'el asentado', 119000, 99, 101, 0],
      ['119.000', 'el que sobra', 119000, 101, 99, 0],
      ['20.000', 'el asentado', 20000, 99, 101, 99000],
      ['20.000', 'el que sobra', 20000, 101, 99, 0],
    ])('otro pago de %s: devolver %s conserva la venta, igual que si la pasarela confirma', async (_o, _w, extra, first, second, owed) => {
      const h = await start([119000], extra);
      const confirmed = await start([119000], extra);
      const once = h.balance();
      await byHand(h, first);
      await confirmed.directOf(first);
      expect(state(h)).toBe('finished');
      expect(h.balance()).toEqual(confirmed.balance());
      expect(h.balance('refund.completed').banco ?? 0).toBe(owed ? -owed : 0);
      if (!owed) expect(h.balance()).toEqual(once);
      expect(reported(h)).toBe(0);
      expect(h.events('refund.completed')[0].is_full_refund).toBe(false);
      expect(h.events('order.status_changed')).toHaveLength(0);
      expect(payments(h)).toEqual({ [first]: 'refunded', [second]: 'succeeded' });
      // El otro pago se puede devolver después y ahí sí se cierra la venta.
      expect(await h.directOf(second)).toMatchObject({ status: 'succeeded' });
      expect(state(h)).toBe('refunded');
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(119000);
    });

    it.each([[119000], [20000]])('otro pago de %s: devolver los dos a mano cierra la venta en cero', async (extra) => {
      for (const [first, second] of [[99, 101], [101, 99]]) {
        const h = await start([119000], extra);
        await byHand(h, first);
        await byHand(h, second);
        expect(state(h)).toBe('refunded');
        expect(payments(h)).toEqual({ 99: 'refunded', 101: 'refunded' });
        expect(h.balance()).toEqual({});
        expect(reported(h)).toBe(119000);
      }
    });

    it('devolver, volver a cobrar y devolver otra vez no cierra la orden si queda dinero en la tienda', async () => {
      const h = await start([59500, 59500]);
      await h.directOf(100);
      await h.pay(59500, 101);
      await byHand(h, 101);
      expect(state(h)).toBe('finished');
      expect(payments(h)).toMatchObject({ 99: 'succeeded', 101: 'refunded' });
      expect(h.balance()).toEqual(
        invoiced
          ? { banco: 59500, venta: -100000, iva: -19000, cartera: 59500 }
          : { banco: 59500, venta: -50000, iva: -9500 },
      );
      await byHand(h, 99);
      expect(state(h)).toBe('refunded');
      expect(h.balance()).toEqual({});
    });

    it('entregada por transferencia, el otro pago también conserva la venta', async () => {
      const h = await start([119000], 119000);
      const once = h.balance();
      await byHand(h, 99, RefundPayoutChannel.BANK_TRANSFER);
      expect(state(h)).toBe('finished');
      expect(h.balance()).toEqual(once);
    });

    it('pagada solo en parte: devolver a mano todo lo pagado queda igual que si la pasarela confirma', async () => {
      const h = await start([100000]);
      const confirmed = await start([100000]);
      await byHand(h, 99);
      await confirmed.directOf(99);
      expect(state(h)).toBe(state(confirmed));
      expect(h.balance()).toEqual(confirmed.balance());
      expect(h.balance().banco).toBeUndefined();
      expect(reported(h)).toBe(reported(confirmed));
    });

    it('un solo pago devuelto completo deja la orden «Reembolsada»', async () => {
      const h = await start([119000]);
      await byHand(h, 99);
      expect(state(h)).toBe('refunded');
      expect(payments(h)).toEqual({ 99: 'refunded' });
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(119000);
      expect(h.events('refund.completed')[0].is_full_refund).toBe(true);
      expect(h.events('order.status_changed')).toHaveLength(1);
    });
  });

  it('una venta a crédito con abonos en Cartera no pasa a «Reembolsada» al cerrar a mano la de un pago', async () => {
    const h = build({ ...SIMPLE, payment_form: '2' });
    h.creditSale();
    // 60.000 entraron por Cartera (no son un pago de la orden) y 59.000 en línea.
    Object.assign(h.rows('payments')[0], { amount: 59000 });
    h.answer.status = 'pending';
    await h.direct();
    await h.resolve('completed');
    expect(h.rows('refunds')[0].state).toBe('completed');
    expect(h.rows('orders')[0].state).toBe('finished');
  });

  it('dos devoluciones con sus dos cobros: sigue siendo un solo cobro', async () => {
    for (const invoiced of [false, true]) {
      const h = build(MIXED);
      if (invoiced) h.invoice();
      await h.charge();
      const once = h.balance();
      await h.direct(10000.01);
      await h.pay(10000.01, 101);
      h.rows('payments')[0].state = 'succeeded';
      await h.direct(7777.77);
      await h.pay(7777.77, 102);
      expect(h.entries()).toHaveLength(2);
      expect(h.balance()).toEqual(once);
    }
  });

  it('se factura entre la devolución y el nuevo cobro: la venta queda una vez', async () => {
    const h = build();
    await h.charge();
    const once = h.balance();
    await h.direct(20000);
    h.invoice(false);
    await h.pay(20000);
    expect(h.balance()).toEqual(once);
  });

  it('con retención: sale el dinero y la retención se reversa aparte', async () => {
    const h = build({ ...SIMPLE, withheld: 2500 });
    await h.charge();
    await h.direct();
    expect(h.balance('refund.completed')).toEqual({ banco: -116500, retencion: -2500, venta: 100000, iva: 19000 });
    expect(h.events('refund.completed')[0].amount).toBe(116500);
    expect(h.balance()).toEqual({});
  });

  it('el dinero que nunca se asentó como venta no la resta', async () => {
    const h = build();
    await h.charge();
    // Entraron 5.000 de más, por conciliar.
    Object.assign(h.rows('payments')[0], { amount: 124000, gateway_response: { overpaid_amount: 5000 } });
    await h.direct();
    expect(h.balance('refund.completed')).toEqual({ banco: -119000, venta: 100000, iva: 19000 });
    // El subtotal trae los 5.000; con esta marca, reportes e IVA los descuentan.
    expect(h.rows('refunds')[0]).toMatchObject({
      subtotal_refund: 105000, tax_refund: 19000, gateway_response: { unbooked_amount: 5000 },
    });
  });

  it('el sobrante de un crédito, que tiene su propio asiento, no va en este', async () => {
    const h = build({ ...SIMPLE, payment_form: '2' });
    h.creditSale();
    await h.charge();
    Object.assign(h.rows('payments')[0], {
      amount: 124000, gateway_response: { applied_amount: 119000, reconciliation_required: true },
    });
    await h.direct();
    expect(h.balance('refund.completed').banco).toBe(-119000);
  });

  it.each([
    ['Stripe o PayPal no dicen cuánto', 'succeeded', 1],
    ['en proceso', 'pending', 0],
    ['rechazada', 'failed', 0],
    ['sin respuesta', 'throws', 0],
  ])('%s: %s → %d asientos', async (_name, status, count) => {
    const h = build();
    await h.charge();
    h.answer.status = status;
    h.answer.reports = false;
    await h.direct();
    expect(h.entries()).toHaveLength(count);
    expect(h.events('refund.completed')).toHaveLength(count);
    expect(deliveries(h)).toHaveLength(count);
    if (count) expect(h.balance()).toEqual({});
  });

  it('en proceso: se registra al confirmarla, una vez, aunque se repita el aviso y el cierre', async () => {
    const h = build(MIXED);
    await h.charge();
    h.answer.status = 'pending';
    await h.direct();
    await Promise.all([h.notice(), h.notice()]);
    expect(h.entries()).toHaveLength(0);
    const closed = await Promise.all([h.resolve('completed'), h.resolve('completed')]);
    await h.notice();
    expect(closed.filter((result) => !(result instanceof Error))).toHaveLength(1);
    expect(h.entries()).toHaveLength(1);
    expect(h.balance()).toEqual({});
  });

  it('parcial en proceso, cerrada a mano: queda debiendo y el nuevo cobro la completa', async () => {
    for (const invoiced of [false, true]) {
      const h = build();
      if (invoiced) h.invoice();
      await h.charge();
      const once = h.balance();
      h.answer.status = 'pending';
      await h.direct(20000);
      await h.resolve('completed');
      expect(h.balance('refund.completed').banco).toBe(-20000);
      await h.pay(20000);
      expect(h.balance()).toEqual(once);
    }
  });

  it('cerrada a mano por transferencia: el asiento lo dice, también si vuelve a cartera', async () => {
    for (const invoiced of [false, true]) {
      const h = build();
      if (invoiced) h.invoice();
      await h.charge();
      h.answer.status = 'pending';
      await h.direct(20000);
      await h.resolve('completed', 900, RefundPayoutChannel.BANK_TRANSFER);
      const payout = h.entries()[0].accounting_entry_lines.find((line: Row) => line.credit_amount > 0);
      expect(payout).toMatchObject({ description: 'Transferencia bancaria al cliente', credit_amount: 20000 });
    }
  });

  it('en proceso y al final no salió: sin asiento', async () => {
    const h = build();
    await h.charge();
    h.answer.status = 'pending';
    await h.direct();
    await h.resolve('failed');
    expect(h.entries()).toHaveLength(0);
    expect(deliveries(h)).toHaveLength(0);
  });

  it('dos pedidos a la vez: una devolución y un asiento', async () => {
    const h = build();
    await h.charge();
    await Promise.all([h.direct(), h.direct()]);
    expect(h.processor.refundPayment).toHaveBeenCalledTimes(1);
    expect(h.entries()).toHaveLength(1);
  });

  it('si contabilidad falla, la devolución queda hecha y el asiento sale al reintentar, una vez', async () => {
    const h = build();
    await h.charge();
    h.ledgerDown(true);
    expect(await h.direct()).toMatchObject({ status: 'succeeded' });
    expect(h.rows('refunds')[0].state).toBe('completed');
    expect(h.entries()).toHaveLength(0);
    expect(h.retries).toEqual([deliveries(h)[0].id]);
    h.ledgerDown(false);
    await h.delivery.deliver(h.retries[0]);
    await h.delivery.deliver(h.retries[0]);
    expect(h.entries()).toHaveLength(1);
    expect(h.balance()).toEqual({});
  });

  describe.each([['sin factura', false], ['con factura', true]])('dos devoluciones cuyo asiento falló (%s)', (_n, invoiced) => {
    const returnBoth = async (amounts: [number, number], down: boolean | number) => {
      const h = build();
      if (invoiced) h.invoice();
      await h.chargeIn(...amounts);
      h.ledgerDown(down);
      await h.directOf(99);
      h.rows('payments')[0].state = 'refunded';
      await h.directOf(100);
      expect(h.rows('orders')[0].state).toBe('refunded');
      return h;
    };
    const pending = (h: Harness) => deliveries(h).filter((row) => !row.resolved_at).map((row) => row.source_id);

    it.each([
      ['la primera', [0, 1]],
      ['la última', [1, 0]],
    ])('reintentar antes %s deja todo en cero', async (_name, order) => {
      const h = await returnBoth([59500, 59500], true);
      expect(pending(h)).toEqual([900, 901]);
      h.ledgerDown(false);
      for (const index of order) await h.delivery.deliver(deliveries(h)[index].id);
      expect(h.entries()).toHaveLength(2);
      expect(pending(h)).toEqual([]);
      expect(h.balance()).toEqual({});
    });

    it('si solo falla la primera, la última la espera y al reintentar salen las dos', async () => {
      const h = await returnBoth([20000, 99000], 900);
      expect(h.entries()).toHaveLength(0);
      expect(pending(h)).toEqual([900, 901]);
      expect(h.retries).toContain(deliveries(h)[1].id);
      await expect(h.delivery.deliver(deliveries(h)[1].id)).rejects.toThrow('devolución anterior');
      h.ledgerDown(false);
      await h.delivery.deliver(deliveries(h)[1].id);
      expect(h.entries()).toHaveLength(2);
      expect(pending(h)).toEqual([]);
      expect(h.balance()).toEqual({});
    });
  });

  describe('facturada con saldo pendiente: devolver todo cierra también la cartera reabierta', () => {
    const settle = async (h: Harness, ids: number[]) => {
      for (const id of ids) {
        await h.directOf(id);
        h.rows('payments').find((row) => row.id === id)!.state = 'refunded';
      }
      expect(h.rows('orders')[0].state).toBe('refunded');
    };
    const permute = (ids: number[]): number[][] =>
      ids.length < 2 ? [ids] : ids.flatMap((id) => permute(ids.filter((row) => row !== id)).map((rest) => [id, ...rest]));

    it.each(permute([99, 100]))('dos pagos, uno antes y otro después de la factura: %s y luego %s', async (...ids) => {
      const h = build();
      await h.chargeAroundInvoice([59500], [59500]);
      expect(h.balance()).toEqual({ banco: 119000, venta: -100000, iva: -19000 });
      await settle(h, ids);
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(119000);
    });

    describe.each([['un pago antes', [30000], [40000]], ['dos pagos antes', [30000, 40000], []]])(
      'tres pagos con IVA, consumo y envío (%s)',
      (_n, before, after) => {
        it.each(permute([99, 100, 101]))('orden %s, %s, %s', async (...ids) => {
          const h = build({ ...MIXED, tip: 0 });
          await h.chargeAroundInvoice(before, [...after, (cents(h.total) - 7000000) / 100]);
          await settle(h, ids);
          expect(h.balance()).toEqual({});
          expect(reported(h)).toBe(h.total);
        });
      },
    );

    it('si lo reabierto ya se volvió a pagar, no se cierra otra vez', async () => {
      const h = build();
      await h.chargeAroundInvoice([59500], [59500]);
      await h.directOf(100);
      h.rows('payments')[1].state = 'refunded';
      await h.pay(59500, 101);
      await settle(h, [99, 101]);
      expect(h.balance()).toEqual({});
    });

    it('si falla el asiento de la primera, la que cierra la venta la espera', async () => {
      const h = build();
      await h.chargeAroundInvoice([59500], [59500]);
      h.ledgerDown(900);
      await settle(h, [100, 99]);
      expect(h.entries()).toHaveLength(0);
      h.ledgerDown(false);
      await h.delivery.deliver(deliveries(h)[1].id);
      expect(h.balance()).toEqual({});
    });

    it.each([
      ['antes de devolver', 0, [100, 99]], ['entre las dos', 1, [100, 99]], ['al final', 2, [100, 99]],
      ['antes de devolver', 0, [99, 100]], ['entre las dos', 1, [99, 100]], ['al final', 2, [99, 100]],
    ])('con nota crédito total %s (orden %#): todo en cero', async (_n, at, ids) => {
      const h = build();
      await h.chargeAroundInvoice([59500], [59500]);
      for (const [index, id] of ids.entries()) {
        if (index === at) await h.creditNote();
        await h.directOf(id);
        h.rows('payments').find((row) => row.id === id)!.state = 'refunded';
      }
      if (at === 2) await h.creditNote();
      expect(h.balance()).toEqual({});
    });

    // La nota va con cada respuesta posible; lo que ya se volvió a pagar no cuenta como devuelto.
    describe.each([['sin respuesta', undefined], ['incluida', true], ['separada', false]])(
      'devuelto el pago anterior a la factura y vuelto a cobrar, nota crédito total (%s)',
      (_n, is_included) => {
        const answers = is_included === undefined ? [] : [{ refund_id: 900, is_included }];
        it.each([
          ['un cobro', SIMPLE, [59500], [59500], [59500]],
          ['dos cobros', SIMPLE, [59500], [59500], [20000, 39500]],
          ['otro reparto', SIMPLE, [30000], [40000, 49000], [30000]],
          ['con propina', { ...SIMPLE, tip: 5000 }, [62000], [62000], [62000]],
          ['con propina y saldo por pagar', { ...SIMPLE, tip: 5000 }, [62000], [20000], [62000]],
        ] as [string, Sale, number[], number[], number[]][])('%s: resta toda la venta y devolver todo cierra en cero', async (_c, sold, before, after, again) => {
          const h = build(sold);
          await h.chargeAroundInvoice(before, after);
          const booked = h.balance();
          await h.directOf(99);
          h.rows('payments')[0].state = 'refunded';
          const next = 99 + before.length + after.length;
          for (const [index, amount] of again.entries()) await h.pay(amount, next + index);
          expect(h.balance()).toEqual(booked);
          await h.creditNote(undefined, answers);
          const noted = h.balance();
          expect([noted.venta, noted.iva]).toEqual([undefined, undefined]);
          expect(noted.banco).toBe(booked.banco);
          await settle(h, h.rows('payments').slice(1).map((row) => row.id));
          expect(h.balance()).toEqual({});
        });

        it('repagada solo en parte: la nota resta lo que queda de la venta', async () => {
          const h = build();
          await h.chargeAroundInvoice([59500], [59500]);
          await h.directOf(99);
          await h.pay(20000, 101);
          await h.creditNote(undefined, answers);
          const { banco, venta, iva } = h.balance();
          expect([banco, venta, iva]).toEqual([79500, undefined, undefined]);
        });
      },
    );

    // Factura de contado sin cobrar, de la que solo se pagaron 100.000: los 19.000 nunca entraron.
    it.each([[[100000]], [[20000, 80000]], [[80000, 20000]], [[30000, 30000, 40000]]])(
      'pagada en parte (%j): la cartera final no depende de cómo se pagó',
      async (amounts) => {
        const h = build();
        await h.chargeAroundInvoice([], amounts);
        await settle(h, amounts.map((_, index) => 99 + index));
        const { banco, cartera, venta, iva } = h.balance();
        expect(banco).toBeUndefined();
        expect(cartera).toBe(19000);
        expect(Math.abs(cents(iva) + 303361)).toBeLessThanOrEqual(1);
        expect(cents(venta) + cents(iva)).toBe(-1900000);
      },
    );
  });

  /** Lo que restan los reportes: las columnas de todas las devoluciones. */
  const reported = (h: Harness) =>
    h.rows('refunds').reduce(
      (sum, row) => sum + cents(row.subtotal_refund) + cents(row.tax_refund) + cents(row.shipping_refund), 0,
    ) / 100;
  const EXEMPT_AND_VAT: Sale = {
    items: [
      { base: 59500, tax: 0, type: 'iva', rate: 0 },
      { base: 50000, tax: 9500, type: 'iva', rate: 0.19 },
    ],
  };
  const VAT_AND_INC: Sale = {
    items: [
      { base: 33333.33, tax: 6333.33, type: 'iva', rate: 0.19 },
      { base: 20000, tax: 1600, type: 'inc', rate: 0.08 },
    ],
  };
  const WITH_SHIPPING: Sale = {
    items: [
      { base: 50000, tax: 9500, type: 'iva', rate: 0.19 },
      { base: 50000, tax: 9500, type: 'iva', rate: 0.19 },
    ],
    shipping: 11900, shipping_tax: 1900,
  };

  describe.each([['sin factura', false], ['con factura', true]])('después de devolver un producto (%s)', (_n, invoiced) => {
    // El producto devuelto en efectivo y los pagos en línea que devuelven el resto.
    it.each([
      ['exento + IVA', EXEMPT_AND_VAT, 0, [59500], { tax_refund: 9500, shipping_refund: 0 }],
      ['IVA + impuesto al consumo', VAT_AND_INC, 0, [21600], { tax_refund: 1600, shipping_refund: 0 }],
      ['con envío', WITH_SHIPPING, 0, [71400], { tax_refund: 9500, shipping_refund: 11900 }],
      ['exento + IVA, el resto en dos pagos', EXEMPT_AND_VAT, 0, [29750, 29750], null],
      ['queda solo el exento, en dos pagos', EXEMPT_AND_VAT, 1, [20000, 39500], null],
      ['con envío, el resto en dos pagos', WITH_SHIPPING, 1, [33333.33, 38066.67], null],
    ])('devolver en línea el resto deja todo en cero: %s', async (_case, sold, item, online, columns) => {
      for (const state of ['partially_refunded', 'succeeded']) {
        const h = build(sold);
        if (invoiced) h.invoice();
        const cash = (cents(h.total) - online.reduce((sum, value) => sum + cents(value), 0)) / 100;
        await h.chargeIn(cash, ...online);
        await h.returnItem(item, state);
        for (const [index] of online.entries()) await h.directOf(100 + index);
        expect(h.rows('orders')[0].state).toBe('refunded');
        expect(h.balance()).toEqual({});
        expect(reported(h)).toBe(h.total);
        const taxes = h.rows('refunds').reduce((sum, row) => sum + cents(row.tax_refund), 0) / 100;
        expect(taxes).toBe(h.tax);
        if (columns) expect(h.rows('refunds')[1]).toMatchObject(columns);
      }
    });

    it('si el pedido vuelve a deber, el nuevo cobro asienta lo mismo que se deshizo', async () => {
      const h = build(EXEMPT_AND_VAT);
      if (invoiced) h.invoice();
      await h.chargeIn(59500, 20000, 39500);
      await h.returnItem(1, 'succeeded');
      const once = h.balance();
      expect(once).toEqual({ banco: 59500, venta: -59500 });
      await h.directOf(100);
      // Lo que queda no tiene IVA: devolverlo no lo toca.
      expect(h.balance().iva).toBeUndefined();
      await h.pay(12000.01, 102);
      await h.pay(7999.99, 103);
      expect(h.balance()).toEqual(once);
    });
  });

  describe.each([['sin factura', false], ['con factura', true]])('primero un pago en línea y después un producto (%s)', (_n, invoiced) => {
    it.each([
      ['el producto exento', EXEMPT_AND_VAT, 0],
      ['el producto con IVA, que ya se había devuelto en parte', EXEMPT_AND_VAT, 1],
      ['uno de dos impuestos', VAT_AND_INC, 0],
      ['con envío', WITH_SHIPPING, 0],
    ])('la última devolución queda registrada y todo cierra en cero: %s', async (_case, sold, item) => {
      const h = build(sold);
      if (invoiced) h.invoice();
      const cash = (cents(sold.items[item].base) + cents(sold.items[item].tax)) / 100;
      const half = Math.floor((cents(h.total) - cents(cash)) / 2) / 100;
      const rest = (cents(h.total) - cents(cash) - cents(half)) / 100;
      await h.chargeIn(cash, half, rest);
      await h.directOf(100);
      await h.returnItem(item, 'succeeded');
      expect(await h.directOf(101)).not.toBeInstanceOf(Error);
      expect(h.rows('orders')[0].state).toBe('refunded');
      expect(h.entries()).toHaveLength(3);
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(h.total);
      const rows = h.rows('refunds');
      expect(rows.reduce((sum, row) => sum + cents(row.tax_refund), 0) / 100).toBe(h.tax);
      expect(rows.every((row) => row.subtotal_refund >= 0 && row.tax_refund >= 0 && row.shipping_refund >= 0)).toBe(true);
    });
  });

  it('la última devolución cabe en la propina, pero cierra la venta: todo queda en cero', async () => {
    const h = build({ items: [WITH_SHIPPING.items[0], WITH_SHIPPING.items[0]], tip: 10000 });
    await h.chargeIn(62119.01, 66880.99);
    await h.directOf(100);
    await h.returnItem(1, 'succeeded');
    await h.directOf(99, 2619.01);
    expect(h.rows('orders')[0].state).toBe('refunded');
    expect(h.balance()).toEqual({});
    expect(reported(h)).toBe(119000);
  });

  it('la corrección del impuesto va en su propia línea y el banco baja solo lo que salió', async () => {
    const h = build(EXEMPT_AND_VAT);
    await h.chargeIn(59500, 29750, 29750);
    await h.directOf(100);
    await h.returnItem(1, 'succeeded');
    await h.directOf(101);
    const lines = h.entries().at(-1)!.accounting_entry_lines as Row[];
    expect(lines.map((line) => [line.account.code, line.debit_amount, line.credit_amount])).toEqual([
      ['417505', 32125, 0],
      ['240802', 0, 2375],
      ['111005', 0, 29750],
    ]);
  });

  it.each([['sin factura', false], ['con factura', true]])(
    'la propina no se devuelve dos veces y los reportes restan toda la venta (%s)',
    async (_name, invoiced) => {
      const h = build({ ...SIMPLE, tip: 10000 });
      if (invoiced) h.invoice();
      await h.chargeIn(64500, 64500);
      await h.directOf(99);
      await h.directOf(100, 8000);
      h.rows('payments')[1].state = 'succeeded';
      await h.directOf(100, 56500);
      expect(h.rows('orders')[0].state).toBe('refunded');
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(119000);
    },
  );

  it.each([['sin factura', false], ['con factura', true]])(
    'devuelta la propina, otra devolución y su nuevo cobro ya no la tocan (%s)',
    async (_name, invoiced) => {
      const h = build(MIXED);
      if (invoiced) h.invoice();
      await h.charge();
      await h.direct(5000);
      const once = h.balance();
      expect(once.propina).toBeUndefined();
      h.rows('payments')[0].state = 'succeeded';
      await h.direct(20000);
      expect(h.balance().propina).toBeUndefined();
      await h.pay(20000);
      expect(h.balance()).toEqual(once);
      for (const [id, amount] of [[100, h.total - 25000], [101, 20000]]) {
        h.rows('payments').find((row) => row.id === id)!.state = 'succeeded';
        await h.directOf(id, Math.round(amount * 100) / 100);
      }
      expect(h.balance()).toEqual({});
      expect(reported(h)).toBe(73166.66);
    },
  );

  it.each([['repagada', true], ['sin repagar', false]])(
    'nota crédito de un producto después de una devolución en línea %s: el producto se resta una vez',
    async (_name, repaid) => {
      const h = build({ items: WITH_SHIPPING.items });
      await h.charge();
      await h.direct(20000);
      if (repaid) await h.pay(20000);
      h.invoice(false);
      Object.assign(h.rows('invoices')[0], { accounting_status: 'not_applicable' });
      const before = h.balance();
      await h.creditNote(0);
      await h.returnItem(0, 'partially_refunded', true);
      const after = h.balance();
      expect(after['280505']).toBeUndefined();
      expect(['banco', 'venta', 'iva'].map((name) => cents(after[name]) - cents(before[name]))).toEqual([
        -5950000, 5000000, 950000,
      ]);
    },
  );

  // La factura sale después del cobro, así que la venta la asentó el cobro.
  describe.each([
    ['la incluye', true],
    ['no la incluye', false],
    ['sin respuesta', undefined],
  ])('devolución en línea de 20.000 y después nota crédito (%s)', (_n, is_included) => {
    const answers = is_included === undefined ? [] : [{ refund_id: 900, is_included }];
    const start = async (repaid: number[], invoicedAfter = false) => {
      const h = build({ items: WITH_SHIPPING.items });
      const invoice = () => {
        h.invoice(false);
        Object.assign(h.rows('invoices')[0], { accounting_status: 'not_applicable' });
        if (invoicedAfter) h.rows('invoices')[0].created_at = new Date(Date.now() + 1);
      };
      await h.charge();
      if (!invoicedAfter) invoice();
      await h.direct(20000);
      if (invoicedAfter) invoice();
      for (const [index, amount] of repaid.entries()) await h.pay(amount, 101 + index);
      h.rows('payments')[0].state = 'succeeded';
      return h;
    };

    it.each([
      ['sin repagar', [], 99000],
      ['repagada en parte', [8000], 107000],
      ['repagada', [20000], 119000],
      ['repagada en dos pagos', [12000.01, 7999.99], 119000],
    ])('total, %s: la nota resta lo que queda de la venta y al devolver todo cierra en cero', async (_c, repaid, sold) => {
      const h = await start(repaid);
      expect(h.balance().banco).toBe(sold);
      await h.creditNote(undefined, answers);
      expect(h.balance()).toEqual({ banco: sold, '280505': -sold });
      await h.direct(99000);
      for (const index of repaid.keys()) await h.directOf(101 + index);
      expect(h.balance()).toEqual({});
    });

    it('total, repagada: devolver primero el pago nuevo también cierra en cero', async () => {
      const h = await start([20000]);
      await h.creditNote(undefined, answers);
      await h.directOf(101);
      await h.direct(99000);
      expect(h.balance()).toEqual({});
    });

    it('de un producto, repagada: el producto se resta una vez', async () => {
      const h = await start([20000]);
      await h.creditNote(0, answers);
      expect(h.balance()).toEqual({ banco: 119000, venta: -50000, iva: -9500, '280505': -59500 });
      await h.returnItem(0, 'partially_refunded', true);
      expect(h.balance()).toEqual({ banco: 59500, venta: -50000, iva: -9500 });
    });

    it('de un producto, sin repagar: lo que se resta es lo que salió', async () => {
      const h = await start([]);
      await h.creditNote(0, answers);
      await h.returnItem(0, 'partially_refunded', true);
      const after = h.balance();
      expect(after.banco).toBe(39500);
      expect(after['280505']).toBeUndefined();
      expect(cents(after.venta) + cents(after.iva)).toBe(-3950000);
    });

    if (is_included === undefined) {
      it.each([['sin repagar', [], 99000], ['repagada', [20000], 119000]])(
        'factura emitida después de la devolución, %s: también cierra en cero',
        async (_c, repaid, sold) => {
          const h = await start(repaid, true);
          await h.creditNote();
          expect(h.balance()).toEqual({ banco: sold, '280505': -sold });
          await h.direct(99000);
          if (repaid.length) await h.directOf(101);
          expect(h.balance()).toEqual({});
        },
      );
    }
  });

  it('dos pagos: el segundo cobro de la venta no cuenta como repago de la devolución del primero', async () => {
    const h = build({ items: WITH_SHIPPING.items });
    await h.chargeIn(40000, 60000);
    h.invoice(false);
    Object.assign(h.rows('invoices')[0], { accounting_status: 'not_applicable' });
    await h.directOf(99);
    await h.pay(19000, 101);
    await h.creditNote(undefined, [{ refund_id: 900, is_included: true }]);
    expect(h.balance()).toEqual({ banco: 79000, '280505': -79000 });
  });

  it('nota crédito total sin respuesta después de devolver un producto: resta solo lo que queda', async () => {
    const h = build({ items: WITH_SHIPPING.items });
    await h.charge();
    h.invoice(false);
    Object.assign(h.rows('invoices')[0], { accounting_status: 'not_applicable' });
    await h.returnItem(0, 'partially_refunded', true);
    await h.creditNote();
    expect(h.balance()).toEqual({ banco: 59500, '280505': -59500 });
    await h.returnItem(1, 'refunded', true);
    expect(h.balance()).toEqual({});
  });

  // Mesa de 119.000 (dos productos de 59.500) con otro pago en línea por conciliar.
  describe.each([['sin asiento propio', false], ['asentada', true]])('mesa pagada de más, con factura %s', (_n, posted) => {
    it.each([
      ['el que sobra, de 119.000', 119000, 101],
      ['el asentado, y el otro cubre toda la venta', 119000, 100],
      ['el que sobra, de 20.000', 20000, 101],
    ])('devolver %s; la nota crédito y la devolución de un producto lo restan una vez', async (_case, extra, returned) => {
      const h = build({ items: WITH_SHIPPING.items });
      if (posted) h.invoice();
      await h.charge();
      h.rows('payments').push({
        ...h.rows('payments')[0], id: 101, amount: extra, transaction_id: 'tx-101',
        gateway_response: { reconciliation_required: true, reconciliation_reason: 'table_overpaid' },
      });
      const before = h.balance();
      await h.directOf(returned);
      expect(h.balance()).toEqual(before);
      if (!posted) {
        h.invoice(false);
        Object.assign(h.rows('invoices')[0], { accounting_status: 'not_applicable' });
      }
      await h.creditNote(0);
      await h.returnItem(0, 'partially_refunded', true);
      expect(h.balance()).toEqual({ banco: 59500, venta: -50000, iva: -9500 });
    });
  });

  it('cerrada a mano antes de que la respuesta se pudiera guardar: conserva lo anotado para contabilidad', async () => {
    const h = build();
    await h.charge();
    const note = { returned_charge: { amount: 119000, left_debt: false }, refund_tip_amount: 0, unbooked_amount: 5 };
    h.processor.refundPayment.mockImplementationOnce(async () => {
      Object.assign(h.rows('refunds')[0], { state: 'completed', gateway_response: { ...note, awaiting_gateway: true } });
      return { success: true, status: 'succeeded', refundId: 're_9', amount: 119000, gatewayResponse: { id: 're_9' } };
    });
    await h.direct();
    expect(h.rows('refunds')[0].gateway_response).toEqual({
      ...note, gateway_reversed: true, message: null, gateway_refund_id: 're_9', gateway: { id: 're_9' },
    });
  });

  it('devolver solo la propina con el pedido debiendo no borra la deuda ni devuelve propina de más', async () => {
    const h = build({ ...SIMPLE, tip: 5000 });
    h.invoice();
    await h.chargeIn(60000, 64000);
    await h.directOf(99);
    expect(h.balance().cartera).toBe(57580.65);
    await h.directOf(100, 5000);
    expect(h.rows('orders')[0].state).not.toBe('refunded');
    expect(h.balance().cartera).toBe(57580.65);
    expect(h.balance().propina).toBeUndefined();
    // Y al devolver lo demás, todo queda en cero.
    h.rows('payments')[1].state = 'succeeded';
    await h.directOf(100, 59000);
    expect(h.rows('orders')[0].state).toBe('refunded');
    expect(h.balance()).toEqual({});
  });

  it('un producto devuelto después por la pasarela y cerrado a mano también queda registrado', async () => {
    const h = build(WITH_SHIPPING);
    await h.chargeIn(65450, 65450);
    await h.directOf(99);
    const line = h.rows('order_items')[0];
    h.rows('refunds').push({
      id: 901, order_id: ORDER, payment_id: 100, state: 'processing', amount: 59500, notes: null,
      refund_method: 'original_payment', subtotal_refund: 50000, tax_refund: 9500, shipping_refund: 0,
      gateway_response: { awaiting_gateway: true },
      refund_items: [{
        order_item_id: line.id, quantity: 1, refund_amount: 59500, tax_amount: 9500,
        order_items: { cancelled_at: null, order_item_taxes: line.order_item_taxes },
      }],
    });
    expect(await h.resolve('completed', 901)).not.toBeInstanceOf(Error);
    expect(h.entries()).toHaveLength(2);
    const [entry] = h.entries().filter((row) => row.source_id === 901);
    const debit = (code: string) => entry.accounting_entry_lines
      .filter((row: Row) => row.account.code === code).reduce((sum: number, row: Row) => sum + row.debit_amount, 0);
    expect([debit('417505'), debit('240802')]).toEqual([50000, 9500]);
  });

  it('los reportes nunca restan más que la venta, aunque el cliente repague una parte', async () => {
    const h = build();
    await h.chargeIn(60000, 59000);
    await h.directOf(99);
    h.rows('payments')[0].state = 'refunded';
    await h.pay(20000);
    await h.directOf(100);
    // Los 20.000 siguen en la tienda.
    expect(h.rows('orders')[0].state).toBe('finished');
    await h.directOf(101);
    expect(h.rows('orders')[0].state).toBe('refunded');
    expect(h.balance()).toEqual({});
    expect(reported(h)).toBe(119000);
  });

  it('con dinero todavía en un pago devuelto en parte, la orden no pasa a «Reembolsada»', async () => {
    const h = build({ items: WITH_SHIPPING.items });
    await h.chargeIn(100000, 19000);
    await h.returnItem(0);
    await h.directOf(100);
    expect(h.rows('orders')[0].state).toBe('finished');
    expect(h.balance().banco).toBe(40500);
  });

  it('si los totales no dicen qué impuesto se devolvió, el asiento queda por revisar', async () => {
    const h = build({ ...SIMPLE, total: 118000 });
    // La orden ya no cuadra con sus partes: 100.000 + 19.000 ≠ 118.000.
    await expect(h.direct()).rejects.toThrow(/REF_TAX_BREAKDOWN_MISSING_001/);
    expect(h.rows('refunds')[0].state).toBe('completed');
    expect(h.entries()).toHaveLength(0);
    expect(deliveries(h)[0].resolved_at ?? null).toBeNull();
  });
});
