import type { Prisma } from '@prisma/client';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { bookingMarkersOf } from '@common/utils/booking-note-marker.util';
import type { OrderHistoryService } from '../orders/order-history/order-history.service';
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
 * | sin cocina, pedida por el comensal con el QR      | al enviar o cobrar  |
 * | sin cocina, de una orden guardada o con pago en línea sin confirmar | al cobrar |
 * | sin cocina, a domicilio · producción · con reserva | nunca sola          |
 *
 * Una cuenta de mesa o estación no espera por su canal, la abra quien la abra.
 * Lo cargado a una habitación ya es una cuenta en firme: sus existencias salieron
 * con el cargo y no espera el cobro del hospedaje.
 * Una venta a crédito o contra entrega es una venta en firme: no espera el pago.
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
  /** Se cobró o vendió: toda la venta. En mesas y estaciones, solo lo que esperaba. */
  whole_order?: boolean;
  /** La venta pasó a una mesa: se miran todas sus líneas, que nadie anotó antes. */
  all_lines?: boolean;
  /** Solo si la orden ya no debe nada (`isOrderSettled`): quien avisa no sabe si fue un abono. */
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

/**
 * Deja en el historial quién agregó cada línea: «Deshacer» solo le sirve a esa
 * persona. Con la opción apagada no hay «Deshacer» y no se escribe nada.
 */
export async function recordAddedLines(
  history: Pick<OrderHistoryService, 'recordMany'>,
  tx: Parameters<OrderHistoryService['recordMany']>[0],
  account: { storeId: number; orderId: number; origin: 'table_session' | 'service_station' },
  lines: ReadonlyArray<{ id: number; product_name: string; quantity: number }>,
): Promise<void> {
  if (lines.length === 0) return;
  await history.recordMany(
    tx,
    lines.map((line) => ({
      orderId: account.orderId,
      storeId: account.storeId,
      type: 'item_added' as const,
      orderItemId: line.id,
      payload: { origin: account.origin, product_name: line.product_name, quantity: line.quantity },
    })),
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

/**
 * `table`/`station`: cuenta abierta. `room`: línea ya cargada a una habitación.
 * `sale`: venta sin cuenta (caja, en línea, orden guardada).
 */
export type AutoDeliveryAccount = 'table' | 'station' | 'room' | 'sale';

/**
 * Cómo se paga una orden que sigue en `pending_payment`. `unconfirmed`: pago en
 * línea sin confirmar o un abono.
 */
export type AutoDeliveryPendingPayment = 'credit' | 'on_delivery' | 'unconfirmed';

export interface AutoDeliveryOrderFacts {
  account: AutoDeliveryAccount;
  state: string;
  channel?: string | null;
  delivery_type?: string | null;
  scheduled: boolean;
  /** Solo cuenta en `pending_payment`; ausente = `unconfirmed`. */
  pending_payment?: AutoDeliveryPendingPayment | null;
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
  /** Estado de su última fila de cocina o barra; `null` = nunca se envió. */
  kitchen_status: string | null;
}

/** Qué acaba de pasar con la cuenta. */
export interface AutoDeliveryNotice {
  trigger: AutoDeliveryTrigger;
  /** La cuenta se acaba de cobrar o vender (`whole_order`). */
  charged?: boolean;
  /** El comensal lo pidió por QR y nadie lo ha confirmado. */
  awaits_confirmation?: boolean;
  /**
   * Un envío que todavía falta llevará a la barra lo que no se prepara
   * ({@link barLinesAwaitSend}). Si nada lo va a llevar, no hay «Listo» que esperar.
   */
  bar_lines_await_send?: boolean;
}

/**
 * `confirmation`: que el personal envíe o cobre lo del QR. `sent`: que se envíe
 * el pedido. `payment`: que se cobre. `ready`: que su estación le dé «Listo».
 */
export type AutoDeliveryWait = 'confirmation' | 'sent' | 'payment' | 'ready';

export type AutoDeliveryDecision =
  | { action: 'deliver' }
  | { action: 'wait'; until: AutoDeliveryWait }
  | {
      action: 'skip';
      reason:
        | 'cancelled'
        | 'order_closed'
        | 'production'
        | 'kitchen_closed'
        | 'already_delivered'
        | 'dispatch'
        | 'booking';
    };

const DELIVER: AutoDeliveryDecision = { action: 'deliver' };
const waitFor = (until: AutoDeliveryWait): AutoDeliveryDecision => ({ action: 'wait', until });

/**
 * ÚNICA decisión: ¿esta línea se entrega sola ahora, espera algo o no le toca?
 * Todos los avisos pasan por aquí. Quien llama ya comprobó que la opción está
 * encendida.
 */
export function decideAutoDelivery(
  store: { industries: unknown; settings: unknown },
  order: AutoDeliveryOrderFacts,
  line: AutoDeliveryLineFacts,
  notice: AutoDeliveryNotice,
): AutoDeliveryDecision {
  const onAccount = order.account !== 'sale';
  const inRoom = order.account === 'room';
  if (line.cancelled_at) return { action: 'skip', reason: 'cancelled' };
  // Cobrar cierra la mesa o la atención: es lo que confirma lo pedido por QR.
  // Lo cargado a la habitación puede estar listo después de la salida del huésped.
  const justClosed =
    order.state === 'finished' && onAccount && (inRoom || notice.charged === true);
  if (['cancelled', 'refunded', 'finished'].includes(order.state) && !justClosed) {
    return { action: 'skip', reason: 'order_closed' };
  }
  // Producción mueve su propio inventario y termina con su orden de producción.
  if (line.service_line_kind || line.fulfillment_destination === 'production') {
    return { action: 'skip', reason: 'production' };
  }
  // Las cuentas abiertas viven en `draft`; fuera de ellas es una venta sin cobrar.
  if (order.state === 'draft' && !onAccount) return waitFor('payment');

  const kitchenMode = normalizeKitchenMode(
    (store.settings as { restaurant?: { kitchen_mode?: unknown } } | null)?.restaurant?.kitchen_mode,
  );

  // Con fila de cocina o barra manda su «Listo», aunque la orden no esté pagada.
  if (line.kitchen_status != null) {
    // Un plato repetido ya tenía su entrega: solo se cierra su fila de cocina.
    if (line.kitchen_status === 'ready') return DELIVER;
    if (line.delivered_at) return { action: 'skip', reason: 'already_delivered' };
    if (line.kitchen_status !== 'pending' && line.kitchen_status !== 'in_preparation') {
      return { action: 'skip', reason: 'kitchen_closed' };
    }
    return kitchenMode === 'physical' ? DELIVER : waitFor('ready');
  }

  if (line.delivered_at) return { action: 'skip', reason: 'already_delivered' };
  // Lo que viaja lo entrega el despacho; lo reservado, su cita.
  if (order.delivery_type === 'home_delivery' || order.state === 'shipped') {
    return { action: 'skip', reason: 'dispatch' };
  }
  if (bookingMarkersOf(line.notes).length > 0) return { action: 'skip', reason: 'booking' };

  if (onAccount) {
    if (notice.awaits_confirmation && notice.trigger !== 'sent' && !notice.charged) {
      return waitFor('confirmation');
    }
  } else if (order.scheduled || order.channel === 'ecommerce') {
    // Programados y pedidos en línea esperan a confirmarse y enviarse.
    if (notice.trigger !== 'sent') return waitFor('sent');
  } else if (order.state === 'created' && !notice.charged) {
    // Orden guardada sin cobrar: da igual si la línea venía en ella o se agregó después.
    return waitFor('payment');
  }
  // A crédito o contra entrega la venta ya quedó en firme.
  if (
    order.state === 'pending_payment' &&
    !inRoom &&
    order.pending_payment !== 'credit' &&
    order.pending_payment !== 'on_delivery'
  ) {
    return waitFor('payment');
  }
  // Va a la barra con un envío que falta: espera su «Listo». El cargo a la
  // habitación ya envió lo suyo.
  if (!inRoom && notice.bar_lines_await_send && isBarLine(store, line)) return waitFor('ready');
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
  }).enabled
    ? DELIVER
    : waitFor('ready');
}

/** ¿La regla «Entrega por pantalla» manda esta línea a una estación? */
export function isBarLine(
  store: { industries: unknown; settings: unknown },
  line: Pick<AutoDeliveryLineFacts, 'product' | 'fulfillment_destination' | 'skip_kds'>,
): boolean {
  return isKdsDeliveryLine(resolveKdsDeliveryStorePolicy(store), {
    product: line.product,
    fulfillment_destination: line.fulfillment_destination,
    skip_kds: line.skip_kds,
  });
}

type BarSendReader = Pick<Prisma.TransactionClient, 'kds' | 'order_items'>;

/** Sin pantalla por defecto, `sendDeliveryLinesInTx` no envía nada a ninguna estación. */
async function hasDefaultStation(client: Pick<BarSendReader, 'kds'>, storeId: number) {
  const station = await client.kds.findFirst({
    where: { store_id: storeId, is_default: true, is_active: true },
    select: { id: true },
  });
  return station != null;
}

/**
 * ¿Falta un envío a cocina que lleve también lo de la barra? Lo que no se
 * prepara viaja con los platos de su orden (`fireOrderItemsInTx`).
 */
export async function barLinesAwaitSend(
  client: BarSendReader,
  storeId: number,
  orderId: number,
): Promise<boolean> {
  if (!(await hasDefaultStation(client, storeId))) return false;
  const unsentDish = await client.order_items.findFirst({
    where: {
      order_id: orderId,
      cancelled_at: null,
      delivered_at: null,
      skip_kds: false,
      inventory_consumed_at_fire: false,
      inventory_committed: false,
      products: { product_type: 'prepared', is_batch_produced: false },
      kitchen_ticket_items: { none: {} },
    },
    select: { id: true },
  });
  return unsentDish != null;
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
  client: StoreFactsReader & BarSendReader & Pick<Prisma.TransactionClient, 'orders'>,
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
  const candidates = lines.map((line) => ({ ...line, product: line.products, kitchen_status: null }));
  // Con pantalla por defecto, ese mismo envío las lleva a la barra.
  const goesToBar =
    candidates.some((line) => isBarLine(store, line)) && (await hasDefaultStation(client, storeId));
  return candidates
    .filter(
      (line) =>
        decideAutoDelivery(store, { ...order, account: 'sale', scheduled: true }, line, {
          trigger: 'sent',
          bar_lines_await_send: goesToBar,
        }).action === 'deliver',
    )
    .map((line) => line.id);
}
