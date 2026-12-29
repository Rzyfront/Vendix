import type { Prisma } from '@prisma/client';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../dispatch-notes/utils/return-replacement.util';

/**
 * QUI-1486 — avance del pedido que ve el cliente de la tienda en línea.
 *
 * Único lugar donde se calcula: lo usan la consulta del invitado, la de la
 * cuenta, el `snapshot` y los avisos en vivo, para que todas digan lo mismo.
 * Es solo presentación: no lee ni cambia el flujo de la orden, y el pago no
 * participa (se muestra aparte).
 */
export type CustomerOrderStage =
  | 'confirmed'
  | 'preparing'
  | 'ready'
  | 'on_the_way'
  | 'completed'
  | 'cancelled';

export interface CustomerOrderProgress {
  /** Hay algo que cocinar en un restaurante; sin esto no se nombra la cocina. */
  kitchen: boolean;
  fulfillment: 'delivery' | 'pickup';
  stage: CustomerOrderStage;
}

/** Campos de cada línea y de su comanda que necesita el cálculo. */
export const PROGRESS_KITCHEN_ROW_SELECT = {
  id: true,
  status: true,
  is_delivery_only: true,
} satisfies Prisma.kitchen_ticket_itemsSelect;

/** Remisiones que llevan el pedido al cliente (sin anuladas ni reposiciones). */
export const PROGRESS_DISPATCH_NOTES = {
  where: {
    direction: 'outbound',
    subtype: 'customer_delivery',
    status: { not: 'voided' },
    ...NOT_ANNEXED_REPLACEMENT_WHERE,
  },
  select: { status: true },
} satisfies Prisma.orders$dispatch_notesArgs;

/** Lectura liviana para recalcular el avance ante un aviso en vivo. */
export const CUSTOMER_ORDER_PROGRESS_SELECT = {
  state: true,
  delivery_type: true,
  shipping_address_id: true,
  shipping_address_snapshot: true,
  dispatch_fulfillment: true,
  dispatch_pool_at: true,
  claimed_by_carrier_user_id: true,
  dispatch_notes: PROGRESS_DISPATCH_NOTES,
  stores: { select: { industries: true } },
  order_items: {
    where: { cancelled_at: null },
    select: {
      cancelled_at: true,
      skip_kds: true,
      fulfillment_destination: true,
      products: { select: { product_type: true } },
      kitchen_ticket_items: {
        orderBy: { id: 'desc' },
        select: PROGRESS_KITCHEN_ROW_SELECT,
      },
    },
  },
} satisfies Prisma.ordersSelect;

interface ProgressLine {
  cancelled_at?: Date | null;
  skip_kds?: boolean | null;
  fulfillment_destination?: string | null;
  products?: { product_type?: string | null } | null;
  /** Ordenadas de la más reciente a la más antigua. */
  kitchen_ticket_items?:
    | { status: string; is_delivery_only?: boolean }[]
    | null;
}

export interface CustomerOrderProgressFacts {
  state: string;
  delivery_type?: string | null;
  shipping_address_id?: number | null;
  shipping_address_snapshot?: unknown;
  dispatch_fulfillment?: string | null;
  dispatch_pool_at?: Date | string | null;
  claimed_by_carrier_user_id?: number | null;
  dispatch_notes?: { status: string }[] | null;
  order_items?: ProgressLine[] | null;
}

const IN_KITCHEN = new Set(['pending', 'in_preparation', 'ready']);
const OUT_OF_KITCHEN = new Set(['ready', 'delivered']);
const NOTE_DISPATCHED = new Set(['confirmed', 'delivered', 'invoiced']);
const NOTE_DELIVERED = new Set(['delivered', 'invoiced']);

/** Estado vigente de la línea en cocina; `null` = no ha entrado. */
function kitchenStatus(line: ProgressLine): string | null {
  const rows = (line.kitchen_ticket_items ?? []).filter(
    (row) => !row.is_delivery_only && row.status !== 'cancelled',
  );
  return (rows.find((row) => IN_KITCHEN.has(row.status)) ?? rows[0])?.status ?? null;
}

function needsKitchen(line: ProgressLine): boolean {
  if (kitchenStatus(line)) return true;
  if (line.fulfillment_destination) return line.fulfillment_destination === 'kds';
  return line.products?.product_type === 'prepared' && !line.skip_kds;
}

function fulfillmentOf(
  order: CustomerOrderProgressFacts,
): CustomerOrderProgress['fulfillment'] {
  if (order.delivery_type === 'home_delivery') return 'delivery';
  if (order.delivery_type === 'pickup' || order.delivery_type === 'dine_in') {
    return 'pickup';
  }
  return order.shipping_address_snapshot || order.shipping_address_id
    ? 'delivery'
    : 'pickup';
}

export function customerOrderProgress(
  order: CustomerOrderProgressFacts,
  industries: string[] | null | undefined,
): CustomerOrderProgress {
  const lines = (order.order_items ?? []).filter((line) => !line.cancelled_at);
  const cooked = storeIsRestaurant(industries) ? lines.filter(needsKitchen) : [];
  const fulfillment = fulfillmentOf(order);
  const at = (stage: CustomerOrderStage): CustomerOrderProgress => ({
    kitchen: cooked.length > 0,
    fulfillment,
    stage,
  });

  if (order.state === 'cancelled' || order.state === 'refunded') {
    return at('cancelled');
  }

  const notes = order.dispatch_notes ?? [];
  if (
    order.state === 'delivered' ||
    order.state === 'finished' ||
    (order.dispatch_fulfillment === 'full' &&
      notes.length > 0 &&
      notes.every((note) => NOTE_DELIVERED.has(note.status)))
  ) {
    return at('completed');
  }

  // Despachada, en ruta (salir en ruta confirma la remisión) o tomada por un
  // domiciliario. Sin ese registro no se inventa «En camino»: ofrecerla a los
  // domiciliarios ya confirma la remisión, pero nadie la ha tomado aún.
  const awaitingCarrier =
    order.dispatch_pool_at != null && order.claimed_by_carrier_user_id == null;
  if (
    order.state === 'shipped' ||
    order.claimed_by_carrier_user_id != null ||
    (!awaitingCarrier && notes.some((note) => NOTE_DISPATCHED.has(note.status)))
  ) {
    return at(fulfillment === 'delivery' ? 'on_the_way' : 'ready');
  }

  const statuses = cooked.map(kitchenStatus);
  if (
    statuses.length > 0 &&
    statuses.every((status) => status != null && OUT_OF_KITCHEN.has(status))
  ) {
    return at('ready');
  }
  if (
    order.state === 'processing' ||
    order.state === 'pending_delivery' ||
    awaitingCarrier ||
    statuses.some((status) => status != null)
  ) {
    return at('preparing');
  }
  return at('confirmed');
}
