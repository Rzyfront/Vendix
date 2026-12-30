import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { isLoyaltyOpen, readLoyaltySwitches } from '../settings/loyalty-settings.service';
import { type RewardSaleLine, rewardDiscountByLine } from './loyalty-reward.rules';
import {
  assertRewardUsable,
  isHeldByOrder,
  isStoreInProgram,
  type LoyaltyTx,
  readLoyaltyReward,
  resolveRewardProduct,
} from './loyalty-reward-claim.util';

/**
 * Lo pasa solo quien, además de cotizar, aparta el premio al guardar la venta. Sin esto
 * un cupón de premio no existe: ninguna otra pantalla puede descontarlo sin gastarlo.
 */
export interface LoyaltyCouponSale {
  /** El cliente de la venta; `null` = sin cliente, y se rechaza. */
  customer_id: number | null;
  /** Todas las líneas de la venta, si no son las mismas `items` de la validación. */
  items?: RewardSaleLine[];
  /** Lo que vale la venta con impuesto y sin la promoción, si no es `cart_subtotal`. */
  subtotal?: number;
}

const round = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Cuánto descuenta el premio en esta venta. Vigencia, cupo y dueño salen de la fila del
 * premio, no del cupón: uno apartado antes de medianoche se cobra después, y uno que ya
 * es de la orden se cobra aunque Vendix o la tienda apaguen la función.
 */
export async function quoteLoyaltyCoupon(
  db: LoyaltyTx,
  coupon: { store_id: number; loyalty_reward_id: number; max_units: number | null },
  sale: LoyaltyCouponSale & {
    order_id: number | null;
    /** Con impuesto y ya sin la promoción. */
    subtotal: number;
    items: RewardSaleLine[];
  },
): Promise<{ discount_amount: number; discount_by_line?: number[] }> {
  const { store_id } = coupon;
  const reward = await readLoyaltyReward(db, coupon.loyalty_reward_id);
  if (!reward) throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
  const held = isHeldByOrder(reward, sale.order_id);
  if (!held && !isLoyaltyOpen(await readLoyaltySwitches(db, store_id))) {
    throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
  }
  assertRewardUsable(reward, { order_id: sale.order_id, store_id, customer_id: sale.customer_id });
  if (!held && !(await isStoreInProgram(db, reward.account.program_id, store_id))) {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_STORE);
  }

  const product = await resolveRewardProduct(db, reward, store_id);
  if (product && (held || !product.is_archived)) {
    const discount_by_line = rewardDiscountByLine(sale.items, product, coupon.max_units ?? 1);
    const discount_amount = round(discount_by_line.reduce((sum, value) => sum + value, 0));
    if (discount_amount <= 0) {
      throw new VendixHttpException(
        ErrorCodes.LOYALTY_REWARD_PRODUCT_MISSING,
        `Agrega a la venta el producto del premio: ${product.name}.`,
      );
    }
    return { discount_amount, discount_by_line };
  }

  let value = Number((reward.reward_type === 'product' ? reward.fallback_value : reward.reward_value) ?? 0);
  if (reward.reward_type === 'percent') {
    value = (sale.subtotal * value) / 100;
    if (reward.max_discount != null) value = Math.min(value, Number(reward.max_discount));
  }
  const discount_amount = round(Math.max(0, Math.min(value, sale.subtotal)));
  if (discount_amount <= 0) throw new VendixHttpException(ErrorCodes.CPN_APPLY_001);
  return { discount_amount };
}
