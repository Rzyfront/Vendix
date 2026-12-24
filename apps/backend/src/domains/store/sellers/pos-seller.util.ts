import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  ORDER_CREATOR_SELECT,
  ORDER_PERSON_SELECT,
  orderSeller,
} from './order-people.util';
import { activeSellerOrNull, findActiveSellerByCode } from './seller-code.util';

export interface SellerCodePolicy {
  /** «Registrar ventas con código de vendedor». */
  enabled: boolean;
  /** «Exigir el código para registrar ventas». Sin la principal, no aplica. */
  required: boolean;
}

/** Ajustes ausentes (tiendas anteriores) = función apagada. */
export function readSellerCodePolicy(settings: unknown): SellerCodePolicy {
  const pos = (settings as { pos?: Record<string, unknown> } | null | undefined)?.pos;
  const enabled = pos?.seller_code_enabled === true;
  return { enabled, required: enabled && pos?.seller_code_required === true };
}

/** Lo que hay que leer de una orden guardada para saber quién es su vendedor. */
export const ORDER_SELLER_SELECT = {
  store_id: true,
  users_orders_seller: { select: ORDER_PERSON_SELECT },
  users_orders_created_by: { select: ORDER_CREATOR_SELECT },
} satisfies Prisma.ordersSelect;

export type OrderSellerRef = Prisma.ordersGetPayload<{ select: typeof ORDER_SELLER_SELECT }>;

/** Vendedor de una orden, con la misma regla del detalle y los reportes. */
export function effectiveSellerId(order: OrderSellerRef | null | undefined): number | null {
  return order ? (orderSeller(order)?.user_id ?? null) : null;
}

/**
 * QUI-1341 — vendedor que hereda la venta que reemplaza a `replaced`, o `null` si
 * sigue la regla normal del código: función apagada, venta sobre una cuenta ya
 * abierta (`existingOrder`) o vendedor anterior que ya no está activo.
 */
export async function inheritedSellerId(
  db: Pick<Prisma.TransactionClient, 'store_users'>,
  input: {
    storeId: number;
    policy: SellerCodePolicy;
    replaced: OrderSellerRef | null;
    existingOrder: OrderSellerRef | null;
  },
): Promise<number | null> {
  if (!input.policy.enabled || input.existingOrder) return null;
  const sellerId = effectiveSellerId(input.replaced);
  if (sellerId == null) return null;
  return (await activeSellerOrNull(db, input.storeId, sellerId))?.id ?? null;
}

/**
 * Vendedor que aporta el código digitado en una venta del POS. Devuelve el id a
 * guardar en `orders.seller_user_id`, o `null` si no hay nada que guardar (el
 * vendedor es quien registra la orden).
 *
 * - Función apagada: el código se ignora y nada se exige.
 * - La orden ya trae vendedor: no cambia y no se vuelve a pedir.
 * - Código digitado: debe ser de un usuario activo de ESTA tienda.
 * - Sin código y exigido: se rechaza. Un borrador no cobra, así que no lo exige.
 */
export async function resolvePosSellerUserId(
  db: Pick<Prisma.TransactionClient, 'store_users'>,
  input: {
    storeId: number;
    policy: SellerCodePolicy;
    sellerCode?: string | null;
    existingOrder?: OrderSellerRef | null;
    isDraft?: boolean;
  },
): Promise<number | null> {
  if (!input.policy.enabled) return null;
  if (effectiveSellerId(input.existingOrder) != null) return null;
  const code = input.sellerCode?.trim();
  if (code) {
    return (await findActiveSellerByCode(db, input.storeId, code)).id;
  }
  if (input.policy.required && !input.isDraft) {
    throw new VendixHttpException(ErrorCodes.SELLER_CODE_REQUIRED_001);
  }
  return null;
}

/**
 * Cobro de una orden YA guardada con un código digitado: el código se valida
 * antes de cobrar y el vendedor se guarda solo si el cobro salió bien. Una orden
 * que ya tiene vendedor lo conserva. Nunca exige el código: la exigencia es para
 * ventas nuevas.
 */
export async function chargeSavedOrderWithSeller<T>(
  db: Pick<Prisma.TransactionClient, 'store_users' | 'orders'>,
  input: {
    storeId: number;
    orderId: number;
    policy: SellerCodePolicy;
    sellerCode: string;
  },
  charge: () => Promise<T>,
  onSaveError: (error: unknown) => void,
): Promise<T> {
  const { storeId, orderId } = input;
  const existingOrder = input.policy.enabled
    ? await db.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: ORDER_SELLER_SELECT,
      })
    : null;
  const sellerUserId = await resolvePosSellerUserId(db, {
    storeId,
    policy: { ...input.policy, required: false },
    sellerCode: input.sellerCode,
    existingOrder,
  });
  const result = await charge();
  if (sellerUserId != null) {
    // El dinero ya entró: si esto falla, el cobro no se reporta como fallido. El
    // vendedor se puede poner después con «Corregir vendedor».
    await db.orders
      .updateMany({
        where: { id: orderId, store_id: storeId, seller_user_id: null },
        data: { seller_user_id: sellerUserId },
      })
      .catch(onSaveError);
  }
  return result;
}
