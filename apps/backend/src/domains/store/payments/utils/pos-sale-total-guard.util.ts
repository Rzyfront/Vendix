import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { differsByAtLeastCents } from '@common/money-kernel';
import { resolvePriceUnits } from '../../products/services/price-unit.util';
import { formatTableMoney } from '../../tables/utils/table-charge-guard.util';
import type { PromotionQuoteResult } from '../../promotions/dto';
import { automaticPromotionsOf } from '../../promotions/automatic-promotions.util';

interface SaleLine {
  quantity?: unknown;
  weight?: unknown;
  price_unit_quantity?: unknown;
}

/** Qué registra el cobro: decide cómo sigue el cajero si el total no coincide. */
export type ChargedSale =
  | 'new'
  /** Una orden guardada: primero se actualiza. */
  | 'saved'
  /** Mesa con productos que la caja no muestra: se cobra la cuenta completa. */
  | 'table';

const REJECTION: Record<ChargedSale, (total: string, shown: string) => string> = {
  new: (total, shown) =>
    `No se cobró: los productos valen ${total} y la pantalla mostraba ${shown}. Revisa el total con el cliente y vuelve a cobrar.`,
  saved: (total, shown) =>
    `No se cobró: los productos de la orden ahora valen ${total} y la pantalla mostraba ${shown}. Toca «Actualizar», revisa el total con el cliente y vuelve a cobrar.`,
  table: (total, shown) =>
    `No se cobró: la mesa ya tenía otros productos y su cuenta vale ${total}, no ${shown}. Cierra el cobro, toca «Guardar» para sumar estos a la mesa y cobra la cuenta desde Mesas.`,
};

/**
 * QUI-1435 — ninguna venta se registra por un total distinto al que mostró la
 * caja. Se compara el total que se va a guardar, dentro de la transacción que lo
 * guarda: si no coincide, no queda nada y la respuesta trae los montos del
 * servidor. Sin `expected_total` no compara. Los precios se redondean por
 * unidad: se tolera un centavo por cada una, igual que la caja con una orden
 * guardada (`unsavedTotalDiffers`).
 */
export function assertSaleTotalShown(
  dto: { expected_total?: number; is_draft?: boolean },
  lines: ReadonlyArray<SaleLine>,
  amounts: { subtotal: number; tax: number; discount: number },
  quote: Pick<PromotionQuoteResult, 'applied_promotions' | 'items'>,
  charged: ChargedSale = 'new',
): void {
  if (dto.expected_total == null || dto.is_draft === true) return;
  const total =
    Math.round(Math.max(0, amounts.subtotal + amounts.tax - amounts.discount) * 100) / 100;
  const units = lines.reduce((sum, line) => {
    const weight = Number(line.weight ?? 0);
    return (
      sum +
      (weight > 0
        ? weight
        : resolvePriceUnits(Number(line.quantity || 1), line.price_unit_quantity as number | null))
    );
  }, 0);
  if (!differsByAtLeastCents(total, dto.expected_total, 2 + Math.ceil(units))) return;
  throw new VendixHttpException(
    ErrorCodes.POS_SALE_TOTAL_CHANGED_001,
    REJECTION[charged](formatTableMoney(total), formatTableMoney(dto.expected_total)),
    // En una mesa con otros productos, estos montos no son los de la venta en pantalla.
    charged === 'table'
      ? undefined
      : {
          sale: {
            total,
            subtotal: amounts.subtotal,
            tax_amount: amounts.tax,
            discount_amount: amounts.discount,
            promotions: automaticPromotionsOf(quote),
            applied_promotion_ids: (quote.applied_promotions ?? []).map(
              (promotion) => promotion.promotion_id,
            ),
          },
        },
  );
}
