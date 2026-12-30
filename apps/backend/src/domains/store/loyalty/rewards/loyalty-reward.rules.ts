/**
 * QUI-1492 — reglas del premio que no necesitan la base de datos: cuánto descuenta
 * en cada línea, qué línea fue la del premio y hasta cuándo sirve si se libera.
 */

const round = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/** Lo que falta al cambiar de precio con impuesto a base y volver. */
const ROUNDING = 0.05;

/** Días que le quedan como mínimo a un premio que se libera. */
export const RELEASED_REWARD_DAYS = 7;

/** Una línea de la venta, con sus valores CON impuesto. */
export interface RewardSaleLine {
  product_id?: number | null;
  /** Ausente = quien pregunta no lo sabe; `null` = la línea no tiene variante. */
  variant_id?: number | null;
  quantity?: number | null;
  /** Venta por peso: la línea cuenta como una sola unidad. */
  weight?: number | null;
  line_total: number;
  /** Parte de la promoción que `line_total` todavía no trae restada. */
  promotion_discount?: number | null;
}

/** El producto que regala el premio en una sede y su precio de hoy con impuesto. */
export interface RewardProduct {
  product_id: number;
  variant_id: number | null;
  final_price: number;
}

export const isRewardProduct = (
  line: { product_id?: number | null; variant_id?: number | null },
  reward: { product_id: number; variant_id: number | null },
): boolean =>
  Number(line.product_id) === reward.product_id &&
  (reward.variant_id == null || line.variant_id === undefined || line.variant_id === reward.variant_id);

/**
 * Lo que descuenta el premio en cada línea: hasta `max_units` unidades de UNA línea, la
 * que más le ahorra al cliente. Nunca más que el precio de catálogo (los adicionales se
 * pagan) ni que lo que vale esa unidad, y siempre después de su promoción.
 */
export function rewardDiscountByLine(
  lines: ReadonlyArray<RewardSaleLine>,
  reward: RewardProduct,
  max_units: number,
): number[] {
  let best: { index: number; discount: number; left: number } | null = null;
  for (const [index, line] of lines.entries()) {
    const total = Number(line.line_total) || 0;
    if (total <= 0 || !isRewardProduct(line, reward)) continue;
    const left = Math.max(0, total - (Number(line.promotion_discount) || 0));
    const quantity = Number(line.weight) > 0 ? 1 : Math.max(1, Number(line.quantity) || 1);
    const unit = total / quantity;
    const covered = unit - reward.final_price <= ROUNDING ? unit : reward.final_price;
    const units = Math.min(quantity, Math.max(1, max_units));
    const discount = Math.min(round(covered * units * (left / total)), round(left));
    if (discount <= 0) continue;
    const option = { index, discount, left: round(left - discount) };
    if (
      !best ||
      option.discount > best.discount ||
      (option.discount === best.discount && option.left < best.left)
    ) {
      best = option;
    }
  }
  return lines.map((_, index) => (index === best?.index ? best.discount : 0));
}

export interface SoldLine {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  quantity: number;
  final_unit_price?: unknown;
  unit_price?: unknown;
  total_price?: unknown;
  discount_amount?: unknown;
  cancelled_at?: Date | null;
  /** Unidades en devoluciones terminadas. */
  returned: number;
}

/** Una línea quitada antes de cobrar no fue parte de la venta. */
const wasSold = (line: SoldLine): boolean => line.cancelled_at == null || line.returned > 0;
const isBack = (line: SoldLine): boolean => line.returned >= Number(line.quantity);

/** La línea que llevó el premio: la que quedó en $0 o, si no hay, la de mayor precio. */
export function rewardedLine<T extends SoldLine>(
  lines: ReadonlyArray<T>,
  reward: { product_id: number; variant_id: number | null },
): T | null {
  const value = (line: SoldLine) => Number(line.final_unit_price ?? line.unit_price ?? 0);
  const net = (line: SoldLine) =>
    Number(line.total_price ?? 0) - Number(line.discount_amount ?? 0);
  const matches = lines.filter(
    (line) =>
      wasSold(line) &&
      isRewardProduct({ product_id: line.product_id, variant_id: line.product_variant_id }, reward),
  );
  const free = matches.find((line) => Number(line.total_price ?? 0) > 0 && net(line) <= 0.01);
  if (free) return free;
  return (
    [...matches].sort(
      (a, b) => value(b) - value(a) || a.quantity - b.quantity || a.id - b.id,
    )[0] ?? null
  );
}

/**
 * ¿Volvió lo que entregó el premio? De un producto, la línea completa donde iba; de un
 * porcentaje o un valor (también el de un producto archivado), todas las líneas. Que la orden diga `refunded` no basta:
 * devolver solo la limonada devuelve todo el dinero y la hamburguesa ya se comió.
 */
export function isRewardReturned(
  lines: ReadonlyArray<SoldLine>,
  reward: { product_id: number; variant_id: number | null } | null,
): boolean {
  const line = reward && rewardedLine(lines, reward);
  if (line) return isBack(line);
  const sold = lines.filter(wasSold);
  return sold.length > 0 && sold.every(isBack);
}

/** Al liberarse conserva su vencimiento o le queda una semana, lo que sea más tarde. */
export function releasedRewardExpiry(expires_at: Date | null, now: Date): Date | null {
  if (!expires_at) return null;
  const week = new Date(now.getTime() + RELEASED_REWARD_DAYS * 86_400_000);
  return expires_at > week ? expires_at : week;
}
