/**
 * Conteo de usos de promociones (`promotions.usage_count`) ligado al ciclo de
 * vida de la orden. `usage_count` es lo que hace cumplir `usage_limit`: si una
 * orden cancelada no devuelve su uso, una promo "primeras 50 ventas" se agota
 * con ventas que nunca ocurrieron.
 *
 * Las filas de `order_promotions` NO se borran ni se ponen en 0 al cancelar:
 * son historial (auditoría y reportes). El límite por cliente ya excluye las
 * órdenes canceladas/reembolsadas en el motor.
 *
 * Funciones puras sobre el cliente de la transacción del llamador, para que
 * el ajuste sea atómico con el cambio de estado de la orden.
 */

/**
 * Cliente de transacción de Prisma (o el scoped). Se tipa abierto, igual que
 * `applyPromotion(tx?: any)`: los delegados genéricos de Prisma no encajan en
 * una firma estructural estrecha. Solo se usan `order_promotions.findMany` y
 * `promotions.updateMany`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PromotionUsageTx = any;

/** Devuelve el uso de cada promoción que la orden consumió (con descuento). */
export async function releaseOrderPromotionUsage(
  tx: PromotionUsageTx,
  orderId: number,
): Promise<number[]> {
  if (!tx?.order_promotions?.findMany || !tx?.promotions?.updateMany) return [];
  const rows = await tx.order_promotions.findMany({
    where: { order_id: orderId, discount_amount: { gt: 0 } },
    select: { promotion_id: true },
  });
  const ids: number[] = Array.from(
    new Set<number>(
      (rows as Array<{ promotion_id: number }>).map((r) => Number(r.promotion_id)),
    ),
  );
  if (ids.length > 0) {
    // Una promoción aparece una sola vez por orden (unique order_id +
    // promotion_id), así que un decremento por promoción es exacto. El piso en
    // 0 evita contadores negativos en datos previos a este ajuste.
    await tx.promotions.updateMany({
      where: { id: { in: ids }, usage_count: { gt: 0 } },
      data: { usage_count: { decrement: 1 } },
    });
  }
  return ids;
}

/**
 * Ajusta `usage_count` cuando una orden cambia el conjunto de promociones que
 * le aplican (editor de órdenes): suma uno a las que entran y resta uno a las
 * que salen. Las que se mantienen no cambian.
 */
export async function syncOrderPromotionUsage(
  tx: PromotionUsageTx,
  beforeIds: number[],
  afterIds: number[],
): Promise<void> {
  const before = new Set(beforeIds.map(Number));
  const after = new Set(afterIds.map(Number));
  const added = Array.from(after).filter((id) => !before.has(id));
  const removed = Array.from(before).filter((id) => !after.has(id));
  if (added.length > 0) {
    await tx.promotions.updateMany({
      where: { id: { in: added } },
      data: { usage_count: { increment: 1 } },
    });
  }
  if (removed.length > 0) {
    await tx.promotions.updateMany({
      where: { id: { in: removed }, usage_count: { gt: 0 } },
      data: { usage_count: { decrement: 1 } },
    });
  }
}

/** Promoción registrada en una orden, con lo que dice si se puso con un código. */
export interface OrderPromotionRow {
  promotion_id: number;
  promotions?: { code?: string | null; is_auto_apply?: boolean | null } | null;
}

/** `select` que necesita `keptOrderPromotionIds`. */
export const ORDER_PROMOTION_CODE_SELECT = {
  promotion_id: true,
  promotions: { select: { code: true, is_auto_apply: true } },
} as const;

/**
 * QUI-1435 — promociones de una orden guardada que se conservan al volver a
 * cotizarla. Sale la que se puso con un código que el cajero ya quitó o cambió:
 * sin esto la pantalla cobraba $11.900 y la orden seguía en $10.710.
 *
 * Solo decide cuando el pedido DECLARA su código (`null` o vacío = sin código).
 * Si no lo menciona (app móvil, cierre de mesa) se conservan todas, igual que
 * las pedidas en `promotion_ids`, las automáticas y las que no tienen código.
 */
export function keptOrderPromotionIds(
  rows: ReadonlyArray<OrderPromotionRow>,
  request: { coupon_code?: string | null; promotion_ids?: number[] | null },
): number[] {
  const all = rows.map((row) => Number(row.promotion_id));
  if (request.coupon_code === undefined) return all;
  const normalize = (code?: string | null) => (code ?? '').trim().toUpperCase();
  const typed = normalize(request.coupon_code);
  const asked = new Set((request.promotion_ids ?? []).map(Number));
  return rows
    .filter((row) => {
      const code = normalize(row.promotions?.code);
      return (
        !code ||
        row.promotions?.is_auto_apply !== false ||
        code === typed ||
        asked.has(Number(row.promotion_id))
      );
    })
    .map((row) => Number(row.promotion_id));
}

/**
 * Borra de la orden la promoción cuyo código se quitó antes de cobrarla y
 * devuelve su uso. El editor no la necesita: él reescribe todas las filas.
 */
export async function releaseRemovedCodePromotions(
  tx: PromotionUsageTx,
  orderId: number,
  request: { coupon_code?: string | null; promotion_ids?: number[] | null },
): Promise<number[]> {
  if (request.coupon_code === undefined) return [];
  const rows: OrderPromotionRow[] = await tx.order_promotions.findMany({
    where: { order_id: orderId, discount_amount: { gt: 0 } },
    select: ORDER_PROMOTION_CODE_SELECT,
  });
  const kept = new Set(keptOrderPromotionIds(rows, request));
  const removed = rows
    .map((row) => Number(row.promotion_id))
    .filter((id) => !kept.has(id));
  if (removed.length === 0) return [];
  await tx.order_promotions.deleteMany({
    where: { order_id: orderId, promotion_id: { in: removed } },
  });
  await syncOrderPromotionUsage(tx, removed, []);
  return removed;
}
