import { Prisma } from '@prisma/client';
import type { ReportColumn } from '@common/reports/report-column.types';
import { REFUND_ITEMS_NET_SELECT } from '../shared/refund-cancelled-lines.util';
import { ORDER_CHANNEL_LABELS, ORDER_STATE_LABELS } from './order-labels.util';

/** Rows of one orders Excel; above it the export refuses, never truncates. */
export const MAX_ORDERS_EXPORT_ROWS = 10_000;

/** Only what the Excel shows, and what «Neto actual» and «Saldo» need. */
export const ORDERS_EXPORT_SELECT = {
  id: true,
  order_number: true,
  customer_id: true,
  customer_alias: true,
  channel: true,
  state: true,
  created_at: true,
  grand_total: true,
  remaining_balance: true,
  payment_form: true,
  payments: { select: { state: true, amount: true, withheld_amount: true } },
  refunds: {
    where: { state: 'completed' },
    select: { amount: true, refund_items: REFUND_ITEMS_NET_SELECT },
  },
  users: { select: { first_name: true, last_name: true, legal_name: true } },
  table_sessions: {
    take: 1,
    orderBy: { id: 'desc' },
    select: { table: { select: { name: true, zone: true } } },
  },
  service_session: { select: { station: { select: { name: true } } } },
} satisfies Prisma.ordersSelect;

type OrderExportSource = Prisma.ordersGetPayload<{ select: typeof ORDERS_EXPORT_SELECT }>;

export interface OrderExportRow {
  order_number: string;
  customer: string;
  channel: string;
  state: string;
  net_total: number;
  pending_balance: number;
  created_at: Date | null;
  table: string;
  station: string;
}

function customerName(order: OrderExportSource): string {
  const alias = order.customer_alias?.trim();
  if (alias) return alias;
  const user = order.users;
  const legal = user?.legal_name?.trim();
  if (legal) return legal;
  const full = `${user?.first_name ?? ''} ${user?.last_name ?? ''}`.trim();
  return full || (order.customer_id ? 'N/A' : 'Consumidor Final');
}

/** One row with the same labels and figures as the list. */
export function toOrderExportRow(
  order: OrderExportSource,
  figures: { net_total: number; pending_balance: number; is_partially_refunded: boolean },
): OrderExportRow {
  const table = order.table_sessions[0]?.table;
  return {
    order_number: order.order_number,
    customer: customerName(order),
    channel: ORDER_CHANNEL_LABELS[order.channel] ?? order.channel,
    state: figures.is_partially_refunded
      ? 'Reembolso parcial'
      : (ORDER_STATE_LABELS[order.state] ?? order.state),
    net_total: figures.net_total,
    pending_balance: figures.pending_balance,
    created_at: order.created_at,
    table: table ? (table.zone ? `${table.name} (${table.zone})` : table.name) : '',
    station: order.service_session?.station?.name ?? '',
  };
}

/** Columns of the list; «Mesa» and «Estación» only when some order has one. */
export function orderExportColumns(rows: OrderExportRow[]): ReportColumn[] {
  return [
    { key: 'order_number', header: 'Orden', type: 'text', width: 20 },
    { key: 'customer', header: 'Cliente', type: 'text', width: 32 },
    { key: 'channel', header: 'Canal', type: 'text', width: 14 },
    { key: 'state', header: 'Estado', type: 'text', width: 18 },
    { key: 'net_total', header: 'Neto actual', type: 'currency' },
    { key: 'pending_balance', header: 'Saldo', type: 'currency' },
    { key: 'created_at', header: 'Fecha', type: 'datetime' },
    ...(rows.some((row) => row.table)
      ? [{ key: 'table', header: 'Mesa', type: 'text' as const, width: 20 }]
      : []),
    ...(rows.some((row) => row.station)
      ? [{ key: 'station', header: 'Estación', type: 'text' as const, width: 20 }]
      : []),
  ];
}
