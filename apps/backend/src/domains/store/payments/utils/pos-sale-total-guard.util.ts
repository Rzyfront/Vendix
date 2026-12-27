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

/**
 * QUI-1435 — una venta nueva no se registra por un total distinto al que mostró
 * la caja: se rechaza y la respuesta trae los montos del servidor, para que la
 * pantalla los muestre y el cajero vuelva a cobrar. Sin `expected_total` no
 * compara. Los precios se redondean por unidad: se tolera un centavo por cada
 * una, igual que la caja con una orden guardada (`unsavedTotalDiffers`).
 */
export function assertSaleTotalShown(
  dto: { expected_total?: number; is_draft?: boolean },
  lines: ReadonlyArray<SaleLine>,
  amounts: { subtotal: number; tax: number; discount: number },
  quote: Pick<PromotionQuoteResult, 'applied_promotions' | 'items'>,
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
    `No se cobró: los productos valen ${formatTableMoney(total)} y la pantalla mostraba ${formatTableMoney(dto.expected_total)}. Revisa el total con el cliente y vuelve a cobrar.`,
    {
      sale: {
        total,
        subtotal: amounts.subtotal,
        tax_amount: amounts.tax,
        discount_amount: amounts.discount,
        promotions: automaticPromotionsOf(quote),
      },
    },
  );
}
