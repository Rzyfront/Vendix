import type { Prisma } from '@prisma/client';
import type { OrderFieldChange } from './order-history.types';

/**
 * Historial de auditoría de órdenes — foto de la orden y sus ítems antes y
 * después de una edición, y diff campo a campo. Puro (sin Prisma ni Nest) para
 * probarse sin TestBed.
 *
 * Campos que NO se auditan aquí porque ya tienen su propio evento:
 * `state` (`state_changed`/`state_forced`), `customer_id`
 * (`customer_changed`), `total_paid`/`remaining_balance` (pagos y
 * reembolsos), y la cancelación de ítems (`item_cancelled`).
 */
export const ORDER_AUDIT_FIELDS = [
  'customer_alias',
  'notes',
  'internal_notes',
  'currency',
  'subtotal_amount',
  'discount_amount',
  'tax_amount',
  'shipping_cost',
  'shipping_tax_amount',
  'tip_amount',
  'grand_total',
  'coupon_code',
  'delivery_type',
  'shipping_method_id',
  'shipping_rate_id',
  'shipping_address_id',
  'billing_address_id',
  'payment_form',
  'credit_type',
  'tip_waiter_id',
  'estimated_ready_at',
  'estimated_delivered_at',
  'claimed_by_carrier_user_id',
] as const;

export const ORDER_ITEM_AUDIT_FIELDS = [
  'product_variant_id',
  'quantity',
  'unit_price',
  'discount_amount',
  'tax_amount_item',
  'total_price',
  'notes',
  'is_takeaway',
] as const;

type OrderAuditField = (typeof ORDER_AUDIT_FIELDS)[number];
type OrderItemAuditField = (typeof ORDER_ITEM_AUDIT_FIELDS)[number];

/**
 * Select de Prisma que arma la foto. Solo columnas, sin relaciones pesadas.
 * Debe listar los mismos campos que `ORDER_AUDIT_FIELDS` /
 * `ORDER_ITEM_AUDIT_FIELDS` (lo comprueba el spec).
 */
export const ORDER_AUDIT_SELECT = {
  customer_alias: true,
  notes: true,
  internal_notes: true,
  currency: true,
  subtotal_amount: true,
  discount_amount: true,
  tax_amount: true,
  shipping_cost: true,
  shipping_tax_amount: true,
  tip_amount: true,
  grand_total: true,
  coupon_code: true,
  delivery_type: true,
  shipping_method_id: true,
  shipping_rate_id: true,
  shipping_address_id: true,
  billing_address_id: true,
  payment_form: true,
  credit_type: true,
  tip_waiter_id: true,
  estimated_ready_at: true,
  estimated_delivered_at: true,
  claimed_by_carrier_user_id: true,
  order_items: {
    select: {
      id: true,
      product_id: true,
      product_name: true,
      variant_attributes: true,
      product_variant_id: true,
      quantity: true,
      unit_price: true,
      discount_amount: true,
      tax_amount_item: true,
      total_price: true,
      notes: true,
      is_takeaway: true,
    },
    orderBy: { id: 'asc' as const },
  },
} satisfies Prisma.ordersSelect;

export type AuditValue = string | number | boolean | null;

export interface OrderItemAuditSnapshot {
  id: number;
  product_id: number | null;
  product_name: string;
  variant_attributes: string | null;
  values: Record<OrderItemAuditField, AuditValue>;
}

export interface OrderAuditSnapshot {
  values: Record<OrderAuditField, AuditValue>;
  items: OrderItemAuditSnapshot[];
}

export interface OrderItemAuditDiff {
  added: OrderItemAuditSnapshot[];
  removed: OrderItemAuditSnapshot[];
  updated: Array<{ before: OrderItemAuditSnapshot; after: OrderItemAuditSnapshot; changes: OrderFieldChange[] }>;
}

export interface OrderAuditDiff {
  changes: OrderFieldChange[];
  items: OrderItemAuditDiff;
}

/**
 * `internal_notes` guarda a veces un sobre JSON
 * (`{ _flow_metadata, notes }`) que escribe el flujo de estados. Para el
 * historial interesa solo el texto que ve el operador: así un cambio de
 * metadata del flujo no se reporta como "edición de notas".
 */
export function humanizeInternalNotes(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const text = String(raw);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && '_flow_metadata' in parsed) {
      const notes = (parsed as { notes?: unknown }).notes;
      return typeof notes === 'string' && notes.trim() ? notes : null;
    }
  } catch {
    // Texto plano escrito a mano.
  }
  return text;
}

/** Decimal/Date/number/string → valor JSON comparable y estable. */
export function normalizeAuditValue(value: unknown): AuditValue {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value;
  // Prisma.Decimal y similares.
  if (typeof (value as { toString?: unknown }).toString === 'function') {
    const asText = String(value);
    const asNumber = Number(asText);
    return Number.isFinite(asNumber) && asText.trim() !== '' ? asNumber : asText;
  }
  return null;
}

function sameValue(a: AuditValue, b: AuditValue): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 0.005;
  }
  return a === b;
}

/** Construye la foto desde la fila de Prisma (`ORDER_AUDIT_SELECT`). */
export function toOrderAuditSnapshot(row: Record<string, unknown>): OrderAuditSnapshot {
  const values = {} as Record<OrderAuditField, AuditValue>;
  for (const field of ORDER_AUDIT_FIELDS) {
    values[field] =
      field === 'internal_notes'
        ? humanizeInternalNotes(row[field])
        : normalizeAuditValue(row[field]);
  }
  const rawItems = Array.isArray(row.order_items) ? (row.order_items as Record<string, unknown>[]) : [];
  const items = rawItems.map((item) => {
    const itemValues = {} as Record<OrderItemAuditField, AuditValue>;
    for (const field of ORDER_ITEM_AUDIT_FIELDS) {
      itemValues[field] = normalizeAuditValue(item[field]);
    }
    return {
      id: Number(item.id),
      product_id: item.product_id == null ? null : Number(item.product_id),
      product_name: String(item.product_name ?? ''),
      variant_attributes: item.variant_attributes == null ? null : String(item.variant_attributes),
      values: itemValues,
    };
  });
  return { values, items };
}

function diffValues<F extends string>(
  fields: readonly F[],
  before: Record<F, AuditValue>,
  after: Record<F, AuditValue>,
): OrderFieldChange[] {
  const changes: OrderFieldChange[] = [];
  for (const field of fields) {
    if (!sameValue(before[field], after[field])) {
      changes.push({ field, from: before[field], to: after[field] });
    }
  }
  return changes;
}

const productKey = (item: OrderItemAuditSnapshot) =>
  `${item.product_id ?? 'x'}:${item.values.product_variant_id ?? 'x'}`;

/**
 * Empareja ítems por id; los que quedan sin pareja (editores que borran y
 * recrean las líneas) se emparejan por producto+variante en orden. Lo que
 * sigue sin pareja es alta o baja real.
 */
export function diffOrderItems(
  before: OrderItemAuditSnapshot[],
  after: OrderItemAuditSnapshot[],
): OrderItemAuditDiff {
  const result: OrderItemAuditDiff = { added: [], removed: [], updated: [] };
  const afterById = new Map(after.map((item) => [item.id, item]));
  const pendingBefore: OrderItemAuditSnapshot[] = [];
  const matchedAfter = new Set<number>();

  const pushPair = (prev: OrderItemAuditSnapshot, next: OrderItemAuditSnapshot) => {
    matchedAfter.add(next.id);
    const changes = diffValues(ORDER_ITEM_AUDIT_FIELDS, prev.values, next.values);
    if (changes.length > 0) result.updated.push({ before: prev, after: next, changes });
  };

  for (const prev of before) {
    const next = afterById.get(prev.id);
    if (next) pushPair(prev, next);
    else pendingBefore.push(prev);
  }

  const pendingAfter = after.filter((item) => !matchedAfter.has(item.id));
  for (const prev of pendingBefore) {
    const index = pendingAfter.findIndex((item) => productKey(item) === productKey(prev));
    if (index >= 0) {
      const [next] = pendingAfter.splice(index, 1);
      pushPair(prev, next);
    } else {
      result.removed.push(prev);
    }
  }
  result.added.push(...pendingAfter);
  return result;
}

export function diffOrderSnapshots(
  before: OrderAuditSnapshot,
  after: OrderAuditSnapshot,
): OrderAuditDiff {
  return {
    changes: diffValues(ORDER_AUDIT_FIELDS, before.values, after.values),
    items: diffOrderItems(before.items, after.items),
  };
}

/** Fila mínima de `audit_logs` que la línea de tiempo necesita. */
export interface LegacyAuditLogRow {
  id: number;
  action: string;
  old_values?: unknown;
  new_values?: unknown;
  created_at: Date | string | null;
  users?: { id: number; first_name: string | null; last_name: string | null } | null;
}

/**
 * Orden anterior al historial inmutable: proyecta una fila de `audit_logs`
 * con la forma de evento de la línea de tiempo (`event_type: 'legacy_audit'`,
 * id string que no choca con los reales). La fila cruda va en
 * `payload.audit_log` para que el panel la etiquete como siempre. Solo
 * lectura: no se escribe en `order_events`.
 */
export function legacyAuditTimelineEvent(log: LegacyAuditLogRow) {
  const stateOf = (values: unknown): string | null => {
    const state = (values as { state?: unknown } | null | undefined)?.state;
    return typeof state === 'string' ? state : null;
  };
  return {
    id: `audit-log-${log.id}`,
    event_type: 'legacy_audit' as const,
    from_state: stateOf(log.old_values),
    to_state: stateOf(log.new_values),
    actor: log.users
      ? {
          user_id: log.users.id,
          name: `${log.users.first_name ?? ''} ${log.users.last_name ?? ''}`.trim(),
        }
      : null,
    actor_source: log.users ? ('http' as const) : ('system' as const),
    payment_id: null,
    order_item_id: null,
    amount: null,
    payload: {
      audit_log: {
        action: log.action,
        old_values: log.old_values ?? null,
        new_values: log.new_values ?? null,
      },
    },
    created_at: log.created_at,
  };
}
