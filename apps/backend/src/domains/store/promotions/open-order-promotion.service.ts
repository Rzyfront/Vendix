import { Injectable, Logger, Optional } from '@nestjs/common';
import { VendixHttpException } from 'src/common/errors';
import { couponDiscountByLine } from '../coupons/coupon-line-discount.util';
import { CouponsService } from '../coupons/coupons.service';
import { resolveGrossPromotionByLine } from '../taxes/utils/order-discount-tax.util';
import { PromotionEngineService } from './promotion-engine/promotion-engine.service';
import type {
  PromotionQuoteItemInput,
  PromotionQuoteResult,
} from './dto/promotion-quote.interface';
import { dropLoyaltyRewardInTx } from '../loyalty/rewards/loyalty-reward-claim.util';
import { promotionDiscountByLine } from './promotion-line-discount.util';
import {
  loadCategoryIdsByProduct,
  persistedLineToPromotionQuoteItem,
  resolvePreDiscountLineTax,
  retaxOpenOrderLines,
} from './open-order-promotion.util';

const roundMoney = (value: number): number =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

export interface OpenOrderRepriceResult {
  /** Σ `total_price` de las líneas vivas (base pre-descuento). */
  subtotal: number;
  /** Impuesto POST-descuento. */
  tax_amount: number;
  /** Descuento de BASE (contrato de `orders.discount_amount`). */
  discount_amount: number;
  /** subtotal + impuesto − descuento (sin envío ni propina). */
  items_total: number;
  /** Solo con `keepCoupon`: el descuento que conserva, o por qué ya no aplica. */
  coupon?: KeptCouponResult;
  /** QUI-1492 — el premio dejó de aplicar y volvió a la tarjeta del cliente. */
  loyalty_reward_released?: true;
}

/** QUI-1440 — cupón que hoy descuenta en una cuenta abierta. */
export interface OpenOrderCoupon {
  id: number | null;
  code: string;
  state: string;
}

export interface KeptCouponResult {
  code: string;
  /** Descuento bruto del cupón sobre lo que queda. */
  discount: number;
  /** Lo que descuenta en cada línea viva; ausente = entre toda la cuenta. */
  by_line?: number[];
  /** Ya no cumple sus condiciones: código y mensaje de la regla del cupón. */
  lost: { error_code: string; message: string } | null;
}

/** Calcula sin escribir: solo interesa el resultado. */
const NO_WRITES = {
  order_items: { update: async () => undefined },
  order_item_taxes: { update: async () => undefined },
};

/**
 * La cuenta abierta de una mesa refleja la promoción ANTES del cobro.
 *
 * Cotiza el motor sobre las líneas vivas persistidas y deja el resultado en
 * las líneas con la misma regla del cobro (`retaxOpenOrderLines`): descuento
 * de BASE en `order_items.discount_amount` e impuesto recalculado sobre la
 * base descontada. NO registra `order_promotions` ni consume `usage_count`:
 * eso ocurre sólo al cobrar, que recotiza con el mismo util.
 *
 * Si el motor falla, degrada a sin descuento (nunca rompe la toma de pedido).
 * El caller escribe la cabecera con el resultado.
 */
@Injectable()
export class OpenOrderPromotionService {
  private readonly logger = new Logger(OpenOrderPromotionService.name);

  constructor(
    private readonly promotionEngine: PromotionEngineService,
    @Optional() private readonly coupons?: CouponsService,
  ) {}

  /**
   * QUI-1440 — el cupón que la cuenta tiene descontado ahora, o `null`. Agregar o quitar
   * productos deja el código en la orden sin su descuento: si lo guardado es solo la
   * promoción, no hay cupón que conservar.
   */
  async readAppliedCouponInTx(tx: any, orderId: number): Promise<OpenOrderCoupon | null> {
    const order = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        customer_id: true, discount_amount: true, state: true,
        coupon_id: true, coupon_code: true, coupon: { select: { code: true } },
      },
    });
    const code: string | undefined = order?.coupon_code || order?.coupon?.code;
    if (!code || !(Number(order.discount_amount) > 0)) return null;
    const lines = await this.readLines(tx, orderId);
    const quote = await this.quote(tx, orderId, order.customer_id ?? null, lines);
    const promotions = await this.retax(NO_WRITES, lines, quote, 0);
    if (Math.abs(Number(order.discount_amount) - promotions.discount_amount_base) <= 0.01) return null;
    return { id: order.coupon_id ?? null, code, state: order.state };
  }

  /**
   * `keepCoupon` (QUI-1440) lo pasa solo la cancelación de un producto entregado: vuelve a
   * calcular ese cupón con sus reglas sobre las líneas vivas. Sin él, como siempre.
   *
   * QUI-1492 — un premio de fidelidad se conserva siempre. Si ya no aplica, aquí mismo se
   * suelta y la orden queda sin su cupón.
   */
  async repriceInTx(
    tx: any,
    orderId: number,
    { keepCoupon = null }: { keepCoupon?: OpenOrderCoupon | null } = {},
  ): Promise<OpenOrderRepriceResult> {
    const [order, lines] = await Promise.all([
      tx.orders.findFirst({
        where: { id: orderId },
        select: {
          customer_id: true,
          state: true,
          coupon_id: true,
        },
      }),
      this.readLines(tx, orderId),
    ]);
    // Aparte y solo con cupón: una mesa sin él no paga la consulta.
    const saved =
      order?.coupon_id == null
        ? null
        : await tx.coupons.findFirst({
            where: { id: order.coupon_id, loyalty_reward_id: { not: null } },
            select: { code: true, loyalty_reward_id: true },
          });
    const reward: OpenOrderCoupon | null = saved
      ? { id: order.coupon_id, code: saved.code, state: order.state }
      : null;
    const kept = reward ?? keepCoupon;

    const quote = await this.quote(tx, orderId, order?.customer_id ?? null, lines);
    const coupon = kept
      ? await this.quoteCoupon(tx, orderId, order?.customer_id ?? null, lines, quote, kept)
      : undefined;
    const reward_released = reward != null && !(Number(coupon?.discount) > 0);
    if (reward_released) {
      await dropLoyaltyRewardInTx(tx, orderId);
    } else if (saved) {
      // Un premio de porcentaje vale más o menos según lo que haya en la cuenta.
      await tx.loyalty_rewards.updateMany({
        where: { id: saved.loyalty_reward_id, order_id: orderId, status: { in: ['reserved', 'used'] } },
        data: { discount_gross: coupon!.discount },
      });
    }
    const retax = await this.retax(
      tx,
      lines,
      quote,
      coupon?.discount ?? 0,
      coupon?.by_line ?? null,
    );

    const subtotal = roundMoney(
      lines.reduce(
        (sum: number, line: any) => sum + Number(line.total_price || 0),
        0,
      ),
    );
    return {
      subtotal,
      tax_amount: retax.tax_amount,
      discount_amount: retax.discount_amount_base,
      items_total: roundMoney(
        Math.max(0, subtotal + retax.tax_amount - retax.discount_amount_base),
      ),
      ...(coupon ? { coupon } : {}),
      ...(reward_released ? { loyalty_reward_released: true as const } : {}),
    };
  }

  private readLines(tx: any, orderId: number): Promise<any[]> {
    return tx.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null },
      include: { order_item_taxes: true },
      orderBy: { id: 'asc' },
    });
  }

  private retax(
    client: any,
    lines: any[],
    quote: PromotionQuoteResult | null,
    couponTotal: number,
    couponByLine: number[] | null = null,
  ) {
    const promotionTotal = roundMoney(Number(quote?.total_discount) || 0);
    return retaxOpenOrderLines(client, lines, [], roundMoney(promotionTotal + couponTotal), {
      promotionTotal,
      couponTotal,
      couponByLine,
      promotionByLine: this.promotionByLine(lines, quote),
    });
  }

  private promotionByLine(lines: any[], quote: PromotionQuoteResult | null) {
    return promotionDiscountByLine(quote, lines.length, (lineId) => {
      const index = Number(lineId);
      return Number.isInteger(index) && index >= 0 && index < lines.length
        ? index
        : null;
    });
  }

  /**
   * Misma validación y misma base que al aplicar el cupón a la orden
   * (`executeApplyOrderCoupon`): el bruto de las líneas menos la promoción. Un fallo que
   * no sea una regla del cupón se lanza: nunca se pierde el descuento por un error.
   */
  private async quoteCoupon(
    tx: any,
    orderId: number,
    customerId: number | null,
    lines: any[],
    quote: PromotionQuoteResult | null,
    kept: OpenOrderCoupon,
  ): Promise<KeptCouponResult> {
    const none: KeptCouponResult = { code: kept.code, discount: 0, lost: null };
    // No queda nada que descontar.
    if (lines.length === 0) return none;
    if (!this.coupons) throw new Error('CouponsService no disponible para recalcular el cupón');
    const categoryIds = await loadCategoryIdsByProduct(
      tx,
      lines.map((line) => Number(line.product_id)),
    );
    const gross = lines.map((line) =>
      roundMoney(
        Number(line.total_price || 0) + resolvePreDiscountLineTax(line, line.order_item_taxes ?? []),
      ),
    );
    const remaining = Math.max(
      0,
      roundMoney(
        gross.reduce((sum, value) => sum + value, 0) - (Number(quote?.total_discount) || 0),
      ),
    );
    if (remaining <= 0) return none;
    const linePromotion = resolveGrossPromotionByLine(gross, {
      promotionTotal: Number(quote?.total_discount) || 0,
      promotionByLine: this.promotionByLine(lines, quote),
    });
    const couponLines = lines.flatMap((line, index) =>
      line.product_id ? [{ line, index }] : [],
    );
    try {
      const { discount_amount, discount_by_line } = await this.coupons.validate(
        {
          code: kept.code,
          cart_subtotal: remaining,
          customer_id: customerId ?? undefined,
          items: couponLines.map(({ line, index }) => ({
            product_id: Number(line.product_id),
            variant_id: line.product_variant_id ?? null,
            quantity: Number(line.quantity || 0),
            weight: line.weight == null ? null : Number(line.weight),
            category_id: null,
            category_ids: categoryIds.get(Number(line.product_id)) ?? null,
            line_total: gross[index],
            promotion_discount: linePromotion[index],
          })),
        } as any,
        {
          excludeOrderId: orderId,
          orderCouponId: kept.id,
          orderState: kept.state,
          keepInactiveUsedByOrder: true,
          loyalty: { customer_id: customerId },
        },
      );
      const by_line = couponDiscountByLine(
        discount_by_line,
        lines.length,
        (itemIndex) => couponLines[itemIndex]?.index,
      );
      return {
        ...none,
        discount: roundMoney(Math.min(discount_amount || 0, remaining)),
        ...(by_line ? { by_line } : {}),
      };
    } catch (error) {
      if (!(error instanceof VendixHttpException) || !/^(CPN|LOYALTY)_/.test(error.errorCode ?? '')) {
        throw error;
      }
      return { ...none, lost: { error_code: error.errorCode, message: error.message } };
    }
  }

  /**
   * Registra la traza de la promo (`order_promotions` + `usage_count`) cuando
   * la cuenta abierta se liquida por una vía que no pasa por el cobro de mesa
   * (división de cuenta). Recotiza sobre las líneas vivas SIN reescribirlas y
   * usa el snapshot del motor, igual que el cobro. `applyPromotion` es upsert:
   * si luego la mesa se cobra por la vía normal no se cuenta dos veces.
   * Sin descuento persistido no hace nada. Nunca rompe la operación.
   */
  async registerAppliedInTx(tx: any, orderId: number): Promise<number> {
    try {
      const [order, lines] = await Promise.all([
        tx.orders.findFirst({
          where: { id: orderId },
          select: { customer_id: true, discount_amount: true },
        }),
        tx.order_items.findMany({
          where: { order_id: orderId, cancelled_at: null },
          include: { order_item_taxes: true },
          orderBy: { id: 'asc' },
        }),
      ]);
      if (!order || !(Number(order.discount_amount) > 0)) return 0;
      const quote = await this.quote(
        tx,
        orderId,
        order.customer_id ?? null,
        lines,
      );
      let registered = 0;
      for (const promo of quote?.order_promotions_snapshot ?? []) {
        if (!(Number(promo.discount_amount) > 0)) continue;
        await this.promotionEngine.applyPromotion(
          orderId,
          promo.promotion_id,
          promo.discount_amount,
          order.customer_id ?? null,
          tx,
        );
        registered++;
      }
      return registered;
    } catch (error) {
      this.logger.warn(
        `[open-order] registerAppliedInTx failed order=${orderId}: ${(error as Error).message}`,
      );
      return 0;
    }
  }

  private async quote(
    tx: any,
    orderId: number,
    customerId: number | null,
    lines: any[],
  ): Promise<PromotionQuoteResult | null> {
    try {
      const categoryIds = await loadCategoryIdsByProduct(
        tx,
        lines.map((line) => Number(line.product_id)),
      );
      const items = lines
        .map((line, index) =>
          persistedLineToPromotionQuoteItem(line, index, categoryIds),
        )
        .filter((item): item is PromotionQuoteItemInput => item != null);
      if (items.length === 0) return null;
      // Promociones por código ya registradas en la orden: se conservan, igual
      // que en el cobro.
      const own: Array<{ promotion_id: number }> =
        (await tx.order_promotions.findMany({
          where: { order_id: orderId, discount_amount: { gt: 0 } },
          select: { promotion_id: true },
        })) ?? [];
      return await this.promotionEngine.quoteDiscounts({
        customer_id: customerId,
        exclude_order_id: orderId,
        manual_promotion_ids: Array.from(
          new Set(own.map((row) => Number(row.promotion_id))),
        ),
        items,
      });
    } catch (error) {
      this.logger.warn(
        `[open-order] quoteDiscounts failed order=${orderId}, falling back to no-discount: ${(error as Error).message}`,
      );
      return null;
    }
  }
}
