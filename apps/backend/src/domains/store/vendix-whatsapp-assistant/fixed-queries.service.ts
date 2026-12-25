import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  formatStoreDate,
  formatStoreTime,
  localDateString,
  resolveLocalDateRange,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AssistantStore } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { InventoryAnalyticsQueryDto, SalesAnalyticsQueryDto } from '../analytics/dto/analytics-query.dto';
import { InventoryAnalyticsService } from '../analytics/services/inventory-analytics.service';
import { SalesAnalyticsService } from '../analytics/services/sales-analytics.service';
import { QuerySessionDto } from '../cash-registers/dto/query-session.dto';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { SettingsService } from '../settings/settings.service';
import { FixedQueryKey } from './assistant-commands';

/** Permiso de la pantalla de Vendix que muestra lo mismo. */
export const FIXED_QUERIES: Record<FixedQueryKey, { title: string; permission: string }> = {
  sales: { title: 'Ventas de hoy', permission: 'store:analytics:read' },
  low_stock: { title: 'Por agotarse', permission: 'store:analytics:read' },
  cash: { title: 'Cajas abiertas', permission: 'store:cash_registers:read' },
  payments: { title: 'Pagos por confirmar', permission: 'store:payment_requests:read' },
  orders: { title: 'Pedidos nuevos', permission: 'store:orders:read' },
};

const MAX_ROWS = 10;

/**
 * Las cinco consultas comunes (S18). Reutilizan los reportes de Vendix, así
 * que las cifras son las de la pantalla. Corren con el contexto de la persona:
 * la tienda la acota `StorePrismaService`, y el permiso lo revisa quien llama.
 */
@Injectable()
export class FixedQueriesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly global_prisma: GlobalPrismaService,
    private readonly sales: SalesAnalyticsService,
    private readonly inventory: InventoryAnalyticsService,
    private readonly sessions: SessionsService,
    private readonly settings: SettingsService,
  ) {}

  async answer(key: FixedQueryKey, store: AssistantStore, now = new Date()): Promise<string> {
    const tz = await resolveStoreTimezoneOrDefault(this.prisma, store.id);
    const lines = await this.lines(key, tz, now);
    return [
      `*${store.name}*`,
      `${FIXED_QUERIES[key].title}, ${formatStoreDate(now, tz)} a las ${formatStoreTime(now, tz)}`,
      ...lines,
    ].join('\n');
  }

  private lines(key: FixedQueryKey, tz: string, now: Date): Promise<string[]> {
    switch (key) {
      case 'sales':
        return this.salesToday(tz, now);
      case 'low_stock':
        return this.lowStock();
      case 'cash':
        return this.openCash(tz);
      case 'payments':
        return this.paymentsToConfirm(tz);
      case 'orders':
        return this.newOrders(tz, now);
    }
  }

  private async salesToday(tz: string, now: Date): Promise<string[]> {
    const day = localDateString(now, tz);
    const [summary, money] = await Promise.all([
      this.sales.getSalesSummary({ date_from: day, date_to: day } as SalesAnalyticsQueryDto),
      this.moneyFormat(),
    ]);
    return [
      // `total_revenue` es el ingreso de la tienda: el IVA cobrado va aparte.
      `Ventas sin impuestos: ${money(summary.total_revenue)}`,
      `Impuestos cobrados: ${money(summary.total_taxes)}`,
      `Número de ventas: ${summary.total_orders}`,
      'Cuenta las ventas entregadas o finalizadas, igual que tu reporte de ventas.',
    ];
  }

  private async lowStock(): Promise<string[]> {
    const result = await this.inventory.getLowStockAlerts({ page: 1, limit: MAX_ROWS } as InventoryAnalyticsQueryDto);
    const rows = Array.isArray(result) ? result : result.data;
    const total = Array.isArray(result) ? result.length : result.meta.pagination.total;
    if (total === 0) return ['No hay productos por agotarse.'];
    return [
      ...rows.map((row) => `• ${clip(row.product_name)}: ${row.quantity_available} (mínimo ${row.reorder_point})`),
      ...more(rows.length, total),
    ];
  }

  private async openCash(tz: string): Promise<string[]> {
    const { data, meta } = await this.sessions.findAll({ status: 'open', page: 1, limit: MAX_ROWS } as QuerySessionDto);
    if (meta.total === 0) return ['No hay cajas abiertas.'];
    return [
      ...data.map((session) => {
        const opened = new Date(session.opened_at);
        return `• ${clip(session.register?.name ?? 'Caja')}, desde ${formatStoreDate(opened, tz)} ${formatStoreTime(opened, tz)}`;
      }),
      ...more(data.length, meta.total),
    ];
  }

  private async paymentsToConfirm(tz: string): Promise<string[]> {
    const where = { status: 'awaiting_confirmation' } satisfies Prisma.payment_requestsWhereInput;
    const [rows, total, money] = await Promise.all([
      this.prisma.payment_requests.findMany({
        where,
        orderBy: { transfer_submitted_at: 'asc' },
        take: MAX_ROWS,
        select: { amount: true, transfer_submitted_at: true, created_at: true },
      }),
      this.prisma.payment_requests.count({ where }),
      this.moneyFormat(),
    ]);
    if (total === 0) return ['No hay pagos por confirmar.'];
    return [
      ...rows.map((row) => {
        const sent = row.transfer_submitted_at ?? row.created_at;
        return `• ${money(Number(row.amount))}, del ${formatStoreDate(sent, tz)} ${formatStoreTime(sent, tz)}`;
      }),
      ...more(rows.length, total),
    ];
  }

  /** Lo que llegó hoy sin pasar por el mostrador, como el aviso de pedido nuevo. */
  private async newOrders(tz: string, now: Date): Promise<string[]> {
    const day = localDateString(now, tz);
    const { startDate, endDate } = resolveLocalDateRange({ date_from: day, date_to: day }, tz);
    const where = {
      created_at: { gte: startDate, lte: endDate },
      channel: { in: ['ecommerce', 'whatsapp', 'agent'] },
      state: { notIn: ['draft', 'cancelled', 'refunded'] },
    } satisfies Prisma.ordersWhereInput;
    const [rows, total, money] = await Promise.all([
      this.prisma.orders.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take: MAX_ROWS,
        select: { order_number: true, grand_total: true, created_at: true },
      }),
      this.prisma.orders.count({ where }),
      this.moneyFormat(),
    ]);
    if (total === 0) return ['Hoy no han llegado pedidos.'];
    return [
      ...rows.map(
        (row) =>
          `• ${row.order_number}: ${money(Number(row.grand_total))}${row.created_at ? `, ${formatStoreTime(row.created_at, tz)}` : ''}`,
      ),
      ...more(rows.length, total),
    ];
  }

  /** Con los centavos que tenga: la persona debe escribir ese mismo valor. */
  exactMoney(): Promise<(value: number) => string> {
    return this.moneyFormat(true);
  }

  private async moneyFormat(exact = false): Promise<(value: number) => string> {
    const code = await this.settings.getStoreCurrency();
    const currency = await this.global_prisma.currencies.findUnique({
      where: { code },
      select: { symbol: true, decimal_places: true },
    });
    const symbol = currency?.symbol ?? '$';
    const decimals = currency?.decimal_places ?? 2;
    return (value) => {
      const digits = exact && !Number.isInteger(value) ? Math.max(decimals, 2) : decimals;
      return `${value < 0 ? '-' : ''}${symbol}${Math.abs(value).toLocaleString('es-CO', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      })}`;
    };
  }
}

function clip(name: string): string {
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

function more(shown: number, total: number): string[] {
  return total > shown ? [`Son ${total} en total. Mira el resto en Vendix.`] : [];
}
