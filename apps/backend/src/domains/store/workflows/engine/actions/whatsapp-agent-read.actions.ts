import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  localDateString,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import { orderBalanceDue } from '../../../orders/shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../../orders/shared/refund-cancelled-lines.util';
import { searchChatCatalog } from './chat-catalog';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
} from './workflow-action.types';

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 30;
const MAX_QUERY_LENGTH = 120;
const MAX_ORDERS = 5;
const UPCOMING_BOOKINGS = 5;
const PAST_BOOKINGS = 3;
const MAX_RECEIVABLES = 10;
/** Orders that never reach the customer's view (never sold or void). */
const HIDDEN_ORDER_STATES = ['draft'] as const;
/** Bookings that no longer take place: not listed as upcoming. */
const INACTIVE_BOOKING_STATUSES = ['cancelled', 'no_show', 'completed'] as const;

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/** Calendar date (`@db.Date`) as YYYY-MM-DD, never shifted by a timezone. */
const dateOnly = (value: Date | null | undefined): string | null =>
  value ? value.toISOString().slice(0, 10) : null;

/**
 * QUI-1215 · READ capabilities of the WhatsApp agent: the AI of a flow asks
 * for catalog, orders, bookings and balance with real data. Nothing is
 * written. Every query filters by the instance's store AND, for the customer
 * ones, by the customer the parent filled from the chat; the reads run as the
 * flow publisher.
 */
@Injectable()
export class WorkflowWhatsappAgentReadActions implements WorkflowActionGroup {
  readonly handlers: WorkflowActionHandlerMap;

  constructor(private readonly prisma: StorePrismaService) {
    this.handlers = {
      'vendix.catalog.search_products': (ctx) => this.searchProducts(ctx),
      'vendix.customer.orders_status': (ctx) => this.ordersStatus(ctx),
      'vendix.customer.bookings_status': (ctx) => this.bookingsStatus(ctx),
      'vendix.customer.balance': (ctx) => this.balance(ctx),
    };
  }

  /** Every active product or service the store sells (QUI-1547), not only the published ones. */
  private async searchProducts(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.catalog.search_products', ctx.map);
    const query = i.text('query', MAX_QUERY_LENGTH);
    if (!query) throw new WorkflowActionInputError('"query" resolved to an empty value');
    const limit = Math.min(Math.max(i.int('limit') ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    const data = await ctx.asPublisher(() =>
      searchChatCatalog(this.prisma, ctx.instance.store_id, query, limit),
    );
    return { record_id: null, data };
  }

  /** Last orders of the chat's customer in this store, with what is still owed. */
  private async ordersStatus(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const storeId = ctx.instance.store_id;
    const customerId = this.customerId(ctx, 'vendix.customer.orders_status');
    const orderNumber = actionInputs('vendix.customer.orders_status', ctx.map).text(
      'order_number',
      50,
    );
    return ctx.asPublisher(async () => {
      const orders = await this.prisma.orders.findMany({
        where: {
          store_id: storeId,
          customer_id: customerId,
          state: { notIn: [...HIDDEN_ORDER_STATES] },
          ...(orderNumber ? { order_number: orderNumber } : {}),
        },
        orderBy: { created_at: 'desc' },
        take: MAX_ORDERS,
        select: {
          order_number: true,
          created_at: true,
          state: true,
          grand_total: true,
          tip_amount: true,
          remaining_balance: true,
          payment_form: true,
          payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
          currency: true,
        },
      });
      const tz = await resolveStoreTimezone(this.prisma, storeId);
      return {
        record_id: null,
        data: {
          orders: orders.map((o) => ({
            order_number: o.order_number,
            date: o.created_at ? localDateString(o.created_at, tz) : null,
            state: o.state,
            total: num(o.grand_total),
            // DINERO · `remaining_balance` alone is not the balance: an order is born
            // with 0 while unpaid. The same rule as the order screen and its payment link.
            pending_amount: num(orderBalanceDue(o as Parameters<typeof orderBalanceDue>[0])),
            currency: o.currency ?? null,
          })),
        },
      };
    });
  }

  /** Upcoming (from today in the store timezone) and recent past bookings. */
  private async bookingsStatus(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const storeId = ctx.instance.store_id;
    const customerId = this.customerId(ctx, 'vendix.customer.bookings_status');
    return ctx.asPublisher(async () => {
      const tz = await resolveStoreTimezone(this.prisma, storeId);
      const today = new Date(`${localDateString(new Date(), tz)}T00:00:00.000Z`);
      const select = {
        booking_number: true,
        date: true,
        start_time: true,
        status: true,
        product: { select: { name: true } },
      };
      const base = { store_id: storeId, customer_id: customerId };
      const [upcoming, past] = await Promise.all([
        this.prisma.bookings.findMany({
          where: {
            ...base,
            date: { gte: today },
            status: { notIn: [...INACTIVE_BOOKING_STATUSES] },
          },
          orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
          take: UPCOMING_BOOKINGS,
          select,
        }),
        this.prisma.bookings.findMany({
          where: { ...base, date: { lt: today } },
          orderBy: [{ date: 'desc' }, { start_time: 'desc' }],
          take: PAST_BOOKINGS,
          select,
        }),
      ]);
      const map = (b: (typeof upcoming)[number]) => ({
        booking_number: b.booking_number,
        date: dateOnly(b.date),
        start_time: b.start_time,
        service: b.product?.name ?? null,
        status: b.status,
      });
      return { record_id: null, data: { upcoming: upcoming.map(map), past: past.map(map) } };
    });
  }

  /** What the chat's customer owes: open receivables of this store. */
  private async balance(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const storeId = ctx.instance.store_id;
    const customerId = this.customerId(ctx, 'vendix.customer.balance');
    return ctx.asPublisher(async () => {
      const where = {
        store_id: storeId,
        customer_id: customerId,
        status: { in: ['open', 'partial', 'overdue'] },
        balance: { gt: 0 },
      };
      const [rows, total] = await Promise.all([
        this.prisma.accounts_receivable.findMany({
          where,
          orderBy: { due_date: 'asc' },
          take: MAX_RECEIVABLES,
          select: { id: true, document_number: true, due_date: true, balance: true, currency: true },
        }),
        this.prisma.accounts_receivable.aggregate({ where, _sum: { balance: true } }),
      ]);
      return {
        record_id: null,
        data: {
          total_pending: num(total._sum.balance),
          receivables: rows.map((r) => ({
            reference: r.document_number ?? `CxC-${r.id}`,
            due_date: dateOnly(r.due_date),
            pending_amount: num(r.balance),
            currency: r.currency,
          })),
        },
      };
    });
  }

  /** The customer the parent filled from the chat: a positive integer or nothing. */
  private customerId(
    ctx: WorkflowActionContext,
    action: 'vendix.customer.orders_status' | 'vendix.customer.bookings_status' | 'vendix.customer.balance',
  ): number {
    const id = actionInputs(action, ctx.map).id('customer_id');
    if (id === undefined) throw new WorkflowActionInputError('"customer_id" resolved to an empty value');
    return id;
  }
}
