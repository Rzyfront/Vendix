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
import { resolveLineTotals } from '@money-kernel/tax-inclusive-math';
import type { CartDiscount, CartItem, CartSummary, PromotionLineScope } from '../models/cart.model';
import { isLegacyWeightLine, resolveLineUnits } from './line-units.util';

interface DiscountLine {
  /** Base sin impuesto antes del descuento (`order_items.total_price`). */
  base: number;
  /** Base + impuesto antes del descuento. */
  gross: number;
  /** Tarifas de la línea en fracción. */
  rates: number[];
}

/** Reglas de promociones de la tienda. Sin ellas gana una sola promoción por venta. */
export interface PromotionRules {
  /** «Se acumulan»: cada promoción descuenta lo suyo. */
  stacking?: boolean;
  /** `false`: la de toda la orden no se suma a las de producto o categoría. */
  allowOrderStacking?: boolean;
  /** Las líneas con precio mayorista no entran en promociones de producto o categoría. */
  excludeTierPricedLines?: boolean;
}

export interface DiscountedCartTotals {
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  grossBeforeDiscount: number;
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

/** Base y cuotas de UNA unidad desde su precio final, con el despeje del servidor. */
function clearUnit(finalPrice: number, rates: ReadonlyArray<number>): { base: number; taxes: number[] } {
  const { base, taxes } = resolveLineTotals(
    round2(finalPrice),
    rates.map((rate) => ({ rate, is_inclusive: true })),
  );
  return { base, taxes: taxes.map((tax) => tax.amount) };
}

/** Unidades que cobra la línea. El servidor guarda el peso con 3 decimales y multiplica por ese. */
function chargedUnits(item: CartItem): number {
  const units = resolveLineUnits(item);
  return isLegacyWeightLine(item) ? Math.round(units * 1000) / 1000 : units;
}

function toDiscountLine(item: CartItem): DiscountLine {
  const units = chargedUnits(item);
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
 * Total de la línea para las promociones, con impuesto y adiciones: el mismo con
 * el que la cotiza el servidor. 0 en un ítem libre, que no entra.
 */
export function promotionLineTotal(item: CartItem): number {
  return item.itemType === 'custom'
    ? 0
    : Math.max(0, promotionUnitPrice(item) * chargedUnits(item));
}

function itemCategoryIds(item: CartItem): number[] {
  const product = item.product as { category_ids?: unknown; category_id?: unknown };
  const ids = Array.isArray(product?.category_ids) ? product.category_ids : [product?.category_id];
  return ids.map(Number).filter((id) => Number.isFinite(id) && id > 0);
}

/** Peso de cada línea en la promoción; 0 si queda fuera de su alcance. */
function scopeWeights(
  items: ReadonlyArray<CartItem>,
  scope: PromotionLineScope,
  rules: PromotionRules,
): number[] {
  return items.map((item) => {
    if (rules.excludeTierPricedLines && Number(item.applied_price_tier_id) > 0) return 0;
    const inScope =
      (!scope.product_ids || scope.product_ids.includes(Number(item.product?.id))) &&
      (!scope.category_ids || itemCategoryIds(item).some((id) => scope.category_ids?.includes(id)));
    return inScope ? promotionLineTotal(item) : 0;
  });
}

/** Reparte el monto por peso como el motor: la última línea absorbe el redondeo. */
function shareByWeight(
  raw: ReadonlyArray<number>,
  amount: number,
): number[] | null {
  const rawTotal = sum(raw);
  if (rawTotal <= 0) return null;
  const targets = raw.map((_, i) => i).filter((i) => raw[i] > 0);
  const shares = raw.map(() => 0);
  let assigned = 0;
  targets.forEach((i, k) => {
    shares[i] =
      k === targets.length - 1 ? round2(amount - assigned) : round2((raw[i] / rawTotal) * amount);
    assigned = round2(assigned + shares[i]);
  });
  return shares;
}

/** Descuento de escala de cada línea antes de ajustarlo al monto: el servidor lo redondea por línea. */
function tierWeights(
  items: ReadonlyArray<CartItem>,
  weights: ReadonlyArray<number>,
  scope: PromotionLineScope,
): number[] {
  const percentage = Number(scope.tier_percentage ?? 0);
  if (percentage > 0) return weights.map((w) => round2((w * percentage) / 100));
  if (!scope.product_tiers) return [...weights];
  const result = weights.map(() => 0);
  for (const tier of scope.product_tiers) {
    const own = weights.map((w, i) =>
      tier.product_ids.includes(Number(items[i].product?.id)) ? w : 0,
    );
    const total = sum(own);
    if (total <= 0) continue;
    const rate = tier.type === 'percentage' ? tier.value / 100 : Math.min(tier.value, total) / total;
    own.forEach((w, i) => (result[i] += round2(w * rate)));
  }
  return result;
}

/** Parte de la promoción que le toca a cada línea; `null` si es de toda la orden. */
function promotionByLine(
  items: ReadonlyArray<CartItem>,
  scope: PromotionLineScope | undefined,
  amount: number,
  rules: PromotionRules,
): number[] | null {
  return scope
    ? shareByWeight(tierWeights(items, scopeWeights(items, scope, rules), scope), amount)
    : null;
}

/**
 * Tienda que acumula, en el orden del servidor: cada promoción a sus líneas, la
 * de toda la orden sobre el saldo y, si se pasa del tope de descuento
 * combinado, todas bajan en proporción.
 */
function stackedPromotionsByLine(
  items: ReadonlyArray<CartItem>,
  promotions: ReadonlyArray<CartDiscount>,
  promotionTotal: number,
  rules: PromotionRules,
): number[] | null {
  const scoped: Array<{ promotion: CartDiscount; shares: number[] }> = [];
  const orderWide: CartDiscount[] = [];
  for (const promotion of promotions) {
    const amount = promotion.full_amount ?? promotion.amount;
    const shares = promotionByLine(items, promotion.line_scope, amount, rules);
    if (shares) scoped.push({ promotion, shares });
    else orderWide.push(promotion);
  }
  if (scoped.length === 0) return null;

  // Una línea admite una sola promoción: gana la de menor prioridad y, si
  // empatan, la que más le descuenta.
  const code = scoped.find((entry) => entry.promotion.code_promotion_id != null);
  const priorityOf = (entry: { promotion: CartDiscount }) =>
    entry.promotion.line_scope?.priority ?? 0;
  for (const other of code ? scoped.filter((entry) => entry !== code) : []) {
    items.forEach((_, i) => {
      const mine = code!.shares[i];
      const theirs = other.shares[i];
      if (!(mine > 0 && theirs > 0)) return;
      const order =
        priorityOf(code!) - priorityOf(other) ||
        theirs - mine ||
        Number(code!.promotion.code_promotion_id) - Number(other.promotion.promotion_id);
      (order < 0 ? other : code!).shares[i] = 0;
    });
  }

  const applied = scoped.map((entry) => entry.shares);
  const scopedTotal = round2(sum(applied.map(sum)));
  const weights = items.map(promotionLineTotal);
  const orderTotal = round2(
    sum(orderWide.map((promotion) => orderAmountOverBalance(promotion, scopedTotal, sum(weights)))),
  );
  const capped = scopedTotal + orderTotal > promotionTotal + 0.02;
  if (orderWide.length > 0) {
    const balance = weights.map((w, i) => Math.max(0, w - sum(applied.map((shares) => shares[i]))));
    // Sin tope, a la de toda la orden le queda lo que falta para el total mostrado.
    const amount = capped ? orderTotal : round2(promotionTotal - scopedTotal);
    if (amount > 0) applied.push(shareByWeight(balance, amount) ?? items.map(() => 0));
  }
  if (capped) {
    const uncapped = sum(applied.map(sum));
    let assigned = 0;
    applied.forEach((shares, k) => {
      const amount =
        k === applied.length - 1
          ? round2(promotionTotal - assigned)
          : round2((sum(shares) * promotionTotal) / uncapped);
      assigned = round2(assigned + amount);
      applied[k] = shareByWeight(shares, amount) ?? shares;
    });
  }
  return items.map((_, i) => round2(sum(applied.map((shares) => shares[i]))));
}

/** Monto de la promoción de toda la orden sobre el saldo que dejan las demás. */
function orderAmountOverBalance(
  promotion: CartDiscount,
  scopedTotal: number,
  weightTotal: number,
): number {
  const full = promotion.full_amount ?? promotion.amount;
  const rate = promotion.type === 'percentage' ? Number(promotion.value) / 100 : 0;
  // Con su propio tope de monto (o de monto fijo) no baja con el saldo.
  if (!(rate > 0) || full < rate * weightTotal - 0.01) return full;
  return Math.max(0, full - rate * scopedTotal);
}

/** Descuento de promociones por línea; `null` = se reparte entre todas por su bruto. */
function promotionsByLine(
  items: ReadonlyArray<CartItem>,
  promotions: ReadonlyArray<CartDiscount>,
  promotionTotal: number,
  rules: PromotionRules,
): number[] | null {
  const code = promotions.find((d) => d.code_promotion_id != null);
  // Sin permiso para sumar la de toda la orden, el código de un producto la quita.
  const codeReplacesOrder =
    rules.allowOrderStacking === false &&
    code?.line_scope != null &&
    promotions.every((d) => d === code || !d.line_scope);
  if (rules.stacking && !codeReplacesOrder) {
    return stackedPromotionsByLine(items, promotions, promotionTotal, rules);
  }
  // Gana una sola promoción: la del código escrito reemplaza a la automática y
  // su monto en el carrito es lo que agrega, así que todo va a sus líneas.
  return promotionByLine(items, (code ?? promotions[0])?.line_scope, promotionTotal, rules);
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
  // El centavo suelto lo absorbe la base de la línea mayor; si esa no cierra
  // (p. ej. quedó gratis), la de la siguiente con descuento. Una sola línea.
  const candidates = lines
    .map((line, i) => ({ i, base: line.base }))
    .filter(({ base }) => base > 0)
    .sort((a, b) => b.base - a.base)
    .filter(({ i }, k) => k === 0 || discounts[i] > 0);
  let best = { i: -1, base: 0, left: Math.abs(residual) };
  const span = Math.abs(residual) * 2 + 3;
  for (const { i } of candidates) {
    const line = lines[i];
    const current = bases[i];
    const currentTax = taxOf(line, current);
    for (let step = 1; step <= span && best.left > 0; step++) {
      for (const cents of [step, -step]) {
        const base = round2(current + cents / 100);
        if (base < 0 || base > line.base) continue;
        const delta = Math.round((base + taxOf(line, base) - current - currentTax) * 100);
        const left = Math.abs(residual - delta);
        if (left < best.left) best = { i, base, left };
        if (left === 0) break;
      }
    }
  }
  if (best.i >= 0) bases[best.i] = best.base;
  const tax = round2(sum(lines.map((line, i) => taxOf(line, bases[i]))));
  // Si ninguna base lo cierra, sale del impuesto: 1 ¢ por tarifa como máximo.
  const left = target - Math.round((sum(bases) + tax) * 100);
  const taxRows = lines.flatMap((line, i) =>
    line.rates.filter((rate) => bases[i] > 0 && round2(bases[i] * rate) > 0),
  ).length;
  return {
    taxes: lines.map((line, i) => taxOf(line, bases[i])),
    discount: round2(sum(lines.map((line, i) => round2(line.base - bases[i])))),
    tax: round2(tax + (Math.sign(left) * Math.min(Math.abs(left), taxRows)) / 100),
  };
}

/**
 * Productos con impuesto antes del descuento, como `calculatedSubtotalGross` del
 * servidor. Sale del precio final: con el impuesto ya incluido en el precio
 * publicado, subtotal + impuesto lo contaría dos veces.
 */
export function cartGrossTotal(items: ReadonlyArray<CartItem>): number {
  return round2(sum(items.map((item) => toDiscountLine(item).gross)));
}

/** Lo que vale una línea con impuesto antes del descuento, como la guarda el servidor. */
export function cartLineGross(item: CartItem): number {
  return toDiscountLine(item).gross;
}

/**
 * Precio unitario con el que el servidor cotiza las promociones: con impuesto y
 * adiciones, el que ve el cajero (`posLineUnitGross` en `payments.service.ts`).
 */
export function promotionUnitPrice(item: CartItem): number {
  return round2(item.finalPrice);
}

/**
 * Impuesto de la línea sin descuento. La de una orden guardada llega sin tarifas
 * y con el impuesto ya rebajado: el completo es su bruto menos su base.
 */
export function lineTaxBeforeDiscount(item: CartItem): number {
  if (lineRates(item).length > 0) return item.taxAmount;
  const { base, gross } = toDiscountLine(item);
  return round2(gross - base);
}

const isPromotion = (d: CartDiscount): boolean =>
  d.promotion_id != null || d.code_promotion_id != null;

function discountLines(
  items: ReadonlyArray<CartItem>,
  discounts: ReadonlyArray<CartDiscount>,
  rules: PromotionRules,
) {
  const lines = items.map(toDiscountLine);
  const gross = lines.map((line) => line.gross);
  const amountOf = (list: ReadonlyArray<CartDiscount>) => round2(sum(list.map((d) => d.amount)));
  const promotions = discounts.filter(isPromotion);
  const grossTotal = round2(sum(gross));
  const promotionTotal = Math.min(grossTotal, amountOf(promotions));
  const restTotal = Math.min(
    round2(grossTotal - promotionTotal),
    amountOf(discounts.filter((d) => !isPromotion(d))),
  );
  const byLine = promotionsByLine(items, promotions, promotionTotal, rules);
  const result = retax(lines, grossDiscountByLine(gross, promotionTotal, byLine, restTotal));
  return { lines, grossTotal, result };
}

/** Subtotal, descuento e IVA del carrito con descuentos, como los guarda la orden. */
export function discountedCartTotals(
  items: ReadonlyArray<CartItem>,
  discounts: ReadonlyArray<CartDiscount>,
  rules: PromotionRules = {},
): DiscountedCartTotals {
  const { lines, grossTotal, result } = discountLines(items, discounts, rules);
  return {
    subtotal: round2(sum(lines.map((line) => line.base))),
    discountAmount: result.discount,
    taxAmount: result.tax,
    grossBeforeDiscount: grossTotal,
  };
}

/** Cifras del carrito para la pantalla: suman lo mismo que su resumen. */
export interface CartDiscountDisplay {
  /** IVA de cada línea ya con el descuento, por `CartItem.id`. */
  lineTax: Record<string, number>;
  /** Cada descuento sin impuesto, por `CartDiscount.id`. */
  amounts: Record<string, number>;
}

/** Descuentos sin impuesto que mostró el carrito, por promoción, y el del cupón. */
export interface CartDiscountRows {
  promotions: Record<number, number>;
  coupon: number | null;
}

/** Descuento sin impuesto de cada promoción o cupón, según la tarifa de sus líneas. */
function netDiscountWeights(
  items: ReadonlyArray<CartItem>,
  discounts: ReadonlyArray<CartDiscount>,
  rules: PromotionRules,
  lines: ReadonlyArray<DiscountLine>,
): number[] {
  const gross = lines.map((line) => line.gross);
  const shares: Array<number[] | null> = discounts.map((d) =>
    isPromotion(d) ? promotionByLine(items, d.line_scope, d.amount, rules) : null,
  );
  // Al acumular, la de toda la orden no toca los ítems libres.
  const orderWeights = rules.stacking && shares.some(Boolean) ? items.map(promotionLineTotal) : gross;
  // Primero la promoción de toda la orden, sobre el saldo; el cupón va de último.
  for (const promotions of [true, false]) {
    const taken = gross.map((_, i) => sum(shares.map((share) => share?.[i] ?? 0)));
    const balance = (promotions ? orderWeights : gross).map((w, i) => Math.max(0, w - taken[i]));
    discounts.forEach((d, k) => {
      if (shares[k] || isPromotion(d) !== promotions) return;
      shares[k] = shareByWeight(balance, d.amount) ?? shareByWeight(gross, d.amount);
    });
  }
  return shares.map((share) =>
    sum(lines.map((line, i) => (line.gross > 0 ? ((share?.[i] ?? 0) * line.base) / line.gross : 0))),
  );
}

/**
 * Solo para mostrar: el descuento se guarda CON impuesto por promoción y SIN
 * impuesto en el resumen, y verlos juntos parecían dos descuentos distintos.
 * Reparte las cifras del resumen; no cambia lo que se cobra.
 */
export function cartDiscountDisplay(
  items: ReadonlyArray<CartItem>,
  discounts: ReadonlyArray<CartDiscount>,
  summary: Pick<CartSummary, 'discountAmount' | 'taxAmount'>,
  rules: PromotionRules = {},
): CartDiscountDisplay {
  const byId = (rows: ReadonlyArray<{ id: string }>, values: ReadonlyArray<number>) =>
    Object.fromEntries(rows.map((row, i) => [row.id, values[i]]));
  if (!(summary.discountAmount > 0)) {
    return {
      lineTax: byId(items, items.map((item) => item.taxAmount)),
      amounts: byId(discounts, discounts.map((d) => d.amount)),
    };
  }
  const { lines, result } = discountLines(items, discounts, rules);
  return {
    lineTax: byId(items, distributeAmount(summary.taxAmount, result.taxes)),
    amounts: byId(
      discounts,
      distributeAmount(summary.discountAmount, netDiscountWeights(items, discounts, rules, lines)),
    ),
  };
}

/** Líneas a las que se limita una promoción; `undefined` si es de toda la orden. */
export function promotionLineScope(promotion: {
  scope?: string;
  priority?: number | string | null;
  promotion_products?: ReadonlyArray<{ product_id: number | string }> | null;
  promotion_categories?: ReadonlyArray<{ category_id: number | string }> | null;
}): PromotionLineScope | undefined {
  const priority = Number(promotion.priority ?? 0);
  if (promotion.scope === 'product') {
    return {
      product_ids: (promotion.promotion_products ?? []).map((row) => Number(row.product_id)),
      priority,
    };
  }
  if (promotion.scope === 'category') {
    return {
      category_ids: (promotion.promotion_categories ?? []).map((row) => Number(row.category_id)),
      priority,
    };
  }
  return undefined;
}

/**
 * Subtotal + impuesto tal como quedaron guardados en la orden. Es la base de la
 * propina en `flow/pay`: el impuesto guardado ya viene rebajado por el descuento.
 */
export function savedOrderTipBase(
  order: { subtotal_amount?: unknown; tax_amount?: unknown } | null | undefined,
): number | undefined {
  if (order?.subtotal_amount == null || order.tax_amount == null) return undefined;
  const base = round2(Number(order.subtotal_amount) + Number(order.tax_amount));
  return Number.isFinite(base) ? base : undefined;
}

/**
 * Lo que el cupón descuenta en una orden guardada: lo que falta para que sus
 * productos y promociones den el total que tiene guardado. `undefined` si la
 * orden no trae los montos.
 */
export function savedCouponAmount(
  order: { subtotal_amount?: unknown; discount_amount?: unknown; tax_amount?: unknown } | null | undefined,
  items: ReadonlyArray<CartItem>,
  otherDiscounts: ReadonlyArray<CartDiscount>,
): number | undefined {
  if (order?.subtotal_amount == null || order.tax_amount == null || order.discount_amount == null) {
    return undefined;
  }
  const saved =
    Number(order.subtotal_amount) - Number(order.discount_amount) + Number(order.tax_amount);
  const amount = round2(
    sum(items.map((item) => item.totalPrice)) - sum(otherDiscounts.map((d) => d.amount)) - saved,
  );
  return Number.isFinite(amount) ? Math.max(0, amount) : undefined;
}

/**
 * La misma base para los cambios de una orden que aún no se guardan: como el
 * total es subtotal − descuento + impuesto, es el total más el descuento.
 */
export function unsavedOrderTipBase(summary: Partial<CartSummary> | null | undefined): number {
  return round2(Number(summary?.total ?? 0) + Number(summary?.discountAmount ?? 0));
}

/** Base de la propina y del cupón: el bruto que calculó el carrito (`cartGrossTotal`). */
export function grossBeforeDiscount(summary: Partial<CartSummary> | null | undefined): number {
  return (
    summary?.grossBeforeDiscount ??
    (Number(summary?.subtotal ?? 0) || 0) + (Number(summary?.taxAmount ?? 0) || 0)
  );
}
