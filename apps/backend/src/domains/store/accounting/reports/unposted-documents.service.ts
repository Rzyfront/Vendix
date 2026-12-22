import { Injectable, Optional } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import {
  currentSaleReopenings,
  isPreviousSalePayment,
} from '../../orders/shared/emptied-order.util';

export type UnpostedDocumentType = 'sales' | 'purchases' | 'payments';

export interface UnpostedDocument {
  type: UnpostedDocumentType;
  document_label: string;
  number: string;
  date: Date | null;
  amount: number;
}

export interface UnpostedDocumentsSummary {
  auto_accounting_enabled: boolean;
  sales: number;
  purchases: number;
  payments: number;
  total: number;
  /** Ready-to-show notice; null when every document of the period has its entry. */
  message: string | null;
}

/**
 * Sale states in which the business already sold (payment or delivery in
 * progress). Drafts, quotes waiting for payment and cancelled orders are not
 * sales yet.
 */
const SALE_ORDER_STATES = [
  'processing',
  'shipped',
  'delivered',
  'finished',
  'pending_delivery',
] as const;
const PAYMENT_STATES = ['succeeded', 'captured'] as const;

/**
 * A sale is recognized by whichever document posts first (order, invoice or
 * payment: see AutoEntryService sale recognition), so a sale counts as
 * unposted only when NONE of its documents has an entry.
 */
const ORDER_SOURCE_TYPES = [
  'credit_sale.created',
  'lodging.folio_sale',
  'lodging.folio_sale_settlement',
  'order.zero_total_sale',
];
/**
 * Cost of the sale, keyed by the order. QUI-1311: in an order emptied and used
 * again that one is of its previous sale; the current one is keyed by the
 * reopening event.
 */
const COST_SOURCE_TYPES = ['order.completed'];
const REOPENED_COST_SOURCE_TYPES = ['order.reopened_sale'];
const INVOICE_SOURCE_TYPES = ['invoice.validated', 'lodging.folio_settlement'];
const PAYMENT_SOURCE_TYPES = [
  'payment.received',
  'installment_payment',
  'layaway.payment',
  'lodging.folio_payment',
];
const RECEPTION_SOURCE_TYPES = ['purchase_order.received'];

/**
 * «Sin contabilizar» al vuelo (RQ6.8, DT-19): documents of a date range that
 * have no accounting entry, by anti-join against
 * `accounting_entries (source_type, source_id)`. No table of its own.
 */
@Injectable()
export class UnpostedDocumentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() private readonly plan_features?: PlanFeatureGateService,
  ) {}

  async summarize(range: {
    from: Date;
    to: Date;
  }): Promise<UnpostedDocumentsSummary> {
    const [sales, purchases, payments, auto_accounting_enabled] =
      await Promise.all([
        this.unpostedSales(range),
        this.unpostedPurchases(range),
        this.unpostedPayments(range),
        this.autoAccountingEnabled(),
      ]);
    const counts = {
      sales: sales.length,
      purchases: purchases.length,
      payments: payments.length,
    };
    const total = counts.sales + counts.purchases + counts.payments;
    return {
      auto_accounting_enabled,
      ...counts,
      total,
      message: buildUnpostedMessage(auto_accounting_enabled, counts),
    };
  }

  async list(range: {
    from: Date;
    to: Date;
    type?: UnpostedDocumentType;
  }): Promise<UnpostedDocument[]> {
    const wants = (type: UnpostedDocumentType) =>
      !range.type || range.type === type;
    const [sales, purchases, payments] = await Promise.all([
      wants('sales') ? this.unpostedSales(range) : [],
      wants('purchases') ? this.unpostedPurchases(range) : [],
      wants('payments') ? this.unpostedPayments(range) : [],
    ]);
    return [...sales, ...purchases, ...payments].sort(
      (a, b) => (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0),
    );
  }

  private async unpostedSales(range: {
    from: Date;
    to: Date;
  }): Promise<UnpostedDocument[]> {
    const orders = await this.prisma.orders.findMany({
      where: {
        state: { in: [...SALE_ORDER_STATES] },
        created_at: dateRange(range),
      },
      select: {
        id: true,
        order_number: true,
        created_at: true,
        grand_total: true,
        invoices: { select: { id: true, created_at: true } },
        payments: {
          select: { id: true, state: true, paid_at: true, created_at: true },
        },
      },
    });
    if (orders.length === 0) return [];

    // QUI-1311 — only the documents of the current sale: the entries of a sale
    // already returned say nothing about the one that followed.
    const reopenings = await currentSaleReopenings(
      this.prisma,
      orders.map((o) => o.id),
    );
    const sales = orders.map((o) => {
      const reopening = reopenings.get(o.id);
      const start = reopening?.created_at;
      return {
        order: o,
        reopening_id: reopening?.id,
        invoices: o.invoices.filter(
          (i) => !start || !i.created_at || i.created_at >= start,
        ),
        payments: o.payments.filter((p) => !start || !isPreviousSalePayment(p, start)),
      };
    });

    const posted = await this.postedSources([
      [ORDER_SOURCE_TYPES, sales.map((s) => s.order.id)],
      [COST_SOURCE_TYPES, sales.filter((s) => !s.reopening_id).map((s) => s.order.id)],
      [REOPENED_COST_SOURCE_TYPES, sales.flatMap((s) => s.reopening_id ?? [])],
      [INVOICE_SOURCE_TYPES, sales.flatMap((s) => s.invoices.map((i) => i.id))],
      [PAYMENT_SOURCE_TYPES, sales.flatMap((s) => s.payments.map((p) => p.id))],
    ]);

    return sales
      .filter(
        (s) =>
          !posted.has(key(ORDER_SOURCE_TYPES, s.order.id)) &&
          !posted.has(
            s.reopening_id
              ? key(REOPENED_COST_SOURCE_TYPES, s.reopening_id)
              : key(COST_SOURCE_TYPES, s.order.id),
          ) &&
          !s.invoices.some((i) => posted.has(key(INVOICE_SOURCE_TYPES, i.id))) &&
          !s.payments.some((p) => posted.has(key(PAYMENT_SOURCE_TYPES, p.id))),
      )
      .map((s) => s.order)
      .map((o) => ({
        type: 'sales' as const,
        document_label: 'Venta',
        number: o.order_number,
        date: o.created_at,
        amount: Number(o.grand_total ?? 0),
      }));
  }

  private async unpostedPurchases(range: {
    from: Date;
    to: Date;
  }): Promise<UnpostedDocument[]> {
    const received_at = dateRange(range);
    const purchase_orders = await this.prisma.purchase_orders.findMany({
      where: { receptions: { some: { received_at } } },
      select: {
        order_number: true,
        total_amount: true,
        receptions: {
          where: { received_at },
          select: { id: true, received_at: true },
        },
      },
    });
    const receptions = purchase_orders.flatMap((po) =>
      po.receptions.map((r) => ({ ...r, po })),
    );
    if (receptions.length === 0) return [];

    const posted = await this.postedSources([
      [RECEPTION_SOURCE_TYPES, receptions.map((r) => r.id)],
    ]);
    return receptions
      .filter((r) => !posted.has(key(RECEPTION_SOURCE_TYPES, r.id)))
      .map((r) => ({
        type: 'purchases' as const,
        document_label: 'Compra recibida',
        number: r.po.order_number,
        date: r.received_at,
        amount: Number(r.po.total_amount ?? 0),
      }));
  }

  private async unpostedPayments(range: {
    from: Date;
    to: Date;
  }): Promise<UnpostedDocument[]> {
    const within = dateRange(range);
    const payments = await this.prisma.payments.findMany({
      where: {
        state: { in: [...PAYMENT_STATES] },
        OR: [{ paid_at: within }, { paid_at: null, created_at: within }],
      },
      select: {
        id: true,
        amount: true,
        paid_at: true,
        created_at: true,
        order: { select: { order_number: true } },
      },
    });
    if (payments.length === 0) return [];

    const posted = await this.postedSources([
      [PAYMENT_SOURCE_TYPES, payments.map((p) => p.id)],
    ]);
    return payments
      .filter((p) => !posted.has(key(PAYMENT_SOURCE_TYPES, p.id)))
      .map((p) => ({
        type: 'payments' as const,
        document_label: 'Pago recibido',
        number: p.order?.order_number ?? '',
        date: p.paid_at ?? p.created_at,
        amount: Number(p.amount ?? 0),
      }));
  }

  /** Keys `<group>#<source_id>` that already have an entry, any status. */
  private async postedSources(
    groups: Array<[string[], number[]]>,
  ): Promise<Set<string>> {
    const or = groups
      .filter(([, ids]) => ids.length > 0)
      .map(([types, ids]) => ({
        source_type: { in: types },
        source_id: { in: ids },
      }));
    if (or.length === 0) return new Set();
    const entries = await this.prisma.accounting_entries.findMany({
      where: { OR: or },
      select: { source_type: true, source_id: true },
    });
    const found = new Set<string>();
    for (const entry of entries) {
      const group = groups.find(([types]) =>
        types.includes(entry.source_type ?? ''),
      );
      if (group && entry.source_id != null) {
        found.add(key(group[0], entry.source_id));
      }
    }
    return found;
  }

  private async autoAccountingEnabled(): Promise<boolean> {
    if (!this.plan_features) return true;
    const store_id = RequestContextService.getContext()?.store_id;
    return this.plan_features.isEnabled('auto_accounting', store_id);
  }
}

/**
 * The notice every accounting report shows (RQ6.8). With the plan's automatic
 * accounting off it uses the exact wording of the contract.
 */
export function buildUnpostedMessage(
  auto_accounting_enabled: boolean,
  counts: { sales: number; purchases: number; payments: number },
): string | null {
  const detail =
    `En este periodo hay ${counts.sales} ventas, ${counts.purchases} compras ` +
    `y ${counts.payments} pagos sin contabilizar`;
  if (!auto_accounting_enabled) {
    return `Este reporte solo incluye asientos manuales. ${detail}`;
  }
  if (counts.sales + counts.purchases + counts.payments === 0) return null;
  return detail;
}

function key(group: string[], id: number): string {
  return `${group[0]}#${id}`;
}

/**
 * Period dates are stored as the first and last day at 00:00; the whole last
 * day belongs to the period, so the upper bound is exclusive next midnight.
 */
function dateRange(range: { from: Date; to: Date }) {
  const to = new Date(range.to);
  const is_midnight =
    to.getUTCHours() === 0 &&
    to.getUTCMinutes() === 0 &&
    to.getUTCSeconds() === 0 &&
    to.getUTCMilliseconds() === 0;
  const upper = is_midnight
    ? new Date(to.getTime() + 24 * 60 * 60 * 1000)
    : new Date(to.getTime() + 1);
  return { gte: new Date(range.from), lt: upper };
}
