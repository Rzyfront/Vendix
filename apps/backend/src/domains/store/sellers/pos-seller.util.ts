import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { findActiveSellerByCode } from './seller-code.util';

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

interface OrderSellerRef {
  seller_user_id?: number | null;
  created_by_user_id?: number | null;
}

/** Vendedor de una orden: el registrado o, si no hay, quien la creó. */
export function effectiveSellerId(order: OrderSellerRef | null | undefined): number | null {
  return order?.seller_user_id ?? order?.created_by_user_id ?? null;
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
