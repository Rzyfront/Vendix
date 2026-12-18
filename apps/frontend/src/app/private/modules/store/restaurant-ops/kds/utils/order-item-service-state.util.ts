import type {
  KitchenTicketItemRef,
  KitchenTicketItemRefStatus,
} from '../../tables/interfaces/table.interface';

/**
 * QUI-1192 — service state of an order line (kitchen + delivery), shared by
 * the table session page and the station attention page so both follow ONE
 * rule. Pure functions: the pages own their signals (live KDS map, physical
 * kitchen mode) and pass them in.
 */
export interface ServiceStateLine {
  id: number;
  delivered_at?: string | Date | null;
  kitchen_ticket_items?: KitchenTicketItemRef[] | null;
}

/**
 * Most recent KDS row wins: rows arrive DESC by id, so `rows[0]` is the
 * current state. A fresh ticket after a delivered/cancelled one has the
 * higher id. Null when the line was never fired.
 */
export function latestKitchenStatus(
  line: ServiceStateLine,
): KitchenTicketItemRefStatus | null {
  const rows = line.kitchen_ticket_items ?? [];
  return rows.length ? (rows[0].status as KitchenTicketItemRefStatus) : null;
}

/**
 * The order delivery fact outranks a stale KDS/SSE projection; otherwise the
 * live SSE state wins over the snapshot read with the session.
 */
export function resolveKitchenStatus(
  line: ServiceStateLine,
  live: ReadonlyMap<number, KitchenTicketItemRefStatus>,
): KitchenTicketItemRefStatus | null {
  if (line.delivered_at != null) return 'delivered';
  return live.get(line.id) ?? latestKitchenStatus(line);
}

export interface KitchenRouteFacts {
  /** The store runs the kitchen flow (restaurant industry). */
  isRestaurant: boolean;
  item_type?: string | null;
  product_type?: string | null;
  skip_kds?: boolean | null;
  fulfillment_destination?: string | null;
  /** Latest KDS row status; a fired line always goes through the kitchen. */
  latestKitchenStatus?: KitchenTicketItemRefStatus | null;
}

/**
 * Mirror of the `requiresKitchen` axis of the backend `canDeliverItem`
 * (`order-action-policy.util.ts`): a line already on the KDS goes through the
 * kitchen; otherwise only a prepared dish of a restaurant store that the QUI-999
 * matrix did not route to stock or production.
 */
export function lineRequiresKitchen(facts: KitchenRouteFacts): boolean {
  if (facts.latestKitchenStatus != null) return true;
  if (!facts.isRestaurant) return false;
  const destination = facts.fulfillment_destination ?? null;
  const notKdsManaged =
    destination === 'stock' ||
    destination === 'production' ||
    (destination == null && facts.skip_kds === true);
  if (notKdsManaged) return false;
  return (
    facts.item_type === 'prepared' ||
    (facts.product_type === 'prepared' && !facts.skip_kds)
  );
}

export interface DeliverableFacts {
  delivered: boolean;
  cancelled: boolean;
  /** The line goes through the kitchen (prepared dish routed to the KDS). */
  needsKitchen: boolean;
  kitchenStatus: KitchenTicketItemRefStatus | null;
  physicalKitchen: boolean;
}

/**
 * Mirror of the backend `canDeliverItem`: what is not cooked is delivered
 * straight from the row; a dish waits for `ready` (or `expired`, QUI-761);
 * with a physical kitchen (no KDS marking ready) it is delivered by hand from
 * pending / in preparation / ready.
 */
export function canDeliverLine(facts: DeliverableFacts): boolean {
  if (facts.delivered || facts.cancelled) return false;
  if (!facts.needsKitchen) return true;
  const status = facts.kitchenStatus;
  if (status === 'expired') return true;
  if (facts.physicalKitchen) {
    return status === 'pending' || status === 'in_preparation' || status === 'ready';
  }
  return status === 'ready';
}

/** Operator-facing hint explaining the kitchen state of a line. */
export function deliverHintFor(
  status: KitchenTicketItemRefStatus | null,
): string {
  switch (status) {
    case 'pending':
      return 'Aún pendiente en cocina. Espera a que el KDS lo marque como listo.';
    case 'in_preparation':
      return 'Aún en preparación en cocina.';
    case 'ready':
      return 'Listo para entregar al cliente.';
    case 'delivered':
      return 'Ya fue entregado.';
    case 'cancelled':
      return 'Fue cancelado en cocina.';
    case 'expired':
      return 'Venció al cerrar el día de negocio sin entregarse. Puedes marcarlo como entregado o reenviarlo a cocina.';
    default:
      return 'Aún no se ha enviado a cocina.';
  }
}

/**
 * One-glance phase of a line (QUI-1192 S1.5):
 *  - `to_fire`: a kitchen dish not sent yet;
 *  - `in_kitchen`: pending or in preparation on the KDS;
 *  - `to_deliver`: ready (or expired, or nothing to cook): waiting for «Entregar»;
 *  - `delivered` / `cancelled`.
 */
export type LineServicePhase =
  | 'to_fire'
  | 'in_kitchen'
  | 'to_deliver'
  | 'delivered'
  | 'cancelled';

export function lineServicePhase(
  facts: Omit<DeliverableFacts, 'physicalKitchen'>,
): LineServicePhase {
  if (facts.cancelled) return 'cancelled';
  if (facts.delivered) return 'delivered';
  if (!facts.needsKitchen) return 'to_deliver';
  switch (facts.kitchenStatus) {
    case null:
      return 'to_fire';
    case 'pending':
    case 'in_preparation':
      return 'in_kitchen';
    case 'cancelled':
      return 'cancelled';
    case 'delivered':
      return 'delivered';
    default:
      return 'to_deliver';
  }
}

/**
 * QUI-1278 — kitchen label of a line. A delivery-only line (a product that is
 * not prepared) is «Por entregar» while it waits on the KDS and «Entregado»
 * once handed over; it never reads «Cocina: listo».
 */
export function kitchenLineLabel(
  status: string,
  isDeliveryOnly: boolean | null | undefined,
  fallback: string,
): string {
  if (isDeliveryOnly !== true) return fallback;
  if (status === 'ready') return 'Por entregar';
  if (status === 'delivered') return 'Entregado';
  return fallback;
}
