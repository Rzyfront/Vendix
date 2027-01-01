/**
 * QUI-1492 — un premio se usa UNA sola vez, en cualquier sede. Manda la fila de
 * `loyalty_rewards`; el cupón es solo la forma de descontarlo.
 *
 * Funciones sobre la transacción del llamador. Orden de los bloqueos, siempre el mismo:
 * orden → tarjeta → premio → saldo. Mientras una orden tenga un cupón de premio, el
 * premio está apartado o usado para ella.
 */
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { resolveCostPrice } from '../../orders/utils/resolve-cost-price';
import { resolvePreDiscountLineTax } from '../../promotions/open-order-promotion.util';
import { calculateVariantFinalPrice } from '../../taxes/utils/final-price.util';
import { rewardProductName } from '../programs/program-rules';
import { keepsRewards } from '../programs/program-stores';
import {
  isRewardReturned,
  type RewardedProduct,
  type RewardProduct,
  releasedRewardExpiry,
  rewardedLine,
  type SoldLine,
} from './loyalty-reward.rules';

export type LoyaltyTx = Prisma.TransactionClient;

const REWARD = {
  id: true,
  organization_id: true,
  status: true,
  source: true,
  order_id: true,
  discount_gross: true,
  reward_type: true,
  product_id: true,
  variant_id: true,
  product_name: true,
  reward_value: true,
  max_discount: true,
  fallback_value: true,
  expires_at: true,
  earned_source_type: true,
  earned_source_id: true,
  program_version_id: true,
  account: {
    select: { id: true, program_id: true, customer_id: true, status: true, stamps_balance: true },
  },
  order: { select: { state: true, order_number: true, store_id: true } },
} satisfies Prisma.loyalty_rewardsSelect;

export type LoyaltyReward = Prisma.loyalty_rewardsGetPayload<{ select: typeof REWARD }>;

const HELD: readonly string[] = ['reserved', 'used'];

export function readLoyaltyReward(tx: LoyaltyTx, id: number): Promise<LoyaltyReward | null> {
  return tx.loyalty_rewards.findUnique({ where: { id }, select: REWARD });
}

/** Ya es de esa orden: ni el vencimiento ni los interruptores se vuelven a mirar. */
export const isHeldByOrder = (reward: LoyaltyReward, order_id: number | null | undefined): boolean =>
  order_id != null && reward.order_id === order_id && HELD.includes(reward.status);

/**
 * Lanza por qué ese premio no se puede usar en la venta. `customer_id: undefined` no
 * mira el dueño: solo sirve para preparar el premio desde la tarjeta.
 */
export function assertRewardUsable(
  reward: LoyaltyReward,
  sale: { order_id: number | null; store_id: number; customer_id?: number | null },
  now = new Date(),
): void {
  const { account } = reward;
  // En una venta ya cobrada, cambiar el cliente no le quita el premio.
  if (isHeldByOrder(reward, sale.order_id) && reward.status === 'used') return;
  if (sale.customer_id !== undefined && sale.customer_id !== account.customer_id) {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_OTHER_CUSTOMER);
  }
  if (isHeldByOrder(reward, sale.order_id)) return;
  if (HELD.includes(reward.status) && reward.order?.state !== 'cancelled') {
    // Lo que pasa en otra sede no se cuenta con su número.
    const own = reward.order?.store_id === sale.store_id ? reward.order : null;
    throw new VendixHttpException(
      ErrorCodes.LOYALTY_REWARD_TAKEN,
      own ? `Este premio ya está en la orden #${own.order_number}.` : undefined,
      own ? { order_id: reward.order_id, order_number: own.order_number } : undefined,
    );
  }
  if (reward.status === 'expired' || (reward.status === 'available' && reward.expires_at && reward.expires_at <= now)) {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_EXPIRED);
  }
  if (reward.status === 'voided' || (reward.source === 'cycle' && account.stamps_balance < 0)) {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_VOID);
  }
  if (reward.reward_type === 'store_credit' || reward.status === 'credited') {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_STORE_CREDIT);
  }
  if (account.status !== 'active') {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_CARD_BLOCKED);
  }
  if (
    sale.order_id != null &&
    reward.earned_source_type === 'order' &&
    reward.earned_source_id === sale.order_id
  ) {
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_SAME_SALE);
  }
}

/** La sede sigue en el programa, o estaba cuando el programa terminó. */
export async function isStoreInProgram(
  tx: LoyaltyTx,
  program_id: number,
  store_id: number,
): Promise<boolean> {
  const joined = await tx.loyalty_program_stores.findUnique({
    where: { program_id_store_id: { program_id, store_id } },
    select: { active: true, left_at: true, program: { select: { ends_at: true } } },
  });
  return joined != null && keepsRewards(joined, joined.program.ends_at);
}

const PRICED_PRODUCT = {
  product_tax_assignments: { include: { tax_categories: { include: { tax_rates: true } } } },
} satisfies Prisma.productsInclude;

/** Precio de hoy con impuesto. */
const finalPrice = (product: object, variant: object | null): number =>
  calculateVariantFinalPrice(
    variant as Parameters<typeof calculateVariantFinalPrice>[0],
    product as Parameters<typeof calculateVariantFinalPrice>[1],
  );

/**
 * El producto que entrega el premio en esa sede: su equivalente o el que se ganó.
 * `null` si el premio no es de producto o esa sede ya no lo vende: entonces descuenta
 * `fallback_value`, lo que valía al ganarlo.
 */
export async function resolveRewardProduct(
  tx: LoyaltyTx,
  reward: LoyaltyReward,
  store_id: number,
): Promise<(RewardProduct & { name: string; label: string | null; is_archived: boolean }) | null> {
  if (reward.reward_type !== 'product') return null;
  const equivalent = await tx.loyalty_program_store_items.findFirst({
    where: { version_id: reward.program_version_id, store_id, role: 'reward' },
    select: { product_id: true, variant_id: true },
  });
  const target = equivalent ?? reward;
  if (target.product_id == null) return null;
  const product = await tx.products.findFirst({
    where: { id: target.product_id, store_id },
    include: PRICED_PRODUCT,
  });
  if (!product) return null;
  const variant =
    target.variant_id == null
      ? null
      : await tx.product_variants.findFirst({
          where: { id: target.variant_id, product_id: product.id },
        });
  // Se borró la variante prometida: no se regala otra más cara en su lugar.
  if (target.variant_id != null && !variant) return null;
  return {
    product_id: product.id,
    variant_id: variant?.id ?? null,
    name: product.name,
    label: rewardProductName(product, variant),
    is_archived: product.state === 'archived',
    final_price: finalPrice(product, variant),
  };
}

/** Lo que esa sede entrega hoy por el premio, para decirlo: igual que al reclamarlo en la caja. */
export async function rewardInStore(tx: LoyaltyTx, reward: LoyaltyReward, store_id: number) {
  const promised = {
    type: reward.reward_type,
    name: reward.product_name,
    value: asNumber(reward.reward_value),
    max_discount: asNumber(reward.max_discount),
  };
  if (reward.reward_type !== 'product') return promised;
  const product = await resolveRewardProduct(tx, reward, store_id);
  if (product && !product.is_archived) return { ...promised, name: product.label };
  const value = asNumber(reward.fallback_value) ?? 0;
  return value > 0 ? { type: 'fixed', name: null, value, max_discount: null } : promised;
}

export interface ClaimLoyaltyReward {
  coupon_id: number;
  order_id: number;
  user_id?: number | null;
  /** Solo si la orden se guarda con otro cliente después, en la misma transacción. */
  customer_id?: number | null;
  /** Lo que descontó, con impuesto. Ausente = se conserva lo anotado. */
  discount_gross?: number;
  /** Entró el dinero, quedó en $0 o se confirmó a crédito: queda usado. */
  settled: boolean;
  /**
   * La venta ya se confirmó y solo falta el dinero (contra entrega): si el premio sigue
   * apartado para ella, cambiar el cliente de la orden no frena el cobro.
   */
  confirmed?: boolean;
  /**
   * Cobrar de nuevo una venta ya entregada: si el producto del premio volvió, no lo toma
   * otra vez. El cupón sigue en la orden solo como historia de la venta.
   */
  unless_returned?: boolean;
}

/**
 * Aparta o marca usado el premio del cupón para esa orden. SIEMPRE antes de guardar un
 * pago o llamar a la pasarela. Repetirlo no cambia nada y nunca devuelve un premio usado
 * a apartado. Suelta el otro premio que tuviera la orden.
 *
 * Con un cupón normal, o con `unless_returned` y el producto ya devuelto, no hace nada y
 * devuelve `false`.
 */
export async function claimLoyaltyRewardInTx(
  tx: LoyaltyTx,
  claim: ClaimLoyaltyReward,
): Promise<boolean> {
  const coupon = await tx.coupons.findFirst({
    where: { id: claim.coupon_id },
    select: { loyalty_reward_id: true, store_id: true },
  });
  if (coupon?.loyalty_reward_id == null) return false;
  const reward_id = coupon.loyalty_reward_id;

  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${claim.order_id} FOR UPDATE`;
  const order = await tx.orders.findUniqueOrThrow({
    where: { id: claim.order_id },
    select: { store_id: true, customer_id: true },
  });
  if (order.store_id !== coupon.store_id) throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_STORE);
  await releaseLoyaltyRewardInTx(tx, { order_id: claim.order_id, except_reward_id: reward_id });

  const now = new Date();
  const reward = await lockLoyaltyReward(tx, reward_id);
  const held = isHeldByOrder(reward, claim.order_id);
  if (!held && claim.unless_returned) {
    // Lo anotado en el premio, si algo queda, es de otra venta.
    const { lines, store_id } = await readSoldLines(tx, claim.order_id);
    if (isRewardReturned(lines, await rewardedProduct(tx, reward, store_id, null))) return false;
  }
  assertRewardUsable(
    reward,
    {
      order_id: claim.order_id,
      store_id: order.store_id,
      // El dueño se miró al apartarlo: aquí ya entró el dinero, o la venta ya se
      // confirmó, y nada puede frenarlo.
      customer_id:
        held && (claim.settled || claim.confirmed)
          ? undefined
          : claim.customer_id === undefined
            ? order.customer_id
            : claim.customer_id,
    },
    now,
  );

  const used = claim.settled || (held && reward.status === 'used');
  const newly_used = used && !(held && reward.status === 'used');
  if (held && !newly_used && claim.discount_gross === undefined) return true;
  await tx.loyalty_rewards.update({
    where: { id: reward_id },
    data: {
      status: used ? 'used' : 'reserved',
      order_id: claim.order_id,
      ...(held ? {} : { reserved_at: now }),
      ...(claim.discount_gross === undefined ? {} : { discount_gross: claim.discount_gross }),
      ...(newly_used
        ? {
            used_at: now,
            used_store_id: order.store_id,
            used_by: claim.user_id ?? null,
            cost_amount: await rewardCost(
              tx,
              reward,
              claim.order_id,
              order.store_id,
              claim.discount_gross ?? (held ? asNumber(reward.discount_gross) : null),
            ),
          }
        : {}),
    },
  });
  if (!held) {
    await refreshPasses(tx, reward.account.id);
    // Una orden reactivada ya tenía registrado el uso del cupón y vuelve a gastarlo.
    const uses = await tx.coupon_uses.count({
      where: { order_id: claim.order_id, coupon_id: claim.coupon_id },
    });
    await tx.coupons.updateMany({
      where: { loyalty_reward_id: reward_id },
      data: { current_uses: 0 },
    });
    if (uses > 0) {
      await tx.coupons.update({ where: { id: claim.coupon_id }, data: { current_uses: 1 } });
    }
  }
  return true;
}

/** Suelta lo que la orden tenga apartado o usado. Devuelve cuántos premios soltó. */
export async function releaseLoyaltyRewardInTx(
  tx: LoyaltyTx,
  { order_id, except_reward_id }: { order_id: number; except_reward_id?: number },
): Promise<number> {
  const found = await tx.loyalty_rewards.findMany({
    where: {
      order_id,
      status: { in: [...HELD] },
      ...(except_reward_id == null ? {} : { id: { not: except_reward_id } }),
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  if (found.length === 0) return 0;
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order_id} FOR UPDATE`;
  let released = 0;
  for (const { id } of found) {
    const reward = await lockLoyaltyReward(tx, id);
    if (!isHeldByOrder(reward, order_id)) continue;
    await freeReward(tx, reward);
    released += 1;
  }
  return released;
}

/** Tras una devolución terminada: suelta el premio solo si volvió lo que él entregó. */
export async function releaseReturnedLoyaltyRewardInTx(
  tx: LoyaltyTx,
  order_id: number,
): Promise<boolean> {
  const rewards = await tx.loyalty_rewards.findMany({
    where: { order_id, status: { in: [...HELD] } },
    select: REWARD,
  });
  for (const reward of rewards) {
    const { lines, store_id } = await readSoldLines(tx, order_id);
    if (isRewardReturned(lines, await rewardedProduct(tx, reward, store_id))) {
      return (await releaseLoyaltyRewardInTx(tx, { order_id })) > 0;
    }
  }
  return false;
}

/**
 * Tras quitar productos de una venta sin cobrar: si salió el que llevaba el premio, lo
 * suelta y quita el cupón de la orden. Una mesa abierta recotiza, así que ahí el premio
 * pasa a otro producto igual si queda alguno; en las demás ventas cada producto conserva
 * su descuento y el premio se va con el suyo. Los totales los deja al día quien llama:
 * con `released` sin el descuento del premio y con `kept`, en una mesa, recotizando.
 */
export async function releaseCancelledLoyaltyRewardInTx(
  tx: LoyaltyTx,
  sale: { order_id: number; cancelled_item_ids: number[]; requotes: boolean },
): Promise<'none' | 'kept' | 'released'> {
  const reward = await tx.loyalty_rewards.findFirst({
    where: { order_id: sale.order_id, status: { in: [...HELD] } },
    select: REWARD,
  });
  if (!reward) return 'none';
  const { lines, store_id } = await readSoldLines(tx, sale.order_id);
  const live = lines.filter((line) => line.cancelled_at == null);
  const product = await rewardedProduct(tx, reward, store_id);
  const isGone = (): boolean => {
    if (live.length === 0) return true;
    if (!product) return false;
    if (sale.requotes) return rewardedLine(live, product) == null;
    const removed = new Set(sale.cancelled_item_ids);
    const before = lines
      .filter((line) => line.cancelled_at == null || removed.has(line.id))
      .map((line) => ({ ...line, cancelled_at: null }));
    const line = rewardedLine(before, product);
    return line != null && removed.has(line.id);
  };
  if (!isGone()) return 'kept';
  await dropLoyaltyRewardInTx(tx, sale.order_id);
  return 'released';
}

/**
 * Suelta el premio y deja la orden sin su cupón. También borra su uso: «Modificar», la caja
 * y el detalle leen de `coupon_uses` el cupón de una orden que no lo tiene en la cabecera.
 */
export async function dropLoyaltyRewardInTx(tx: LoyaltyTx, order_id: number): Promise<void> {
  await releaseLoyaltyRewardInTx(tx, { order_id });
  await tx.coupon_uses.deleteMany({
    where: { order_id, coupon: { loyalty_reward_id: { not: null } } },
  });
  await tx.orders.update({
    where: { id: order_id },
    data: { coupon_id: null, coupon_code: null },
  });
}

/** Bloquea la tarjeta y el premio, en ese orden, y lo vuelve a leer. */
export async function lockLoyaltyReward(tx: LoyaltyTx, id: number): Promise<LoyaltyReward> {
  await tx.$queryRaw`
    SELECT id FROM loyalty_accounts
    WHERE id = (SELECT account_id FROM loyalty_rewards WHERE id = ${id}) FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM loyalty_rewards WHERE id = ${id} FOR UPDATE`;
  const reward = await readLoyaltyReward(tx, id);
  if (!reward) throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_NOT_FOUND);
  return reward;
}

/** La tarjeta guardada en el teléfono muestra los premios disponibles. */
async function refreshPasses(tx: LoyaltyTx, account_id: number): Promise<void> {
  await tx.loyalty_passes.updateMany({
    where: { card: { account_id }, status: { in: ['created', 'installed'] } },
    data: { content_version: { increment: 1 } },
  });
}

async function freeReward(tx: LoyaltyTx, reward: LoyaltyReward): Promise<void> {
  await refreshPasses(tx, reward.account.id);
  await tx.loyalty_rewards.update({
    where: { id: reward.id },
    data: {
      status: 'available',
      expires_at: releasedRewardExpiry(reward.expires_at, new Date()),
      order_id: null,
      reserved_at: null,
      used_at: null,
      used_by: null,
      used_store_id: null,
      discount_gross: null,
      cost_amount: null,
    },
  });
  // El cupón se puede volver a usar. Su fila de `coupon_uses` queda mientras la orden
  // conserve el cupón; si lo pierde, la borra `dropLoyaltyRewardInTx`.
  await tx.coupons.updateMany({
    where: { loyalty_reward_id: reward.id },
    data: { current_uses: 0 },
  });
}

const asNumber = (value: Prisma.Decimal | null): number | null =>
  value == null ? null : Number(value);

interface CostedLine extends SoldLine {
  /** Por unidad de inventario. Una línea de mesa nace sin él. */
  cost_price: Prisma.Decimal | null;
  stock_units_consumed: number | null;
}

async function readSoldLines(
  tx: LoyaltyTx,
  order_id: number,
): Promise<{ store_id: number; lines: CostedLine[] }> {
  const order = await tx.orders.findUniqueOrThrow({
    where: { id: order_id },
    select: {
      store_id: true,
      order_items: {
        include: {
          order_item_taxes: true,
          refund_items: { where: { refunds: { state: 'completed' } }, select: { quantity: true } },
        },
        orderBy: { id: 'asc' },
      },
    },
  });
  return {
    store_id: order.store_id,
    lines: order.order_items.map((line) => {
      const base = Number(line.total_price);
      // El mismo bruto que se usó para descontar el premio.
      const line_total = base + resolvePreDiscountLineTax(line, line.order_item_taxes);
      return {
        id: line.id,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id,
        quantity: line.quantity,
        weight: asNumber(line.weight),
        line_total,
        // Se guarda sin impuesto; el premio se anota con él.
        discount: base > 0 ? (Number(line.discount_amount ?? 0) * line_total) / base : 0,
        catalog_price: asNumber(line.catalog_final_price),
        cost_price: line.cost_price,
        stock_units_consumed: line.stock_units_consumed,
        cancelled_at: line.cancelled_at,
        returned: line.refund_items.reduce((sum, row) => sum + row.quantity, 0),
      };
    }),
  };
}

/** El producto que se descontó en la venta; archivarlo después no lo cambia. */
async function rewardedProduct(
  tx: LoyaltyTx,
  reward: LoyaltyReward,
  store_id: number,
  discount_gross = asNumber(reward.discount_gross),
): Promise<RewardedProduct | null> {
  if (reward.reward_type !== 'product') return null;
  const coupon = await tx.coupons.findFirst({
    where: { loyalty_reward_id: reward.id, store_id },
    select: { applies_to: true, max_units: true, coupon_products: { select: { product_id: true } } },
  });
  // Se preparó como valor porque la sede ya no vendía el producto.
  if (!coupon || coupon.applies_to !== 'SPECIFIC_PRODUCTS') return null;
  const product_id = coupon.coupon_products[0]?.product_id;
  if (product_id == null) return null;
  const equivalent = await tx.loyalty_program_store_items.findFirst({
    where: { version_id: reward.program_version_id, store_id, role: 'reward', product_id },
    select: { variant_id: true },
  });
  // La sede pudo cambiar o perder su equivalente: la presentación del premio es de otro producto.
  const own = reward.product_id === product_id ? reward.variant_id : null;
  const variant_id = equivalent ? equivalent.variant_id : own;
  const product = await tx.products.findUnique({ where: { id: product_id }, include: PRICED_PRODUCT });
  const variant =
    variant_id == null
      ? null
      : await tx.product_variants.findFirst({ where: { id: variant_id, product_id } });
  return {
    product_id,
    variant_id,
    final_price: product ? finalPrice(product, variant) : 0,
    max_units: coupon.max_units ?? 1,
    discount_gross,
  };
}

/**
 * Lo que le costó a la tienda la unidad regalada; `null` si no se sabe. Las líneas de
 * mesa y las agregadas a una orden no guardan su costo: vale el del producto al entregarlo.
 */
async function rewardCost(
  tx: LoyaltyTx,
  reward: LoyaltyReward,
  order_id: number,
  store_id: number,
  discount_gross: number | null,
): Promise<Prisma.Decimal | null> {
  const product = await rewardedProduct(tx, reward, store_id, discount_gross);
  if (!product) return null;
  const { lines } = await readSoldLines(tx, order_id);
  const line = rewardedLine(lines, product);
  if (!line) return null;
  const cost =
    line.cost_price ?? (await resolveCostPrice(tx, product.product_id, line.product_variant_id));
  if (cost == null) return null;
  // El costo es por unidad de inventario: una caja de 6 cuesta seis veces eso.
  return line.stock_units_consumed != null && line.quantity > 0
    ? new Prisma.Decimal(cost).mul(line.stock_units_consumed).div(line.quantity)
    : new Prisma.Decimal(cost);
}
