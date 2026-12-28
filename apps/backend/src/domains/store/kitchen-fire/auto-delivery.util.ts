import type { Prisma } from '@prisma/client';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { bookingMarkersOf } from '@common/utils/booking-note-marker.util';
import { canDeliverItem } from '../orders/order-flow/order-action-policy.util';
import { isKdsDeliveryLine, resolveKdsDeliveryStorePolicy } from './kds-delivery.util';
import { normalizeKitchenMode } from './kitchen-mode.util';

/**
 * QUI-1458 — «Entregas automáticas» (`restaurant.auto_delivery`): regla ÚNICA
 * de qué líneas se dan por entregadas solas. Mesa, estación, caja, QR, Vex y
 * cocina solo avisan «esto se guardó»; aquí se decide si aplica y
 * `AutoDeliveryListener` entrega con el mismo
 * `OrderFlowService.deliverOrderItem` del botón «Entregar» (existencias
 * incluidas). Ausente = apagado.
 *
 * | Línea                                             | Se entrega          |
 * | no pasa por cocina ni por una estación            | al agregarla        |
 * | plato o bebida con pantalla (KDS)                 | al darle «Listo»    |
 * | plato con cocina en papel                         | al enviarlo         |
 * | sin cocina, de un pedido programado o en línea    | al enviar el pedido |
 * | sin cocina, pedida por QR                         | al enviar o cobrar  |
 * | sin cocina, a domicilio · producción · con reserva | nunca sola          |
 */

/** Algo se guardó y puede haber líneas por entregar solas. Interno, tras el commit. */
export const AUTO_DELIVERY_EVENT = 'order.auto_delivery_requested';

/** Una línea se entregó sola. Interno: la atención de estación lo refleja. */
export const ORDER_ITEM_AUTO_DELIVERED_EVENT = 'order.item_auto_delivered';

/**
 * `added`: se agregó a la cuenta. `sent`: el pedido se confirmó o se envió.
 * `ready`: su estación le dio «Listo».
 */
export type AutoDeliveryTrigger = 'added' | 'sent' | 'ready';

export interface AutoDeliveryRequest {
  store_id: number;
  order_id: number;
  trigger: AutoDeliveryTrigger;
  /** Líneas que acaban de cambiar. Lo que ya estaba pendiente no se toca. */
  order_item_ids?: number[];
  /** Tickets de cocina que acaban de cambiar: aportan sus líneas. */
  ticket_ids?: number[];
  /** Venta completa recién confirmada (caja). En mesas y estaciones se ignora. */
  whole_order?: boolean;
  /** Solo si la orden ya no debe nada: quien avisa no sabe si fue un abono. */
  only_if_paid?: boolean;
  /** El comensal lo pidió por QR: espera a que el pedido se envíe. */
  awaits_confirmation?: boolean;
  /** `store_settings.settings` que esta misma acción acaba de leer: ahorra esa consulta. */
  settings?: unknown;
}

interface AutoDeliveryEmitter {
  emit?: (event: string, payload: AutoDeliveryRequest) => unknown;
}

/** Avisa tras el commit. Nunca lanza: lo guardado no depende de la entrega. */
export function requestAutoDelivery(
  emitter: AutoDeliveryEmitter | null | undefined,
  request: AutoDeliveryRequest,
): void {
  try {
    emitter?.emit?.(AUTO_DELIVERY_EVENT, request);
  } catch {
    // La línea queda pendiente y se entrega con el botón de siempre.
  }
}

/** ¿La tienda tiene encendidas las entregas automáticas? Solo restaurantes. */
export function isAutoDeliveryEnabled(facts: { industries: unknown; settings: unknown }): boolean {
  const restaurant = (facts.settings as { restaurant?: { auto_delivery?: unknown } } | null)?.restaurant;
  return (
    restaurant?.auto_delivery === true &&
    storeIsRestaurant(facts.industries as string[] | null | undefined)
  );
}

interface StoreFactsReader {
  store_settings: { findFirst(args: object): PromiseLike<{ settings: unknown } | null> };
  stores: { findFirst(args: object): PromiseLike<{ industries: unknown } | null> };
}

/** Lee la tienda; `null` = apagado (sin una segunda consulta). `known` = ajustes ya leídos. */
export async function loadAutoDeliveryStore(
  client: StoreFactsReader,
  storeId: number,
  known?: unknown,
): Promise<{ industries: unknown; settings: unknown } | null> {
  const settings =
    known !== undefined
      ? known
      : ((
          await client.store_settings.findFirst({
            where: { store_id: storeId },
            select: { settings: true },
          })
        )?.settings ?? null);
  if ((settings as { restaurant?: { auto_delivery?: unknown } } | null)?.restaurant?.auto_delivery !== true) {
    return null;
  }
  const store = await client.stores.findFirst({
    where: { id: storeId },
    select: { industries: true },
  });
  const facts = { industries: store?.industries, settings };
  return isAutoDeliveryEnabled(facts) ? facts : null;
}

export interface AutoDeliveryOrderFacts {
  state: string;
  channel?: string | null;
  delivery_type?: string | null;
  scheduled: boolean;
}

export interface AutoDeliveryLineFacts {
  item_type?: string | null;
  skip_kds?: boolean | null;
  fulfillment_destination?: string | null;
  service_line_kind?: string | null;
  notes?: string | null;
  cancelled_at?: Date | null;
  delivered_at?: Date | null;
  product: { product_type: string | null; kds_delivery: boolean | null } | null;
  /** Estado de su última fila de cocina; `null` = nunca se envió. */
  kitchen_status: string | null;
}

/** Con la cuenta cerrada, anulada o sin pagar en línea no hay nada que entregar solo. */
const CLOSED_ORDER_STATES = new Set(['cancelled', 'refunded', 'finished', 'pending_payment']);

/** ¿Esta línea se entrega sola ahora? Quien llama ya comprobó que la opción está encendida. */
export function shouldAutoDeliverLine(
  store: { industries: unknown; settings: unknown },
  order: AutoDeliveryOrderFacts,
  line: AutoDeliveryLineFacts,
  trigger: AutoDeliveryTrigger,
): boolean {
  if (CLOSED_ORDER_STATES.has(order.state) || line.cancelled_at) return false;
  // Producción mueve su propio inventario y termina con su orden de producción.
  if (line.service_line_kind || line.fulfillment_destination === 'production') return false;

  const kitchenMode = normalizeKitchenMode(
    (store.settings as { restaurant?: { kitchen_mode?: unknown } } | null)?.restaurant?.kitchen_mode,
  );

  if (line.kitchen_status != null) {
    // Un plato repetido ya tenía su entrega: solo se cierra su fila de cocina.
    if (line.kitchen_status === 'ready') return true;
    return (
      kitchenMode === 'physical' &&
      !line.delivered_at &&
      (line.kitchen_status === 'pending' || line.kitchen_status === 'in_preparation')
    );
  }

  if (line.delivered_at) return false;
  // Lo que viaja lo entrega el despacho; lo reservado, su cita.
  if (order.delivery_type === 'home_delivery' || order.state === 'shipped') return false;
  if (bookingMarkersOf(line.notes).length > 0) return false;
  // Programados y pedidos en línea esperan a confirmarse y enviarse.
  if (trigger !== 'sent' && (order.scheduled || order.channel === 'ecommerce')) return false;
  // Va a una estación como «Por entregar»: espera su «Listo».
  if (
    isKdsDeliveryLine(resolveKdsDeliveryStorePolicy(store), {
      product: line.product,
      fulfillment_destination: line.fulfillment_destination,
      skip_kds: line.skip_kds,
    })
  ) {
    return false;
  }
  // La misma compuerta del botón: un plato sin enviar a cocina no se entrega.
  return canDeliverItem({
    order_state: order.state,
    item_type: line.item_type,
    product_type: line.product?.product_type,
    skip_kds: line.skip_kds,
    fulfillment_destination: line.fulfillment_destination,
    latestKitchenStatus: null,
    delivered_at: null,
    isRestaurant: true,
    kitchen_mode: kitchenMode,
  }).enabled;
}

/** Lo que la regla necesita de cada línea. */
export const AUTO_DELIVERY_LINE_SELECT = {
  id: true,
  product_name: true,
  item_type: true,
  skip_kds: true,
  fulfillment_destination: true,
  service_line_kind: true,
  notes: true,
  cancelled_at: true,
  delivered_at: true,
  products: { select: { product_type: true, kds_delivery: true } },
  kitchen_ticket_items: { orderBy: { id: 'desc' as const }, take: 1, select: { status: true } },
} satisfies Prisma.order_itemsSelect;

/**
 * Líneas sin cocina de un pedido programado que «Enviar a cocina» entregaría.
 * Un pedido de solo bebidas no tiene platos que enviar: ese toque lo confirma.
 */
export async function loadScheduledLinesDeliveredOnSend(
  client: StoreFactsReader & Pick<Prisma.TransactionClient, 'orders' | 'order_items'>,
  storeId: number,
  orderId: number,
): Promise<number[]> {
  const store = await loadAutoDeliveryStore(client, storeId);
  if (!store) return [];
  const order = await client.orders.findFirst({
    where: { id: orderId, store_id: storeId },
    select: { state: true, channel: true, delivery_type: true },
  });
  if (!order) return [];
  const lines = await client.order_items.findMany({
    where: { order_id: orderId, cancelled_at: null, delivered_at: null, kitchen_ticket_items: { none: {} } },
    orderBy: { id: 'asc' },
    select: AUTO_DELIVERY_LINE_SELECT,
  });
  return lines
    .filter((line) =>
      shouldAutoDeliverLine(
        store,
        { ...order, scheduled: true },
        { ...line, product: line.products, kitchen_status: null },
        'sent',
      ),
    )
    .map((line) => line.id);
}
