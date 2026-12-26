import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  type CashSessionScope,
  ITEM_EXPLAINED_EVENT,
  SaleReversalsAnalyticsService,
} from '../../analytics/services/sale-reversals/sale-reversals-analytics.service';
import { deliveryStateOf } from '../../analytics/services/sale-reversals/sale-reversals.types';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import type { ExplainReversalDto, SessionReversalsQueryDto } from '../dto/session-reversals.dto';
import {
  buildCloseReversals,
  countOrders,
  groupReversals,
  type MoneyOutMovement,
  type ReversalKind,
} from './cash-session-reversals.util';
import type { CashSessionCloseReport } from './interfaces/cash-session-close-report.interface';
import {
  CANCELLATION_CASH_OUT,
  linkedRefundIds,
} from './session-refunds.util';
import { cashMethodLabel } from './sales-by-method.util';

const SCOPE_SELECT = {
  id: true,
  store_id: true,
  status: true,
  opened_by: true,
  closed_by: true,
  opened_at: true,
  closed_at: true,
} as const;

/**
 * QUI-1378 — cancelled and refunded orders of a cash session. What counts as
 * cancelled or refunded is decided by `SaleReversalsAnalyticsService`; here it
 * is only laid out for the closing. It never touches the cash count.
 */
@Injectable()
export class SessionReversalsService {
  private readonly logger = new Logger(SessionReversalsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly analytics: SaleReversalsAnalyticsService,
    private readonly order_history: OrderHistoryService,
  ) {}

  /** Block of the closing report; a 0 that cannot be trusted is said as such. */
  async closeBlock(
    session: CashSessionScope,
    movements: readonly MoneyOutMovement[],
  ): Promise<Pick<CashSessionCloseReport, 'reversals' | 'reversals_failed'>> {
    try {
      const [data, show_detail] = await Promise.all([
        this.analytics.forCashSession(session),
        this.showDetailInClose(session.store_id),
      ]);
      const doubts = await this.uncertainKinds(session, data, movements);
      return { reversals: buildCloseReversals({ ...data, ...doubts }, movements, show_detail) };
    } catch (error) {
      // Informative block: the closing is delivered without it, and says so.
      this.logger.error(
        `Cancelled and refunded orders of cash session ${session.id} could not be read`,
        error instanceof Error ? error.stack : String(error),
      );
      return { reversals_failed: true };
    }
  }

  /** Kinds without rows although something else in the session says there were some. */
  private async uncertainKinds(
    session: CashSessionScope,
    data: Awaited<ReturnType<SaleReversalsAnalyticsService['forCashSession']>>,
    movements: readonly MoneyOutMovement[],
  ): Promise<{ uncertain: ReversalKind[]; refunds_elsewhere: number }> {
    const empty = (kind: ReversalKind) => !data.rows.some((r) => r.kind === kind);
    const uncertain: ReversalKind[] = [];
    let refunds_elsewhere = 0;
    if (empty('cancellation')) {
      let doubt =
        data.truncated ||
        movements.some(
          ({ reference }) =>
            reference === CANCELLATION_CASH_OUT.reference ||
            reference?.startsWith('Cancelación orden'),
        );
      if (!doubt) {
        try {
          doubt = await this.analytics.hasUndatedCancellation(session);
        } catch (error) {
          // Only this 0 is in doubt: what was read is still shown.
          this.logger.error(
            `Cancelled orders without a date of cash session ${session.id} could not be read`,
            error instanceof Error ? error.stack : String(error),
          );
          doubt = true;
        }
      }
      if (doubt) uncertain.push('cancellation');
    }
    // What is still to be given back is said apart and `refunds_counted` leaves it out.
    if (empty('refund')) {
      const linked = linkedRefundIds(
        movements.map(({ reference }) => ({ type: 'refund', reference })),
      );
      // The refunds the closing itself reports.
      if (data.truncated || linked.length > 0 || data.refunds_counted > 0) {
        uncertain.push('refund');
        // All of them are known to be of another session: say that, not a doubt.
        if (!data.truncated && !linked.length && data.refunds_elsewhere === data.refunds_counted) {
          refunds_elsewhere = data.refunds_elsewhere;
        }
      }
    }
    return { uncertain, refunds_elsewhere };
  }

  /** One page of the list of a kind, with its products. */
  async list(session_id: number, query: SessionReversalsQueryDto) {
    const session = await this.findSession(session_id);
    const [{ rows, sales, truncated }, movements] = await Promise.all([
      this.analytics.forCashSession(session),
      this.prisma.cash_register_movements.findMany({
        where: {
          session_id,
          order_id: { not: null },
          type: { in: ['refund', 'cash_out'] },
          OR: [
            { reference: { startsWith: 'payment_cancelled' } },
            { reference: { startsWith: 'order_cancelled' } },
            { type: 'cash_out', reference: { startsWith: 'Cancelación orden' } },
          ],
        },
        select: { order_id: true, type: true, payment_method: true },
      }),
    ]);
    const methods = new Map<number, string[]>();
    for (const m of movements) {
      const label = cashMethodLabel(
        m.type === 'cash_out' ? 'cash' : (m.payment_method ?? 'unknown'),
      );
      const list = methods.get(m.order_id!) ?? [];
      if (!list.includes(label)) methods.set(m.order_id!, [...list, label]);
    }

    const ofKind = rows.filter((r) => r.kind === query.kind);
    const visible = ofKind.filter((r) => {
      if (query.unexplained && !r.unexplained) return false;
      if (!query.delivery_state) return true;
      return [r, ...r.items].some((i) => deliveryStateOf(i.stage) === query.delivery_state);
    });
    const groups = groupReversals(visible, sales, methods);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    return {
      kind: query.kind,
      data: groups.slice((page - 1) * limit, page * limit),
      total: groups.length,
      page,
      limit,
      truncated,
      count: query.kind === 'refund' ? ofKind.length : countOrders(ofKind),
    };
  }

  /**
   * Somebody says what was done with a delivered and cancelled product. It only
   * leaves the explanation in the history of the order: the cancellation stays
   * as it was and stock does not move.
   */
  async explain(session_id: number, key: string, dto: ExplainReversalDto): Promise<void> {
    const session = await this.findSession(session_id);
    const { rows } = await this.analytics.forCashSession(session);
    const row = rows.find((r) => r.key === key);
    if (row?.explanation) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_REVERSAL_EXPLAINED_001);
    }
    if (!row?.unexplained) {
      throw new NotFoundException('Este producto no está pendiente de explicación');
    }
    await this.prisma.$transaction(async (tx) => {
      // The lock makes two people answering at once leave a single explanation.
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM orders
          WHERE id = ${row.order_id} AND store_id = ${session.store_id} FOR UPDATE`,
      );
      const existing = await tx.order_events.findFirst({
        where: {
          order_id: row.order_id,
          store_id: session.store_id,
          event_type: ITEM_EXPLAINED_EVENT,
          payload: { path: ['row_key'], equals: key },
        },
        select: { id: true },
      });
      if (existing) {
        throw new VendixHttpException(ErrorCodes.CASH_SESSION_REVERSAL_EXPLAINED_001);
      }
      await this.order_history.record(tx, {
        orderId: row.order_id,
        storeId: session.store_id,
        organizationId: RequestContextService.getContext()?.organization_id ?? null,
        type: ITEM_EXPLAINED_EVENT,
        orderItemId: row.order_item_id,
        payload: {
          row_key: key,
          product_name: row.product_name,
          quantity: row.quantity,
          outcome: dto.outcome,
          note: dto.note || null,
          cash_session_id: session.id,
        },
      });
    });
  }

  private async findSession(id: number) {
    const store_id = RequestContextService.getContext()?.store_id;
    const session =
      store_id && Number.isInteger(id)
        ? await this.prisma.cash_register_sessions.findFirst({
            where: { id, store_id },
            select: SCOPE_SELECT,
          })
        : null;
    if (!session) throw new NotFoundException('Sesión de caja no encontrada');
    return session;
  }

  /** Same light reading as «Incluir productos vendidos»; without the key, on. */
  private async showDetailInClose(store_id: number): Promise<boolean> {
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const settings = row?.settings as {
      pos?: { cash_register?: { reversals_detail_in_close?: unknown } };
    } | null;
    return settings?.pos?.cash_register?.reversals_detail_in_close !== false;
  }
}
