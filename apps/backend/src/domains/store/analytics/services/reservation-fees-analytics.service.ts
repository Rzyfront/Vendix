import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { SalesAnalyticsQueryDto } from '../dto/analytics-query.dto';
import { parseDateRange } from '../utils/date.util';
import { round2 } from '../analytics-metrics.contract';
import {
  ORDER_PAYMENT_MEANS_INCLUDE,
  resolveOrderPaymentLabel,
} from '../../payments/order-payment-means.contract';

/**
 * Literal de `RESERVATION_FEE_LINE_KIND`
 * (`store/reservations/reservation-deposits.service.ts`). Se copia en vez de
 * importarlo para no arrastrar el grafo de ese servicio a analíticas.
 */
const RESERVATION_FEE_LINE_KIND = 'reservation_fee';

/** Prefijo de las órdenes que retienen el anticipo al cancelar (QUI-1015). */
const RETAINED_FEE_ORDER_PREFIX = 'GR-';

/** Una fila por cancelación con retención. */
export interface ReservationFeeRetainedRow {
  created_at: Date;
  order_number: string;
  source_order_number: string;
  customer_name: string;
  subtotal: number;
  tax: number;
  total_retained: number;
  payment_method: string;
  suggested: number;
  adjusted: 'Sí' | 'No';
  reason: string;
  /** QUI-1015 S1 — lo no retenido que quedó como saldo a favor del cliente. */
  store_credit: number;
  /** Lo devuelto por el medio de pago (sin el saldo a favor). */
  refunded: number;
}

export interface ReservationFeesRetainedReport {
  rows: ReservationFeeRetainedRow[];
  summary: {
    total_retained: number;
    cancellation_count: number;
    tax: number;
  };
}

interface FlowMetadata {
  source_order_id?: number;
  source_order_number?: string;
  retention?: {
    suggested?: number;
    refund_amount?: number;
    store_credit_amount?: number;
    overridden?: boolean;
    reason?: string | null;
  };
}

function readFlowMetadata(notes: string | null | undefined): FlowMetadata {
  if (!notes) return {};
  try {
    const parsed: unknown = JSON.parse(notes);
    if (parsed && typeof parsed === 'object') {
      const meta = (parsed as { _flow_metadata?: unknown })._flow_metadata;
      if (meta && typeof meta === 'object') return meta as FlowMetadata;
    }
  } catch {
    // internal_notes en texto libre: no es metadata de flujo.
  }
  return {};
}

/**
 * Reporte de gastos de reserva retenidos al cancelar pedidos programados
 * (QUI-1015). Dinero retenido = órdenes `GR-*` pagadas con la línea de gastos
 * de reserva y `_flow_metadata.source_order_id` (excluye las `RSV-*` de
 * Estaciones). Alcance por tienda vía `StorePrismaService`.
 */
@Injectable()
export class ReservationFeesAnalyticsService {
  constructor(private readonly prisma: StorePrismaService) {}

  private async getStoreTimezone(): Promise<string> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) return DEFAULT_STORE_TIMEZONE;
    return resolveStoreTimezone(this.prisma, context.store_id);
  }

  async getRetainedFees(
    query: SalesAnalyticsQueryDto,
  ): Promise<ReservationFeesRetainedReport> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const feeOrders = await this.prisma.orders.findMany({
      where: {
        order_number: { startsWith: RETAINED_FEE_ORDER_PREFIX },
        state: { notIn: ['cancelled', 'refunded'] },
        created_at: { gte: startDate, lte: endDate },
        order_items: {
          some: { service_line_kind: RESERVATION_FEE_LINE_KIND },
        },
      },
      select: {
        id: true,
        order_number: true,
        created_at: true,
        subtotal_amount: true,
        tax_amount: true,
        grand_total: true,
        internal_notes: true,
        users: { select: { first_name: true, last_name: true } },
        payments: ORDER_PAYMENT_MEANS_INCLUDE,
      },
      orderBy: { created_at: 'desc' },
    });

    const withMeta = feeOrders
      .map((order) => ({ order, meta: readFlowMetadata(order.internal_notes) }))
      .filter(({ meta }) => Number.isFinite(Number(meta.source_order_id)));

    const sourceIds = [
      ...new Set(withMeta.map(({ meta }) => Number(meta.source_order_id))),
    ];
    const sources: Array<{ id: number; order_number: string; internal_notes: string | null }> = sourceIds.length
      ? await this.prisma.orders.findMany({
          where: { id: { in: sourceIds } },
          select: { id: true, order_number: true, internal_notes: true },
        })
      : [];
    const sourceById = new Map(sources.map((s) => [s.id, s]));

    const rows = withMeta.map(({ order, meta }): ReservationFeeRetainedRow => {
      const source = sourceById.get(Number(meta.source_order_id));
      const retention = readFlowMetadata(source?.internal_notes).retention;
      const customer = order.users
        ? `${order.users.first_name ?? ''} ${order.users.last_name ?? ''}`.trim()
        : '';
      return {
        created_at: order.created_at as Date,
        order_number: order.order_number,
        source_order_number:
          source?.order_number ?? meta.source_order_number ?? '',
        customer_name: customer,
        subtotal: round2(Number(order.subtotal_amount || 0)),
        tax: round2(Number(order.tax_amount || 0)),
        total_retained: round2(Number(order.grand_total || 0)),
        payment_method:
          resolveOrderPaymentLabel(
            order.payments as Parameters<typeof resolveOrderPaymentLabel>[0],
          ) ?? '',
        suggested: round2(Number(retention?.suggested ?? 0)),
        adjusted: retention?.overridden ? 'Sí' : 'No',
        reason: retention?.reason ?? '',
        store_credit: round2(Number(retention?.store_credit_amount ?? 0)),
        refunded: round2(
          Number(retention?.refund_amount ?? 0) - Number(retention?.store_credit_amount ?? 0),
        ),
      };
    });

    return {
      rows,
      summary: {
        total_retained: round2(rows.reduce((s, r) => s + r.total_retained, 0)),
        cancellation_count: rows.length,
        tax: round2(rows.reduce((s, r) => s + r.tax, 0)),
      },
    };
  }
}
