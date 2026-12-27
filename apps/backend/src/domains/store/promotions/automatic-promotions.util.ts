import type { PromotionQuoteResult } from './dto';

/** Promoción automática de una cotización, como la muestra la caja. */
export interface AutomaticPromotion {
  promotion_id: number;
  name: string;
  type: string;
  value: number;
  scope: string;
  priority: number;
  discount_amount: number;
  /** Productos que la recibieron; vacío si es de toda la orden. */
  product_ids: number[];
}

export function automaticPromotionsOf(
  quote: Pick<PromotionQuoteResult, 'applied_promotions' | 'items'>,
): AutomaticPromotion[] {
  return (quote.applied_promotions ?? [])
    .filter((promotion) => promotion.is_auto_apply)
    .map((promotion) => ({
      promotion_id: promotion.promotion_id,
      name: promotion.name,
      type: promotion.type,
      value: promotion.value,
      scope: promotion.scope,
      priority: Number(promotion.priority ?? 0),
      discount_amount: promotion.discount_amount,
      product_ids:
        promotion.scope === 'order'
          ? []
          : [
              ...new Set(
                (quote.items ?? [])
                  .filter((item) => item.promotion_ids?.includes(promotion.promotion_id))
                  .map((item) => Number(item.product_id)),
              ),
            ],
    }));
}
