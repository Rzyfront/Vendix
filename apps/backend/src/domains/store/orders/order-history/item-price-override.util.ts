import type { Prisma } from '@prisma/client';
import { differsByAtLeastCents } from '@common/money-kernel';
import { userDisplayLabel, type OrderHistoryService } from './order-history.service';

/**
 * QUI-1357 — precio de un ítem cambiado a mano: qué muestra el detalle de la
 * orden (motivo, precio anterior, quién) y qué queda en el historial. Solo lee
 * lo guardado en `order_items`; nunca recalcula montos. El motivo es interno:
 * no debe salir en tiquetes, facturas, comandas ni en la tienda en línea.
 */
export interface PriceOverrideLine {
  product_id?: number | null;
  product_variant_id?: number | null;
  is_price_overridden?: boolean | null;
  price_override_reason?: string | null;
  price_overridden_by_user_id?: number | null;
  catalog_unit_price?: unknown;
  catalog_final_price?: unknown;
  final_unit_price?: unknown;
  tax_rate?: unknown;
  tax_amount_item?: unknown;
  order_item_options?: Array<{ price_delta?: unknown }> | null;
}

/** Motivo automático de un cargo del folio de hotel con precio distinto al de lista. */
export const FOLIO_MANUAL_CHARGE_REASON = 'Cargo manual del folio';

/** Lo que recibe el detalle de la orden por ítem con precio cambiado. */
export interface OrderItemPriceOverrideView {
  reason: string | null;
  /** Precio unitario con impuesto antes del cambio; null = no quedó guardado. */
  previous_price: number | null;
  /** Nombre de quien lo cambió; null = no quedó guardado. */
  changed_by: string | null;
}

function money(value: unknown): number | null {
  if (value == null || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function overrideReason(line: PriceOverrideLine): string | null {
  return line.price_override_reason?.trim() || null;
}

/** Las órdenes antiguas pueden traer el motivo sin la marca: también cuentan. */
export function hasPriceOverride(line: PriceOverrideLine): boolean {
  return line.is_price_overridden === true || overrideReason(line) !== null;
}

/**
 * Precio anterior (unitario, con impuesto), solo si se sabe con certeza:
 *  - `catalog_final_price`; o `catalog_unit_price` cuando la línea no lleva
 *    impuesto (con impuesto no se sabe si ese valor lo incluía);
 *  - con adiciones cobradas no se afirma nada: el precio cobrado las incluye y
 *    el de catálogo no siempre;
 *  - los cargos de folio antiguos guardaron el precio de lista SIN el impuesto
 *    aparte (y sin `catalog_unit_price`): con impuesto no se afirma nada;
 *  - igual al cobrado = no quedó guardado el anterior.
 * Leer con el `final_unit_price` PERSISTIDO (antes del que deriva `findOne`).
 */
export function previousPriceOf(line: PriceOverrideLine): number | null {
  if ((line.order_item_options ?? []).some((o) => (money(o.price_delta) ?? 0) !== 0)) {
    return null;
  }
  const untaxed = !money(line.tax_rate) && !money(line.tax_amount_item);
  const legacyFolioCharge =
    overrideReason(line) === FOLIO_MANUAL_CHARGE_REASON && money(line.catalog_unit_price) === null;
  if (legacyFolioCharge && !untaxed) return null;
  const previous =
    money(line.catalog_final_price) ?? (untaxed ? money(line.catalog_unit_price) : null);
  const charged = money(line.final_unit_price);
  if (previous === null || charged === null) return null;
  return differsByAtLeastCents(previous, charged, 1) ? previous : null;
}

/** Bloque `price_override` del ítem; null si su precio no se cambió. */
export function toPriceOverrideView(
  line: PriceOverrideLine,
  userNames: ReadonlyMap<number, string>,
): OrderItemPriceOverrideView | null {
  if (!hasPriceOverride(line)) return null;
  return {
    reason: overrideReason(line),
    previous_price: previousPriceOf(line),
    changed_by:
      line.price_overridden_by_user_id != null
        ? (userNames.get(line.price_overridden_by_user_id) ?? null)
        : null,
  };
}

/** Nombres de quienes cambiaron precios en estas líneas (una sola consulta). */
export async function loadPriceOverrideUserNames(
  db: Pick<Prisma.TransactionClient, 'users'>,
  lines: PriceOverrideLine[],
): Promise<Map<number, string>> {
  const ids = [
    ...new Set(
      lines
        .filter(hasPriceOverride)
        .map((line) => line.price_overridden_by_user_id)
        .filter((id): id is number => id != null),
    ),
  ];
  if (ids.length === 0) return new Map();
  const users = await db.users.findMany({
    where: { id: { in: ids } },
    select: { id: true, first_name: true, last_name: true, email: true },
  });
  return new Map(users.map((user) => [user.id, userDisplayLabel(user)]));
}

/**
 * Edición de una orden que recrea sus líneas: busca (y retira de `pool`) la
 * línea anterior cuyo cambio de precio sigue vigente — mismo producto,
 * variante y precio; entre varias, la del mismo motivo — para no perder el
 * motivo ni quién lo hizo. Con otro precio es un cambio NUEVO, de quien edita,
 * aunque deje el mismo motivo (el POS lo precarga).
 */
export function takeMatchingPriceOverride<T extends PriceOverrideLine>(
  pool: T[],
  line: PriceOverrideLine,
): T | null {
  const reason = overrideReason(line);
  const samePrice = (prev: T) => {
    const before = money(prev.final_unit_price);
    const now = money(line.final_unit_price);
    return before !== null && now !== null && !differsByAtLeastCents(before, now, 1);
  };
  const candidates = pool.filter(
    (prev) =>
      hasPriceOverride(prev) &&
      samePrice(prev) &&
      (prev.product_id ?? null) === (line.product_id ?? null) &&
      (prev.product_variant_id ?? null) === (line.product_variant_id ?? null),
  );
  const match =
    (reason ? candidates.find((prev) => overrideReason(prev) === reason) : undefined) ??
    candidates[0] ??
    null;
  if (match) pool.splice(pool.indexOf(match), 1);
  return match;
}

/**
 * Deja en el historial un `item_price_overridden` por ítem con precio cambiado,
 * en la misma transacción de la venta. Volver a guardar o cobrar la misma orden
 * no lo repite: se descuenta lo ya registrado (mismo producto, precio y motivo).
 * `items` son las líneas ya cargadas: sin cambios de precio no consulta nada.
 */
export async function recordItemPriceOverrides(
  history: Pick<OrderHistoryService, 'record'> | undefined,
  tx: Prisma.TransactionClient,
  input: {
    orderId: number;
    storeId: number;
    organizationId?: number | null;
    origin: 'pos' | 'order_api' | 'order_items_update' | 'order_editor' | 'service_station';
    items: PriceOverrideLine[] | null | undefined;
    /** Edición de una orden existente: sus líneas de antes y quién la edita. */
    edit?: { previousItems: PriceOverrideLine[]; actorUserId?: number | null };
  },
): Promise<void> {
  if (!history || !(input.items ?? []).some(hasPriceOverride)) return;

  const rows = await tx.order_items.findMany({
    where: { order_id: input.orderId, cancelled_at: null },
    include: { order_item_options: { select: { price_delta: true } } },
    orderBy: { id: 'asc' },
  });
  const lines = rows.filter(hasPriceOverride);
  if (lines.length === 0) return;

  const recorded = await tx.order_events.findMany({
    where: {
      order_id: input.orderId,
      store_id: input.storeId,
      event_type: 'item_price_overridden',
    },
    select: { amount: true, payload: true },
  });
  const keyOf = (
    productId: unknown,
    variantId: unknown,
    price: number | null,
    reason: unknown,
  ) => JSON.stringify([productId ?? null, variantId ?? null, price, reason ?? null]);
  const alreadyRecorded = new Map<string, number>();
  for (const event of recorded) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const key = keyOf(
      payload.product_id,
      payload.product_variant_id,
      money(event.amount),
      payload.reason,
    );
    alreadyRecorded.set(key, (alreadyRecorded.get(key) ?? 0) + 1);
  }

  // El precio ya venía cambiado y quien edita escribió otro motivo: ese evento
  // es suyo. La línea conserva a quien cambió el precio.
  const previousPool = (input.edit?.previousItems ?? []).filter(hasPriceOverride);
  const lineKey = (line: PriceOverrideLine, reason: string | null) =>
    keyOf(line.product_id, line.product_variant_id, money(line.final_unit_price), reason);
  const reasonEditedByActor = (line: PriceOverrideLine, reason: string | null) => {
    if (reason === null || input.edit?.actorUserId == null) return false;
    const same = previousPool.findIndex(
      (prev) => lineKey(prev, overrideReason(prev)) === lineKey(line, reason),
    );
    if (same >= 0) {
      previousPool.splice(same, 1);
      return false;
    }
    return (input.edit.previousItems ?? []).some(
      (prev) => hasPriceOverride(prev) && lineKey(prev, null) === lineKey(line, null),
    );
  };

  for (const line of lines) {
    const charged = money(line.final_unit_price);
    const reason = overrideReason(line);
    const actorUserId = reasonEditedByActor(line, reason)
      ? input.edit!.actorUserId
      : line.price_overridden_by_user_id;
    const key = keyOf(line.product_id, line.product_variant_id, charged, reason);
    const pending = alreadyRecorded.get(key) ?? 0;
    if (pending > 0) {
      alreadyRecorded.set(key, pending - 1);
      continue;
    }
    await history.record(tx, {
      orderId: input.orderId,
      storeId: input.storeId,
      organizationId: input.organizationId ?? null,
      type: 'item_price_overridden',
      actorUserId,
      actorUnknown: actorUserId == null,
      orderItemId: line.id,
      amount: charged,
      payload: {
        origin: input.origin,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id,
        product_name: line.product_name,
        quantity: line.quantity,
        previous_price: previousPriceOf(line),
        charged_price: charged,
        reason,
      },
    });
  }
}
