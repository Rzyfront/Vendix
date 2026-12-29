/**
 * Kernel compartido: aplica un descuento (cupón, promoción, manual) sobre la
 * BASE gravable de cada línea elegible (nunca sobre el bruto) y recalcula el
 * impuesto de línea sobre esa base ya descontada.
 *
 * Regla de negocio (owner, 2026-09-28): "un cupón descuenta sobre el valor
 * SIN impuesto y el impuesto se calcula sobre eso". Ver bug original: POS con
 * cupón 100% mostraba Impuestos > 0 porque el impuesto se sumaba PRE-descuento
 * y nunca se recalculaba.
 *
 * - PERCENTAGE: cada línea elegible reduce su base en el mismo % (idéntico en
 *   TOTAL a aplicar el % sobre el bruto, pero acá se calcula hacia ADELANTE:
 *   `base_descontada × tarifa`, nunca por clearing inverso).
 * - FIXED: el monto se prorratea por BASE (no por bruto) entre las líneas
 *   elegibles, tope la base elegible total. Esto es un CAMBIO DE COMPORTAMIENTO
 *   vs. hoy: antes el fijo se limitaba/aplicaba contra el bruto; ahora
 *   descuenta de la base y el bruto cae en `monto × (1 + tarifa)`.
 * - Cupón 100% ⇒ base 0, impuesto 0, total 0 (shipping/propina no se tocan,
 *   eso lo maneja el caller).
 *
 * Redondeo a centavo con método del mayor residuo (`distributeCents`) para
 * que Σ líneas cuadre exacto contra el total, igual criterio que
 * `payment-sale-share.util.ts` y `order-invoice-lines.util.ts`.
 */

export interface DiscountTaxRow {
  /** Fracción (0.19), no porcentaje. */
  rate: number;
  tax_type?: string | null;
  tax_rate_id?: number | null;
  tax_name?: string | null;
  is_inclusive?: boolean | null;
}

export interface DiscountableLine {
  /** Base gravable ANTES de descuento (`order_items.total_price` / POS `unitPrice*units`). */
  base: number;
  taxRows: DiscountTaxRow[];
  /** false ⇒ la línea no participa del reparto (fuera de alcance del cupón/promo). */
  eligible: boolean;
}

export type DiscountDescriptor =
  | { mode: 'percentage'; value: number } // 0-100
  | { mode: 'fixed'; amount: number };

export interface DiscountedLineTax {
  rate: number;
  tax_type?: string | null;
  tax_rate_id?: number | null;
  tax_name?: string | null;
  amount: number;
}

export interface DiscountedLine {
  base: number;
  baseDiscount: number;
  taxes: DiscountedLineTax[];
  taxTotal: number;
}

export interface OrderDiscountProjection {
  lines: DiscountedLine[];
  /** Σ base descontada de TODAS las líneas (para `orders.discount_amount`). */
  totalBaseDiscount: number;
  /** Σ impuesto post-descuento (para `orders.tax_amount`). */
  totalTax: number;
  /** Σ base post-descuento de TODAS las líneas. */
  totalBase: number;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Reparte `targetCents` (entero, céntimos) proporcional a `weights`; residuo a mayor fracción. */
function distributeCents(targetCents: number, weights: number[]): number[] {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight <= 0 || targetCents <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (targetCents * w) / totalWeight);
  const floors = raw.map((r) => Math.floor(r));
  const assigned = floors.reduce((a, b) => a + b, 0);
  let remaining = targetCents - assigned;
  const order = raw
    .map((r, i) => ({ i, frac: r - floors[i], w: weights[i] }))
    .sort((a, b) => b.frac - a.frac || b.w - a.w);
  const result = [...floors];
  for (let k = 0; k < order.length && remaining > 0; k++) {
    result[order[k].i] += 1;
    remaining--;
  }
  return result;
}

/**
 * Proyecta un descuento sobre un conjunto de líneas de orden, recalculando
 * impuesto de línea hacia adelante sobre la base ya descontada.
 *
 * Nota: para MÚLTIPLES descuentos acumulados (ej. promoción + cupón), llamar
 * esta función en cadena, usando `lines[].base` de salida como `base` de
 * entrada de la siguiente pasada (cada pasada reduce la base restante).
 */
export function projectOrderLineDiscount(
  lines: DiscountableLine[],
  discount: DiscountDescriptor,
): OrderDiscountProjection {
  const eligibleIdx = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.eligible && l.base > 0);
  const eligibleBaseTotal = round2(
    eligibleIdx.reduce((s, { l }) => s + l.base, 0),
  );

  const baseDiscountCentsByLine = new Array(lines.length).fill(0);

  if (eligibleBaseTotal > 0) {
    let targetCents: number;
    if (discount.mode === 'percentage') {
      const pct = Math.min(100, Math.max(0, discount.value)) / 100;
      targetCents = Math.round(eligibleBaseTotal * pct * 100);
    } else {
      const cappedAmount = Math.max(
        0,
        Math.min(discount.amount, eligibleBaseTotal),
      );
      targetCents = Math.round(cappedAmount * 100);
    }
    const shares = distributeCents(
      targetCents,
      eligibleIdx.map(({ l }) => l.base),
    );
    eligibleIdx.forEach(({ i }, k) => {
      baseDiscountCentsByLine[i] = shares[k];
    });
  }

  let totalBaseDiscount = 0;
  let totalTax = 0;
  let totalBase = 0;
  const outLines: DiscountedLine[] = lines.map((line, i) => {
    const baseDiscount = round2(baseDiscountCentsByLine[i] / 100);
    const newBase = round2(Math.max(0, line.base - baseDiscount));
    const taxes = line.taxRows.map((row) => ({
      rate: row.rate,
      tax_type: row.tax_type,
      tax_rate_id: row.tax_rate_id,
      tax_name: row.tax_name,
      amount: round2(newBase * (Number(row.rate) || 0)),
    }));
    const taxTotal = round2(taxes.reduce((a, b) => a + b.amount, 0));
    totalBaseDiscount = round2(totalBaseDiscount + baseDiscount);
    totalTax = round2(totalTax + taxTotal);
    totalBase = round2(totalBase + newBase);
    return { base: newBase, baseDiscount, taxes, taxTotal };
  });

  return { lines: outLines, totalBaseDiscount, totalTax, totalBase };
}

/**
 * Encadena varios descuentos (ej. promoción luego cupón) sobre el mismo
 * conjunto de líneas, aplicando cada uno sobre la base YA reducida por el
 * anterior. Devuelve la proyección final más el total base-discount
 * acumulado de todas las pasadas (para `orders.discount_amount`).
 */
/**
 * Variante para callers (POS `payments.service.ts`) que ya reciben el
 * descuento por línea en BRUTO — el motor de promociones
 * (`PromotionQuoteResult.items[].promotion_discount`) y el cupón (prorrateado
 * por el caller sobre el bruto restante, ver `distributeAmount`) trabajan en
 * bruto porque así se evalúa la elegibilidad/umbral (F-017, decisión de
 * negocio: cupón y umbral se miden contra el bruto que ve el cliente).
 *
 * Aun así el resultado es EXACTO respecto a la regla del owner: reducir el
 * bruto de una línea en una fracción `f` y reducir su base en esa MISMA
 * fracción `f` (con impuesto recalculado hacia adelante) son equivalentes,
 * porque `bruto = base × (1 + tarifa)` — la fracción conmuta. Por línea:
 * `fraction = min(1, descuento_bruto / bruto_original)`,
 * `nueva_base = base × (1 − fraction)`, impuesto recalculado por tasa.
 */
export interface GrossDiscountableLine {
  /** Base gravable ANTES de descuento. */
  base: number;
  /** `base + Σ impuesto de línea` ANTES de descuento. */
  grossOriginal: number;
  taxRows: DiscountTaxRow[];
}

/** Línea ya guardada o planificada, con sus precios por unidad. */
export interface UnitPricedLine {
  unit_price?: unknown;
  final_unit_price?: unknown;
  /** Base de la línea (`unit_price × unidades`), antes del descuento. */
  total_price?: unknown;
}

/** Unidades que cobró la línea: cantidad, escala o peso (3 decimales). */
function pricedUnits(unitPrice: number, base: number): number {
  const units = base / unitPrice;
  const rounded = Math.round(units * 1000) / 1000;
  return round2(unitPrice * rounded) === round2(base) ? rounded : units;
}

/**
 * QUI-1404 — impuesto de cada fila ANTES del descuento, con el redondeo de la
 * venta nueva: el de una unidad (`final_unit_price − unit_price`) por las
 * unidades. `tarifa × base` da otros centavos: 3 × $1.000 con IVA incluido
 * quedaba en $3.000,01 y se rechazaba el efectivo exacto. La diferencia va a la
 * fila de mayor tarifa. Sin precio final, o si no corresponde a las tarifas de
 * la línea, queda `tarifa × base`; una fila sin tarifa conserva su monto.
 */
export function preDiscountTaxAmounts(
  line: UnitPricedLine,
  rows: ReadonlyArray<{ tax_rate?: unknown; tax_amount?: unknown }>,
): number[] {
  const base = Number(line.total_price || 0);
  const rates = rows.map((row) => Number(row.tax_rate || 0));
  const amounts = rows.map((row, i) =>
    rates[i] > 0 ? round2(rates[i] * base) : Number(row.tax_amount || 0),
  );
  const unitPrice = Number(line.unit_price || 0);
  const unitTax = round2(Number(line.final_unit_price || 0) - unitPrice);
  if (!(unitPrice > 0 && base > 0 && unitTax > 0)) return amounts;
  if (rates.some((rate, i) => !(rate > 0) && amounts[i] !== 0)) return amounts;
  const rateSum = rates.reduce((a, b) => a + b, 0);
  const toleranceCents = rows.length + 1;
  if (Math.abs(unitTax - rateSum * unitPrice) * 100 > toleranceCents) {
    return amounts;
  }
  const difference = round2(
    round2(unitTax * pricedUnits(unitPrice, base)) -
      amounts.reduce((a, b) => a + b, 0),
  );
  const highest = rates.indexOf(Math.max(...rates));
  const adjusted = round2(amounts[highest] + difference);
  if (adjusted >= 0) amounts[highest] = adjusted;
  return amounts;
}

/**
 * QUI-1404 — con IVA 19 % hay totales que ninguna base alcanza: $1.000 con
 * 15 % daba $850,01 y se rechazaban los $850 exactos de la pantalla. Lo que
 * falte sale del impuesto, máximo 1 ¢ por fila: la tolerancia que ya acepta la
 * factura (`settleToTarget` en `order-invoice-lines.util.ts`). Primero las
 * líneas con descuento, la de mayor base y su mayor tarifa. MUTA `outLines`.
 */
function closeWithTaxCents(
  outLines: DiscountedLine[],
  discounted: ReadonlyArray<boolean>,
  residualCents: number,
): void {
  let left = residualCents;
  if (left === 0) return;
  const step = Math.sign(left);
  const rows = outLines
    .flatMap((line, i) => line.taxes.map((tax) => ({ line, tax, i })))
    .filter(({ line, tax }) => line.base > 0 && tax.rate > 0 && tax.amount > 0)
    .sort(
      (a, b) =>
        Number(discounted[b.i]) - Number(discounted[a.i]) ||
        b.line.base - a.line.base ||
        a.i - b.i ||
        b.tax.rate - a.tax.rate,
    );
  for (const { line, tax } of rows) {
    if (left === 0) return;
    tax.amount = round2(tax.amount + step / 100);
    line.taxTotal = round2(line.taxTotal + step / 100);
    left -= step;
  }
}

/** ¿El cupón de este desglose va a sus propias líneas? Hoy, ninguno. */
export function hasCouponByLine(
  split: Pick<GrossDiscountSplit, 'couponByLine'> | null | undefined,
  lineCount: number,
): boolean {
  const byLine = split?.couponByLine;
  return byLine?.length === lineCount && byLine.some((v) => v > 0);
}

/**
 * `keepUntouchedTax` (QUI-1492, solo con cupón por línea): una línea sin
 * descuento conserva el impuesto que ya tenía y no absorbe centavos de otras.
 * Sin esto, si el producto del cupón queda gratis nadie puede cerrar el
 * redondeo de las líneas de varias unidades y la orden se va por centavos.
 */
export function applyGrossDiscountRetax(
  lines: GrossDiscountableLine[],
  grossDiscountByLine: number[],
  { keepUntouchedTax = false }: { keepUntouchedTax?: boolean } = {},
): OrderDiscountProjection {
  const isDiscounted = (i: number) => (grossDiscountByLine[i] || 0) > 0;
  const taxesOf = (line: GrossDiscountableLine, newBase: number) => {
    const taxes = line.taxRows.map((row) => ({
      rate: row.rate,
      tax_type: row.tax_type,
      tax_rate_id: row.tax_rate_id,
      tax_name: row.tax_name,
      amount: round2(newBase * (Number(row.rate) || 0)),
    }));
    return { taxes, taxTotal: round2(taxes.reduce((a, b) => a + b.amount, 0)) };
  };

  let grossDiscountTotal = 0;
  const outLines: DiscountedLine[] = lines.map((line, i) => {
    const grossDiscount = Math.max(
      0,
      Math.min(grossDiscountByLine[i] || 0, line.grossOriginal),
    );
    grossDiscountTotal = round2(grossDiscountTotal + grossDiscount);
    const fraction =
      line.grossOriginal > 0 ? grossDiscount / line.grossOriginal : 0;
    const newBase = round2(Math.max(0, line.base * (1 - fraction)));
    const baseDiscount = round2(line.base - newBase);
    const { taxes, taxTotal } = taxesOf(line, newBase);
    if (keepUntouchedTax && !isDiscounted(i) && taxes.length > 0) {
      // La diferencia de redondeo va a la mayor tarifa, como en `preDiscountTaxAmounts`.
      const own = round2(line.grossOriginal - line.base);
      const highest = taxes.reduce((a, b) => (b.rate > a.rate ? b : a));
      highest.amount = round2(highest.amount + own - taxTotal);
      return { base: newBase, baseDiscount, taxes, taxTotal: own };
    }
    return { base: newBase, baseDiscount, taxes, taxTotal };
  });

  // Cierre a centavo contra lo que ve el cliente: `Σ bruto original − Σ
  // descuento bruto`. Sumar base y tarifa redondeadas por línea puede
  // diferir en centavos (78.749,99 vs 78.750). El residuo se absorbe en el
  // DESCUENTO DE BASE de la línea mayor; si esa no cierra (p. ej. quedó
  // gratis), en el de la siguiente con descuento. Sólo si ninguna base lo
  // cierra se mueve 1 ¢ del impuesto (`closeWithTaxCents`).
  const targetCents = Math.round(
    (lines.reduce((s, l) => s + l.grossOriginal, 0) - grossDiscountTotal) * 100,
  );
  const actualCents = () =>
    Math.round(
      outLines.reduce((s, l) => s + l.base + l.taxTotal, 0) * 100,
    );
  const residual = targetCents - actualCents();
  if (residual !== 0) {
    const order = lines
      .map((l, i) => ({ i, base: l.base }))
      .filter(({ i }) => lines[i].base > 0)
      .sort((a, b) => b.base - a.base)
      .filter(({ i }, k) => (k === 0 && !keepUntouchedTax) || isDiscounted(i));
    let best: { i: number; nb: number; left: number } | null = null;
    const span = Math.abs(residual) * 2 + 3;
    // El ajuste va a UNA sola línea: no se reparte entre varias.
    search: for (const { i } of order) {
      const cur = outLines[i];
      for (let step = 0; step <= span; step++) {
        for (const d of step === 0 ? [0] : [step, -step]) {
          const nb = round2(cur.base + d / 100);
          if (nb < 0 || nb > lines[i].base) continue;
          const { taxTotal } = taxesOf(lines[i], nb);
          const delta = Math.round((nb + taxTotal - cur.base - cur.taxTotal) * 100);
          const left = Math.abs(residual - delta);
          if (best === null || left < best.left) best = { i, nb, left };
          if (left === 0) break search;
        }
      }
    }
    if (best && best.left < Math.abs(residual)) {
      const line = lines[best.i];
      const { taxes, taxTotal } = taxesOf(line, best.nb);
      outLines[best.i] = {
        base: best.nb,
        baseDiscount: round2(line.base - best.nb),
        taxes,
        taxTotal,
      };
    }
    closeWithTaxCents(
      outLines,
      lines.map((_, i) => (grossDiscountByLine[i] || 0) > 0),
      targetCents - actualCents(),
    );
  }

  const totalBaseDiscount = round2(
    outLines.reduce((s, l) => s + l.baseDiscount, 0),
  );
  const totalTax = round2(outLines.reduce((s, l) => s + l.taxTotal, 0));
  const totalBase = round2(outLines.reduce((s, l) => s + l.base, 0));
  return { lines: outLines, totalBaseDiscount, totalTax, totalBase };
}

/**
 * Reparte `totalAmount` (moneda, 2 decimales) proporcional a `weights`,
 * cuadrando exacto a centavo (método del mayor residuo). Usado para
 * prorratear el monto AGREGADO de un cupón (sin desglose por línea) sobre el
 * bruto restante de cada línea tras la promoción.
 */
export function distributeAmount(
  totalAmount: number,
  weights: number[],
): number[] {
  const cents = Math.round((totalAmount + Number.EPSILON) * 100);
  return distributeCents(cents, weights).map((c) => round2(c / 100));
}

/**
 * Desglose del descuento BRUTO de una venta para repartirlo por línea.
 *
 * - `promotionByLine`: descuento promocional bruto que el motor ya calculó
 *   para cada línea (`PromotionQuoteResult.items[].promotion_discount`),
 *   alineado por índice con las líneas del caller. `null` cuando no hay un
 *   mapeo confiable o cuando todas las promociones aplicadas son de alcance
 *   ORDEN: en ese caso se conserva el reparto histórico por bruto.
 * - `couponTotal`: monto agregado del cupón.
 * - `couponByLine`: lo que el cupón descuenta en cada línea, alineado por
 *   índice con las del caller. Ausente o `null` (todos los cupones de hoy) = el
 *   cupón se reparte por el bruto que queda, como siempre.
 */
export interface GrossDiscountSplit {
  promotionTotal: number;
  promotionByLine: ReadonlyArray<number> | null;
  couponTotal: number;
  couponByLine?: ReadonlyArray<number> | null;
}

/** Montos por línea alineados con las líneas del caller; `null` si no sirven. */
function alignedByLine(
  byLine: ReadonlyArray<number> | null | undefined,
  lineCount: number,
): ReadonlyArray<number> | null {
  return byLine && byLine.length === lineCount ? byLine : null;
}

/**
 * Parte BRUTA de las promociones que le toca a cada línea: la del motor si hay
 * desglose, o por bruto si la promoción es de toda la orden. Es el primer paso
 * de `resolveGrossDiscountByLine` y lo que se le informa a
 * `CouponsService.validate` en `promotion_discount`.
 */
export function resolveGrossPromotionByLine(
  grossByLine: ReadonlyArray<number>,
  split: Pick<GrossDiscountSplit, 'promotionTotal' | 'promotionByLine'>,
): number[] {
  const gross = grossByLine.map((g) => Math.max(0, Number(g) || 0));
  const promotionTotal = round2(Math.max(0, Number(split.promotionTotal) || 0));
  const byLine = alignedByLine(split.promotionByLine, gross.length);
  if (!byLine) {
    return promotionTotal > 0
      ? distributeAmount(promotionTotal, gross)
      : gross.map(() => 0);
  }

  const promo = gross.map((g, i) =>
    round2(Math.min(g, Math.max(0, Number(byLine[i]) || 0))),
  );
  // Cierre contra el total del motor: el tope por línea (bruto de la orden vs
  // total de línea del motor) o el redondeo pueden dejar centavos sueltos.
  const leftoverCents = Math.round(
    (promotionTotal - promo.reduce((s, v) => s + v, 0)) * 100,
  );
  if (leftoverCents > 0) {
    const extra = distributeCents(
      leftoverCents,
      gross.map((g, i) => (promo[i] > 0 ? Math.max(0, g - promo[i]) : 0)),
    );
    const placed = extra.reduce((s, v) => s + v, 0);
    // Si las líneas promocionadas ya no tienen bruto, lo que falte va a las
    // demás por su bruto remanente.
    const rest =
      placed < leftoverCents
        ? distributeCents(
            leftoverCents - placed,
            gross.map((g, i) => Math.max(0, g - promo[i] - extra[i] / 100)),
          )
        : gross.map(() => 0);
    gross.forEach((_, i) => {
      promo[i] = round2(promo[i] + (extra[i] + rest[i]) / 100);
    });
  } else if (leftoverCents < 0) {
    let excess = -leftoverCents;
    const order = promo
      .map((v, i) => ({ i, v }))
      .sort((a, b) => b.v - a.v);
    for (const { i } of order) {
      if (excess <= 0) break;
      const take = Math.min(excess, Math.round(promo[i] * 100));
      promo[i] = round2(promo[i] - take / 100);
      excess -= take;
    }
  }
  return promo;
}

/**
 * Cupón con desglose: cada línea recibe lo suyo hasta lo que le dejó la
 * promoción. Si el total trae más, se completa dentro de esas mismas líneas; a
 * las demás solo pasan centavos de redondeo (máximo 1 ¢ por línea), nunca
 * dinero del cupón: con tarifas mezcladas declararía mal el impuesto.
 */
function resolveCouponByLine(
  remaining: ReadonlyArray<number>,
  couponTotal: number,
  byLine: ReadonlyArray<number>,
): number[] {
  const toCents = (v: number) =>
    Math.round((Math.max(0, Number(v) || 0) + Number.EPSILON) * 100);
  const room = remaining.map(toCents);
  const wanted = byLine.map(toCents);
  const taken = room.map((r, i) => Math.min(r, wanted[i]));
  let left = toCents(couponTotal) - taken.reduce((a, b) => a + b, 0);

  if (left < 0) {
    const order = taken.map((v, i) => ({ i, v })).sort((a, b) => b.v - a.v);
    for (const { i } of order) {
      const cut = Math.min(-left, taken[i]);
      taken[i] -= cut;
      left += cut;
    }
  }
  const fill = (weights: number[]) => {
    const cents = Math.min(left, weights.reduce((a, b) => a + b, 0));
    distributeCents(cents, weights).forEach((c, i) => (taken[i] += c));
    left -= cents;
  };
  if (left > 0) fill(room.map((r, i) => (wanted[i] > 0 ? r - taken[i] : 0)));
  if (left > 0 && left <= room.length) fill(room.map((r, i) => r - taken[i]));
  return taken.map((c) => round2(c / 100));
}

/**
 * Reparte el descuento BRUTO de una venta entre sus líneas, en un solo orden:
 * promoción (de producto o de toda la orden) y luego cupón.
 *
 * La promoción va a las líneas a las que el motor la aplicó (F1) —nunca a una
 * fuera de alcance, que con tarifas mezcladas declararía mal el IVA—. El cupón
 * con `couponByLine` va a las suyas, hasta lo que quede en cada una; sin él se
 * reparte proporcional al bruto que le queda a cada línea.
 *
 * Sin ningún desglose por línea (null o de otro largo) el resultado es
 * EXACTAMENTE el histórico: `distributeAmount(promo + cupón, bruto)`. Así las
 * promociones de alcance orden no cambian un centavo.
 *
 * Σ resultado = `promotionTotal + couponTotal` a centavo, y ninguna línea
 * recibe más que su bruto mientras el total quepa. Con `couponByLine`, lo que
 * no quepa en las líneas del cupón no se descuenta.
 */
export function resolveGrossDiscountByLine(
  grossByLine: ReadonlyArray<number>,
  split: GrossDiscountSplit,
): number[] {
  const gross = grossByLine.map((g) => Math.max(0, Number(g) || 0));
  const promotionTotal = round2(Math.max(0, Number(split.promotionTotal) || 0));
  const couponTotal = round2(Math.max(0, Number(split.couponTotal) || 0));
  const couponByLine = hasCouponByLine(split, gross.length)
    ? split.couponByLine
    : null;
  if (!couponByLine && !alignedByLine(split.promotionByLine, gross.length)) {
    const total = round2(promotionTotal + couponTotal);
    return total > 0 ? distributeAmount(total, gross) : gross.map(() => 0);
  }

  const promo = resolveGrossPromotionByLine(gross, split);
  const remaining = gross.map((g, i) => Math.max(0, g - promo[i]));
  const coupon = couponByLine
    ? resolveCouponByLine(remaining, couponTotal, couponByLine)
    : couponTotal > 0
      ? distributeAmount(couponTotal, remaining)
      : gross.map(() => 0);
  return gross.map((_, i) => round2(promo[i] + coupon[i]));
}

export function projectOrderLineDiscountsChain(
  lines: DiscountableLine[],
  discounts: DiscountDescriptor[],
): OrderDiscountProjection {
  let current: DiscountableLine[] = lines.map((l) => ({ ...l }));
  let accumulatedBaseDiscount = 0;
  let lastProjection: OrderDiscountProjection = {
    lines: current.map((l) => ({
      base: l.base,
      baseDiscount: 0,
      taxes: l.taxRows.map((row) => ({
        rate: row.rate,
        tax_type: row.tax_type,
        tax_rate_id: row.tax_rate_id,
        tax_name: row.tax_name,
        amount: round2(l.base * (Number(row.rate) || 0)),
      })),
      taxTotal: round2(
        l.taxRows.reduce(
          (s, row) => s + round2(l.base * (Number(row.rate) || 0)),
          0,
        ),
      ),
    })),
    totalBaseDiscount: 0,
    totalTax: round2(
      current.reduce(
        (sum, l) =>
          sum +
          l.taxRows.reduce(
            (s, row) => s + round2(l.base * (Number(row.rate) || 0)),
            0,
          ),
        0,
      ),
    ),
    totalBase: round2(current.reduce((s, l) => s + l.base, 0)),
  };

  for (const discount of discounts) {
    lastProjection = projectOrderLineDiscount(current, discount);
    accumulatedBaseDiscount = round2(
      accumulatedBaseDiscount + lastProjection.totalBaseDiscount,
    );
    current = current.map((l, i) => ({
      ...l,
      base: lastProjection.lines[i].base,
    }));
  }

  return { ...lastProjection, totalBaseDiscount: accumulatedBaseDiscount };
}
