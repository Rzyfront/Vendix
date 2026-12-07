import type { ProductionOrderRef } from '../../restaurant-ops/production/interfaces/production-order.interface';
import { scheduledStatusAccent } from '../../../../../shared/utils/status-tone.util';

/**
 * Tipos mínimos del módulo "Pedidos programados". Reflejan el contrato de la
 * API (`/store/scheduled-orders/*`) descrito en el documento de feature.
 */

export type ScheduledOrderStatus =
  | 'scheduled'
  | 'in_production'
  | 'ready'
  | 'delivered'
  | 'no_show'
  | 'cancelled';

export type AgendaViewMode = 'week' | 'day';

export const STATUS_LABELS: Record<ScheduledOrderStatus, string> = {
  scheduled: 'Programada',
  in_production: 'En producción',
  ready: 'Lista',
  delivered: 'Entregada',
  no_show: 'No recogida',
  cancelled: 'Cancelada',
};

/**
 * Status the agenda shows (S23). The backend derives it at read time from the
 * sale, its production and the kitchen (`display_status`); the stored
 * `status` is only the history. "Vencido" replaces the old manual "No recogida".
 */
export type ScheduledOrderDisplayStatus =
  | 'scheduled'
  | 'in_production'
  | 'ready'
  | 'delivered'
  | 'expired'
  | 'cancelled';

export const DISPLAY_STATUS_LABELS: Record<ScheduledOrderDisplayStatus, string> = {
  scheduled: 'Programada',
  in_production: 'En producción',
  ready: 'Lista',
  delivered: 'Entregada',
  expired: 'Vencido',
  cancelled: 'Cancelada',
};

export const DISPLAY_STATUS_ORDER: ScheduledOrderDisplayStatus[] = [
  'scheduled',
  'in_production',
  'ready',
  'delivered',
  'expired',
  'cancelled',
];

/**
 * Estados mostrados desde los que aún se puede reprogramar (arrastrar): un
 * pedido vencido (franja pasada sin entrega) se puede mover a otra franja.
 */
export const RESCHEDULABLE_STATUSES: ScheduledOrderDisplayStatus[] = [
  'scheduled',
  'in_production',
  'ready',
  'expired',
];

/** Estados guardados que el backend acepta al reprogramar. */
export const RESCHEDULABLE_STORED_STATUSES: ScheduledOrderStatus[] = [
  'scheduled',
  'in_production',
  'ready',
];

export interface FulfillmentSlot {
  /** ISO UTC */
  start: string;
  end: string;
  /** Hora local de la tienda, "HH:mm" */
  local_start: string;
  local_end: string;
  capacity: number;
  taken: number;
  available: boolean;
  blocked_reason: 'lead_time' | 'too_far' | 'slot_full' | 'day_full' | null;
}

export interface FulfillmentDay {
  /** YYYY-MM-DD en la zona de la tienda */
  date: string;
  day_of_week: number;
  blocked_reason: 'day_blocked' | null;
  exception_reason: string | null;
  day_capacity: number | null;
  day_taken: number;
  slots: FulfillmentSlot[];
}

export interface ScheduledOrderOptionLine {
  group_name: string;
  option_name: string;
  quantity: number | string;
  uom?: string | null;
  scope?: 'per_unit' | 'per_line';
  /** Nota del cajero para esta adición (QUI-994). */
  note?: string | null;
}

/** Destino de una línea de venta de restaurante (QUI-999); NULL = línea anterior. */
export type FulfillmentDestination = 'kds' | 'production' | 'stock';

export const DESTINATION_LABELS: Record<FulfillmentDestination, string> = {
  kds: 'KDS',
  production: 'Producción',
  stock: 'Del stock',
};

export interface ScheduledOrderItem {
  id: number;
  product_name: string;
  /** Contrato T12: destino por línea, producto y si es producible. */
  fulfillment_destination?: FulfillmentDestination | null;
  product_id?: number | null;
  product_type?: string | null;
  is_producible?: boolean | null;
  /** T13 (QUI-995): orden de producción ligada a una línea `production`; null si no existe. */
  production_order?: ProductionOrderRef | null;
  variant_attributes?: string | Record<string, unknown> | null;
  quantity: number | string;
  notes?: string | null;
  order_item_options?: ScheduledOrderOptionLine[];
}

export interface ScheduledOrderCustomer {
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface ScheduledOrder {
  id: number;
  order_id: number;
  /** ISO UTC */
  scheduled_start: string;
  scheduled_end: string;
  fulfillment_type: 'pickup' | 'delivery';
  /** Stored status (history only). The agenda reads `display_status`. */
  status: ScheduledOrderStatus;
  /** Derived at read time from the sale, its production and the kitchen. */
  display_status: ScheduledOrderDisplayStatus;
  produced_at: string | null;
  ready_at: string | null;
  delivered_at: string | null;
  order: {
    id: number;
    order_number: string;
    grand_total: number | string;
    state: string;
    /** Alias de cliente en venta anónima (excluyente con `users`). */
    customer_alias?: string | null;
    users: ScheduledOrderCustomer | null;
    order_items: ScheduledOrderItem[];
  };
}

export interface ScheduledOrderChange {
  change_type: 'created' | 'status' | 'reschedule';
  from_status: ScheduledOrderStatus | null;
  to_status: ScheduledOrderStatus | null;
  from_start: string | null;
  to_start: string | null;
  created_at: string;
  changed_by: { first_name?: string | null; last_name?: string | null } | null;
}

export interface ScheduledOrderDetail extends ScheduledOrder {
  changes: ScheduledOrderChange[];
  /** Platos preparados no-lote aún sin enviar a cocina (botón "Enviar a cocina"). */
  pending_kitchen_item_count?: number;
}

export interface ProductionOption {
  group_name: string;
  option_name: string;
  quantity: number | string;
  uom?: string | null;
  /** Nota del cajero para esta adición (QUI-994). */
  note?: string | null;
}

export interface ProductionOrderItem {
  product_name: string;
  variant_attributes?: string | Record<string, unknown> | null;
  quantity: number | string;
  /** Nota de la línea (dedicatoria). */
  notes?: string | null;
  /** T13: orden de producción ligada a la línea; null si no existe. */
  production_order?: ProductionOrderRef | null;
  options: ProductionOption[];
}

export interface ProductionOrder {
  schedule_id: number;
  order_id: number;
  order_number: string;
  status: ScheduledOrderStatus;
  customer_name: string | null;
  /** Nota de la orden (cualquier canal): siempre visible. */
  order_notes?: string | null;
  items: ProductionOrderItem[];
}

export interface ProductionSlot {
  start: string;
  end: string;
  local_start: string;
  local_end: string;
  orders: ProductionOrder[];
}

export interface ProductionIngredient {
  product_id: number;
  name: string;
  quantity: number | string;
  uom: string | null;
}

export interface ProductionList {
  date: string;
  slots: ProductionSlot[];
  ingredients: ProductionIngredient[];
}

export interface AgendaPreference {
  view: AgendaViewMode;
  status: ScheduledOrderDisplayStatus | 'all';
}

/** Describe un `variant_attributes` (texto u objeto) como texto legible. */
export function describeVariant(
  value: string | Record<string, unknown> | null | undefined,
): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return Object.values(value)
    .filter((v) => v !== null && v !== undefined && v !== '')
    .map((v) => String(v))
    .join(' / ');
}

export function customerName(
  u: ScheduledOrderCustomer | null | undefined,
  alias?: string | null,
): string {
  const full = u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : '';
  return full || alias?.trim() || 'Cliente general';
}

const UOM_LABELS: Record<string, string> = {
  unit: 'und',
  units: 'und',
  piece: 'und',
  pieces: 'und',
  unidad: 'und',
  unidades: 'und',
};

/** Unidad de medida en español ("unit" → "und"); las demás (g, ml, kg) pasan igual. */
export function uomLabel(uom: string | null | undefined): string {
  const key = (uom ?? '').trim();
  if (!key) return '';
  return UOM_LABELS[key.toLowerCase()] ?? key;
}

/**
 * Color de acento por estado (bordes, puntos de la leyenda y tintes; nunca
 * texto). Sale de la escala única de estados (QUI-1014): el mismo color que el
 * estado tiene en el detalle de la orden, Producción y KDS, y sin depender del
 * color de marca de la tienda.
 */
export const DISPLAY_STATUS_COLORS: Record<ScheduledOrderDisplayStatus, string> = {
  scheduled: scheduledStatusAccent('scheduled'),
  in_production: scheduledStatusAccent('in_production'),
  ready: scheduledStatusAccent('ready'),
  delivered: scheduledStatusAccent('delivered'),
  expired: scheduledStatusAccent('expired'),
  cancelled: scheduledStatusAccent('cancelled'),
};
