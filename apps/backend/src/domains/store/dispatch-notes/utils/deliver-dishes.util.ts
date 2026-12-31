import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { closeSupersededKitchenRows } from '../../kitchen-fire/kitchen-superseded-rows.util';
import { kitchenTicketStatusTimes } from '../../kitchen-fire/kitchen-ticket-times.util';
import type { OrderHistoryService } from '../../orders/order-history/order-history.service';
import {
  isDeliveredByDispatch,
  kitchenDispatchBlocker,
  kitchenDispatchError,
} from '../../orders/order-flow/order-action-policy.util';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import {
  type DeliverDishesPolicy,
  loadDeliverDishesPolicy,
} from '../../settings/utils/dispatch-kitchen-policy.util';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';

export interface DeliverDishesInput {
  order_id: number;
  store_id: number;
  organization_id: number | null;
  user_id: number | null;
  /** Líneas que lleva la remisión y sus unidades: solo sus platos se entregan. */
  units: ReadonlyMap<number, number>;
  isRestaurant: boolean;
  policy: DeliverDishesPolicy;
}

/**
 * Entrega los platos de un despacho dentro de SU transacción: si la remisión
 * no se crea, ningún plato queda entregado. La orden ya viene bloqueada.
 *
 * No mueve inventario: un plato enviado a cocina descontó sus insumos al
 * enviarse, y lo demás lo descuenta la remisión al entregarse. Por eso no usa
 * `deliverOrderItem`, que descontaría aquí y dejaría sin costo a la remisión.
 *
 * Devuelve los tickets tocados, para avisar a los tableros tras el commit.
 */
export async function deliverDishesInTx(
  tx: Prisma.TransactionClient,
  input: DeliverDishesInput,
  history?: Pick<OrderHistoryService, 'recordMany'>,
): Promise<number[]> {
  const { order_id, policy } = input;
  const order_item_ids = [...input.units.keys()];
  if (order_item_ids.length === 0) return [];

  // La cocina no bloquea la orden: se bloquean sus filas antes de leerlas.
  // Primero el ticket y luego sus platos, el mismo orden de la pantalla.
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM kitchen_tickets
    WHERE id IN (
      SELECT kitchen_ticket_id FROM kitchen_ticket_items
      WHERE order_item_id IN (${Prisma.join(order_item_ids)})
    )
    ORDER BY id
    FOR UPDATE`);
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM kitchen_ticket_items
    WHERE order_item_id IN (${Prisma.join(order_item_ids)})
    ORDER BY id
    FOR UPDATE`);
  const lines = await tx.order_items.findMany({
    where: { id: { in: order_item_ids }, order_id },
    select: {
      id: true,
      product_name: true,
      quantity: true,
      cancelled_at: true,
      skip_kds: true,
      products: { select: { product_type: true } },
      kitchen_ticket_items: {
        select: { id: true, status: true, kitchen_ticket_id: true },
        orderBy: { id: 'desc' },
        take: 1,
      },
    },
  });
  const cancelled = lines.find((line) => line.cancelled_at);
  if (cancelled) {
    throw new VendixHttpException(
      ErrorCodes.DSP_ORDER_CONCURRENT_001,
      `Acaban de cancelar «${cancelled.product_name}». Actualiza la orden y vuelve a despachar.`,
    );
  }
  const blocker = kitchenDispatchBlocker(lines, {
    isRestaurant: input.isRestaurant,
    deliverDishes: policy,
  });
  if (blocker) throw kitchenDispatchError(blocker, policy);

  const dishes = lines.filter((line) => isDeliveredByDispatch(line, policy));
  if (dishes.length === 0) return [];
  // La entrega y la salida de inventario son por línea completa: entregar 1 de
  // 3 dejaría las otras 2 sin descontar nunca.
  const sent = await unitsAlreadySent(tx, order_id, order_item_ids);
  const split = dishes.filter(
    (dish) => (sent.get(dish.id) ?? 0) + (input.units.get(dish.id) ?? 0) < Number(dish.quantity),
  );
  if (split.length > 0) {
    const names = split.map((dish) => dish.product_name).join(', ');
    throw new VendixHttpException(
      ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
      `Para enviar solo una parte, entrégalo antes en cocina: ${names}. O despáchalo completo.`,
      {
        dishes: split.map((dish) => ({
          order_item_id: dish.id,
          name: dish.product_name,
          status: dish.kitchen_ticket_items[0].status,
        })),
      },
    );
  }
  const dish_ids = dishes.map((dish) => dish.id);
  const rows = dishes.map((dish) => dish.kitchen_ticket_items[0]);
  const now = new Date();

  await tx.kitchen_ticket_items.updateMany({
    where: { id: { in: rows.map((row) => row.id) } },
    data: { status: 'delivered', updated_at: now },
  });
  const ticket_ids = [...new Set(rows.map((row) => row.kitchen_ticket_id))];
  const superseded = await closeSupersededKitchenRows(tx, dish_ids);

  const siblings = await tx.kitchen_ticket_items.findMany({
    where: { kitchen_ticket_id: { in: ticket_ids } },
    select: { kitchen_ticket_id: true, status: true },
  });
  const open = new Set(
    siblings
      .filter((row) => !['delivered', 'cancelled', 'expired'].includes(row.status))
      .map((row) => row.kitchen_ticket_id),
  );
  const closed = ticket_ids.filter((id) => !open.has(id));
  if (closed.length > 0) {
    await tx.kitchen_tickets.updateMany({
      where: { id: { in: closed } },
      data: { status: 'delivered', ...kitchenTicketStatusTimes('delivered', now), updated_at: now },
    });
  }

  // La primera entrega es la que ocurrió: no se mueve su hora.
  const unstamped = await tx.order_items.findMany({
    where: { id: { in: dish_ids }, delivered_at: null },
    select: { id: true },
  });
  if (unstamped.length > 0) {
    await tx.order_items.updateMany({
      where: { id: { in: unstamped.map((line) => line.id) } },
      data: { delivered_at: now, delivered_by_user_id: input.user_id, updated_at: now },
    });
    await history?.recordMany(
      tx,
      unstamped.map((line) => ({
        type: 'item_delivered' as const,
        orderId: order_id,
        storeId: input.store_id,
        organizationId: input.organization_id,
        orderItemId: line.id,
        actorUserId: input.user_id,
        payload: { from: 'order' },
      })),
    );
  }
  return [...new Set([...ticket_ids, ...superseded])];
}

/** Unidades de cada línea que ya salieron. Un borrador todavía no sacó nada. */
async function unitsAlreadySent(
  tx: Prisma.TransactionClient,
  order_id: number,
  order_item_ids: number[],
): Promise<Map<number, number>> {
  const notes = await tx.dispatch_notes.findMany({
    where: { order_id, status: { in: ['confirmed', 'delivered', 'invoiced'] } },
    select: {
      dispatch_note_items: {
        where: { sales_order_item_id: { in: order_item_ids } },
        select: { sales_order_item_id: true, dispatched_quantity: true },
      },
    },
  });
  return unitsByLine(notes.flatMap((note) => note.dispatch_note_items));
}

/** La misma línea puede venir repartida en varios lotes o bodegas. */
function unitsByLine(
  items: ReadonlyArray<{ sales_order_item_id: number | null; dispatched_quantity: number }>,
): Map<number, number> {
  const units = new Map<number, number>();
  for (const { sales_order_item_id: id, dispatched_quantity } of items) {
    if (id != null) units.set(id, (units.get(id) ?? 0) + Number(dispatched_quantity));
  }
  return units;
}

/**
 * Entrega los platos de una remisión en borrador al CONFIRMARLA, en la misma
 * transacción y antes de cambiar su estado. Sin platos no bloquea nada. Las
 * entradas y las reposiciones anexas no llevan líneas de la orden.
 */
export async function deliverDraftNoteDishesInTx(
  tx: Prisma.TransactionClient,
  note: { id: number; order_id: number | null; store_id: number },
  actor: { organization_id: number | null; user_id: number | null },
  history?: Pick<OrderHistoryService, 'recordMany'>,
): Promise<number[]> {
  const { order_id, store_id } = note;
  if (order_id == null) return [];
  return deliverOrderNoteDishesInTx(
    tx,
    { order_id, store_id, note_ids: [note.id] },
    actor,
    history,
  );
}

/**
 * Lo mismo para varios borradores que salen juntos, más `units`: lo que lleva la
 * remisión que nace con ellos. Se cuentan a la vez: un plato repartido entre
 * ellos sale completo.
 */
export async function deliverOrderNoteDishesInTx(
  tx: Prisma.TransactionClient,
  scope: {
    order_id: number;
    store_id: number;
    note_ids: ReadonlyArray<number>;
    units?: ReadonlyMap<number, number>;
  },
  actor: { organization_id: number | null; user_id: number | null },
  history?: Pick<OrderHistoryService, 'recordMany'>,
): Promise<number[]> {
  const { order_id, store_id } = scope;
  const units = new Map(scope.units);
  for (const dispatch_note_id of scope.note_ids) {
    const items = await tx.dispatch_note_items.findMany({
      where: {
        dispatch_note_id,
        sales_order_item_id: { not: null },
        dispatch_note: { direction: 'outbound' },
      },
      select: { sales_order_item_id: true, dispatched_quantity: true },
    });
    for (const [id, sent] of unitsByLine(items)) units.set(id, (units.get(id) ?? 0) + sent);
  }
  if (units.size === 0) return [];
  const dishes = await tx.order_items.count({
    where: {
      id: { in: [...units.keys()] },
      order_id,
      OR: [{ kitchen_ticket_items: { some: {} } }, { products: { product_type: 'prepared' } }],
    },
  });
  if (dishes === 0) return [];

  await lockOrderLifecycle(tx, order_id, store_id);
  const store = await tx.stores.findFirst({
    where: { id: store_id },
    select: { industries: true },
  });
  return deliverDishesInTx(
    tx,
    {
      order_id,
      store_id,
      ...actor,
      units,
      isRestaurant: storeIsRestaurant(store?.industries),
      policy: await loadDeliverDishesPolicy(tx, store_id),
    },
    history,
  );
}
