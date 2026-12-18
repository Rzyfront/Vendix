import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { AnalyticsQueryDto } from '../dto/analytics-query.dto';
import { parseDateRange } from '../utils/date.util';

/** QUI-1278 — una fila por producto entregado desde el KDS («Por entregar»). */
export interface KdsDeliveryRow {
  delivered_at: Date;
  order_number: string;
  product_name: string;
  quantity: number;
  kds_name: string;
  delivered_by_name: string;
}

export interface KdsDeliveriesReport {
  rows: KdsDeliveryRow[];
  summary: { delivery_count: number; units: number };
}

/**
 * QUI-1278 — reporte de entregas por KDS: qué producto que no se prepara se
 * entregó, cuándo, quién y en qué estación, en un rango de fechas (día de la
 * tienda). Fuente: las filas `is_delivery_only` entregadas; quién y cuándo
 * son los de la línea de la orden (`delivered_at` / `delivered_by_user_id`),
 * los mismos sin importar si se entregó desde el KDS, la mesa o la orden.
 * Alcance por tienda explícito además del scope del cliente.
 */
@Injectable()
export class KdsDeliveriesAnalyticsService {
  constructor(private readonly prisma: StorePrismaService) {}

  async getDeliveries(query: AnalyticsQueryDto): Promise<KdsDeliveriesReport> {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const tz = await resolveStoreTimezone(this.prisma, store_id);
    const { startDate, endDate } = parseDateRange(query, tz);

    const items = await this.prisma.kitchen_ticket_items.findMany({
      where: {
        is_delivery_only: true,
        status: 'delivered',
        kitchen_ticket: { store_id },
        order_item: { delivered_at: { gte: startDate, lte: endDate } },
      },
      select: {
        quantity: true,
        variant_label: true,
        kitchen_ticket: { select: { kds: { select: { name: true } } } },
        order_item: {
          select: {
            product_name: true,
            delivered_at: true,
            delivered_by_user: { select: { first_name: true, last_name: true } },
            orders: { select: { order_number: true } },
          },
        },
      },
    });

    const rows = items
      .map((item): KdsDeliveryRow => {
        const user = item.order_item.delivered_by_user;
        const name = item.order_item.product_name ?? '';
        return {
          delivered_at: item.order_item.delivered_at as Date,
          order_number: item.order_item.orders?.order_number ?? '',
          product_name: item.variant_label ? `${name} · ${item.variant_label}` : name,
          quantity: item.quantity,
          kds_name: item.kitchen_ticket?.kds?.name ?? '',
          delivered_by_name: user
            ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim()
            : '',
        };
      })
      .sort((a, b) => b.delivered_at.getTime() - a.delivered_at.getTime());

    return {
      rows,
      summary: {
        delivery_count: rows.length,
        units: rows.reduce((sum, row) => sum + row.quantity, 0),
      },
    };
  }
}
