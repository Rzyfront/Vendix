/**
 * Descuento, IVA y subtotal del carrito con descuentos, línea por línea.
 *
 * Espejo del servidor: el descuento de una promoción de producto o categoría
 * baja la base y el impuesto SOLO de sus líneas; el resto (cupón, promoción de
 * toda la orden) se reparte por el bruto que le queda a cada una. Mismos
 * redondeos que `order-discount-tax.util.ts`
 * (`resolveGrossDiscountByLine` + `applyGrossDiscountRetax`), el reparto por
 * línea del motor de promociones y el despeje de `buildPosOrderItem`. Si cambia
 * allá, cambia aquí: la orden guardada es la que manda.
 */
import type { CartDiscount, CartItem, PromotionLineScope } from '../models/cart.model';
import {
  isLegacyWeightLine,
  resolveLineUnits,
  resolvePriceUnitQuantity,
  resolveStockUnitsConsumed,
} from './line-units.util';

interface DiscountLine {
  /** Base sin impuesto antes del descuento (`order_items.total_price`). */
  base: number;
  /** Base + impuesto antes del descuento. */
  gross: number;
  /** Tarifas de la línea en fracción. */
  rates: number[];
}

export interface DiscountedCartTotals {
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
}

const round2 = (value: number): number =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const sum = (values: ReadonlyArray<number>): number => values.reduce((a, b) => a + b, 0);

/** Reparte centavos por peso; los que sobran van a la mayor fracción. */
function distributeCents(target: number, weights: ReadonlyArray<number>): number[] {
  const total = sum(weights);
  if (total <= 0 || target <= 0) return weights.map(() => 0);
  const raw = weights.map((weight) => (target * weight) / total);
  const result = raw.map((value) => Math.floor(value));
  let remaining = target - sum(result);
  const order = raw
    .map((value, i) => ({ i, frac: value - result[i], weight: weights[i] }))
    .sort((a, b) => b.frac - a.frac || b.weight - a.weight);
  for (let k = 0; k < order.length && remaining > 0; k++, remaining--) result[order[k].i] += 1;
  return result;
}

function distributeAmount(amount: number, weights: ReadonlyArray<number>): number[] {
  return distributeCents(Math.round((amount + Number.EPSILON) * 100), weights).map((c) =>
    round2(c / 100),
  );
}

/** Tarifas de la línea. Un impuesto en 0 % no aporta. */
function lineRates(item: CartItem): number[] {
  return (item.product?.tax_assignments ?? [])
    .flatMap((assignment) => assignment?.tax_categories?.tax_rates ?? [])
    .map((rate) => Number(rate?.rate))
    .filter((rate) => Number.isFinite(rate) && rate > 0);
}

/**
 * Base y cuotas de UNA unidad desde su precio final: la mayor base cuya suma
 * con sus cuotas truncadas no pasa del precio (regla DIAN del servidor).
 */
function clearUnit(finalPrice: number, rates: ReadonlyArray<number>): { base: number; taxes: number[] } {
  const gross = Math.round(round2(finalPrice) * 100);
  const ppm = rates.map((rate) => Math.round(rate * 1_000_000));
  const taxesOf = (base: number): number[] =>
    ppm.map((rate) => Number((BigInt(base) * BigInt(rate)) / 1_000_000n));
  let base = Math.max(0, Math.floor(gross / (1 + sum(ppm) / 1_000_000)));
  while (base > 0 && base + sum(taxesOf(base)) > gross) base -= 1;
  while (base + 1 + sum(taxesOf(base + 1)) <= gross) base += 1;
  return { base: base / 100, taxes: taxesOf(base).map((cents) => cents / 100) };
}

function toDiscountLine(item: CartItem): DiscountLine {
  // El servidor guarda el peso con 3 decimales y multiplica por ese.
  const rawUnits = resolveLineUnits(item);
  const units = isLegacyWeightLine(item) ? Math.round(rawUnits * 1000) / 1000 : rawUnits;
  const rates = lineRates(item);
  if (rates.length > 0) {
    const unit = clearUnit(item.finalPrice, rates);
    const base = round2(unit.base * units);
    const tax = sum(unit.taxes.map((amount) => round2(amount * units)));
    return { base, gross: round2(base + tax), rates };
  }
  // Sin tarifas a la vista (línea de una orden guardada): su neto y su bruto.
  const base = round2(item.unitPrice * units);
  const tax = item.totalPrice > base ? round2(item.totalPrice - base) : round2(item.taxAmount);
  return { base, gross: round2(base + tax), rates: base > 0 && tax > 0 ? [tax / base] : [] };
}

/**
 * Peso de la línea en el reparto de una promoción: el total con el que la cotiza
 * el servidor, que usa el precio que le manda la caja (`mapCartItemsForPos`).
 */
function promotionLineWeight(item: CartItem): number {
  const price =
    item.isPriceOverridden === true || item.itemType === 'custom'
      ? item.finalPrice
      : item.unitPrice - (item.option_delta ?? 0);
  const quantity = Number(item.quantity) || 0;
  const byPresentation =
    item.applied_price_tier_id != null ||
    (!isLegacyWeightLine(item) && resolveStockUnitsConsumed(item) != null);
  const scale = byPresentation ? 1 : resolvePriceUnitQuantity(item.price_unit_quantity);
  return Math.max(0, round2(price) * (quantity / scale));
}

function itemCategoryIds(item: CartItem): number[] {
  const product = item.product as { category_ids?: unknown; category_id?: unknown };
  const ids = Array.isArray(product?.category_ids) ? product.category_ids : [product?.category_id];
  return ids.map(Number).filter((id) => Number.isFinite(id) && id > 0);
}

function isInScope(item: CartItem, scope: PromotionLineScope): boolean {
  if (item.itemType === 'custom') return false;
  return scope.product_ids
    ? scope.product_ids.includes(Number(item.product?.id))
    : itemCategoryIds(item).some((id) => scope.category_ids?.includes(id));
}

/** Parte de la promoción que le toca a cada línea; `null` si es de toda la orden. */
function promotionByLine(
  items: ReadonlyArray<CartItem>,
  scope: PromotionLineScope | undefined,
  amount: number,
): number[] | null {
  if (!scope) return null;
  const weights = items.map((item) => (isInScope(item, scope) ? promotionLineWeight(item) : 0));
  const total = sum(weights);
  if (total <= 0) return null;
  // Escala en porcentaje: cada línea redondea su descuento y luego se ajusta.
  const percentage = Number(scope.tier_percentage ?? 0);
  const raw = percentage > 0 ? weights.map((w) => round2((w * percentage) / 100)) : weights;
  const rawTotal = sum(raw);
  if (rawTotal <= 0) return null;
  const targets = raw.map((_, i) => i).filter((i) => weights[i] > 0);
  const shares = items.map(() => 0);
  let assigned = 0;
  targets.forEach((i, k) => {
    shares[i] =
      k === targets.length - 1 ? round2(amount - assigned) : round2((raw[i] / rawTotal) * amount);
    assigned = round2(assigned + shares[i]);
  });
  return shares;
}

/** Descuento en bruto de cada línea: la promoción a las suyas, el resto por lo que queda. */
function grossDiscountByLine(
  gross: ReadonlyArray<number>,
  promotionTotal: number,
  byLine: number[] | null,
  restTotal: number,
): number[] {
  if (!byLine) return distributeAmount(round2(promotionTotal + restTotal), gross);
  const promo = gross.map((g, i) => round2(Math.min(g, Math.max(0, byLine[i]))));
  const leftover = Math.round((promotionTotal - sum(promo)) * 100);
  if (leftover > 0) {
    const extra = distributeCents(
      leftover,
      gross.map((g, i) => (promo[i] > 0 ? Math.max(0, g - promo[i]) : 0)),
    );
    const pending = leftover - sum(extra);
    const others = distributeCents(
      pending,
      gross.map((g, i) => Math.max(0, g - promo[i] - extra[i] / 100)),
    );
    promo.forEach((value, i) => (promo[i] = round2(value + (extra[i] + others[i]) / 100)));
  }
  const rest = distributeAmount(
    restTotal,
    gross.map((g, i) => Math.max(0, g - promo[i])),
  );
  return gross.map((_, i) => round2(promo[i] + rest[i]));
}

/** Rebaja la base de cada línea, recalcula su impuesto y cierra al centavo. */
function retax(lines: ReadonlyArray<DiscountLine>, discounts: ReadonlyArray<number>) {
  const taxOf = (line: DiscountLine, base: number): number =>
    round2(sum(line.rates.map((rate) => round2(base * rate))));
  let discountTotal = 0;
  const bases = lines.map((line, i) => {
    const discount = Math.max(0, Math.min(discounts[i], line.gross));
    discountTotal = round2(discountTotal + discount);
    const fraction = line.gross > 0 ? discount / line.gross : 0;
    return round2(Math.max(0, line.base * (1 - fraction)));
  });
  const target = Math.round((sum(lines.map((l) => l.gross)) - discountTotal) * 100);
  const actual = Math.round(sum(lines.map((l, i) => bases[i] + taxOf(l, bases[i]))) * 100);
  const residual = target - actual;
  // El centavo suelto lo absorbe la base de la línea mayor, nunca el impuesto.
  const largest = lines.reduce((best, l, i) => (l.base > (lines[best]?.base ?? 0) ? i : best), -1);
  if (residual !== 0 && largest >= 0) {
    const line = lines[largest];
    const current = bases[largest];
    const currentTax = taxOf(line, current);
    let best = { base: current, left: Math.abs(residual) };
    const span = Math.abs(residual) * 2 + 3;
    for (let step = 1; step <= span && best.left > 0; step++) {
      for (const cents of [step, -step]) {
        const base = round2(current + cents / 100);
        if (base < 0 || base > line.base) continue;
        const delta = Math.round((base + taxOf(line, base) - current - currentTax) * 100);
        const left = Math.abs(residual - delta);
        if (left < best.left) best = { base, left };
        if (left === 0) break;
      }
    }
    bases[largest] = best.base;
  }
  return {
    discount: round2(sum(lines.map((line, i) => round2(line.base - bases[i])))),
    tax: round2(sum(lines.map((line, i) => taxOf(line, bases[i])))),
  };
}

/** Subtotal, descuento e IVA del carrito con descuentos, como los guarda la orden. */
export function discountedCartTotals(
  items: ReadonlyArray<CartItem>,
  discounts: ReadonlyArray<CartDiscount>,
): DiscountedCartTotals {
  const lines = items.map(toDiscountLine);
  const gross = lines.map((line) => line.gross);
  const amountOf = (list: ReadonlyArray<CartDiscount>) => round2(sum(list.map((d) => d.amount)));
  const isPromotion = (d: CartDiscount) => d.promotion_id != null || d.code_promotion_id != null;
  const promotions = discounts.filter(isPromotion);
  const grossTotal = round2(sum(gross));
  const promotionTotal = Math.min(grossTotal, amountOf(promotions));
  const restTotal = Math.min(
    round2(grossTotal - promotionTotal),
    amountOf(discounts.filter((d) => !isPromotion(d))),
  );
  // Gana una sola promoción: la del código escrito reemplaza a la automática y
  // su monto en el carrito es lo que agrega, así que todo va a sus líneas.
  const winner = promotions.find((d) => d.code_promotion_id != null) ?? promotions[0];
  const byLine = promotionByLine(items, winner?.line_scope, promotionTotal);
  const result = retax(lines, grossDiscountByLine(gross, promotionTotal, byLine, restTotal));
  return {
    subtotal: round2(sum(lines.map((line) => line.base))),
    discountAmount: result.discount,
    taxAmount: result.tax,
  };
}

/** Líneas a las que se limita una promoción; `undefined` si es de toda la orden. */
export function promotionLineScope(promotion: {
  scope?: string;
  promotion_products?: ReadonlyArray<{ product_id: number | string }> | null;
  promotion_categories?: ReadonlyArray<{ category_id: number | string }> | null;
}): PromotionLineScope | undefined {
  if (promotion.scope === 'product') {
    return { product_ids: (promotion.promotion_products ?? []).map((row) => Number(row.product_id)) };
  }
  if (promotion.scope === 'category') {
    return { category_ids: (promotion.promotion_categories ?? []).map((row) => Number(row.category_id)) };
  }
  return undefined;
}
