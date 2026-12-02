import { Prisma } from '@prisma/client';
import { PriceAdjustmentOp } from '../dto/product-enums';

/**
 * Ajustes RELATIVOS de la edición masiva (QUI-754).
 *
 * El frontend manda la instrucción (`{ op: 'increase_pct', value: 8 }`), nunca
 * el resultado: el cálculo vive aquí, en el backend, y lo comparten el preview y
 * el apply para que lo que se anuncia sea lo que se escribe.
 *
 * Todo el cálculo va con `Prisma.Decimal`: los precios son `Decimal` en la base
 * y un `number` en medio de un ajuste de precios descuadra centavos.
 */
// El enum vive en el módulo hoja de enums (el DTO lo importa de allí).
export { PriceAdjustmentOp };

/** Campos que admiten ajuste relativo, en el orden en que se evalúan. */
export const BULK_ADJUSTABLE_PRICE_FIELDS = [
  'base_price',
  'cost_price',
  'sale_price',
  'profit_margin',
] as const;

export type BulkAdjustablePriceField =
  (typeof BULK_ADJUSTABLE_PRICE_FIELDS)[number];

/**
 * Tope de cada columna (`schema.prisma`): precios `Decimal(12, 2)` y margen
 * `Decimal(5, 2)`. Un resultado por encima no cabe en la base: la fila se
 * marca error en vez de dejar que `update()` reviente con un error de Prisma.
 */
export const BULK_ADJUSTABLE_FIELD_MAX: Record<BulkAdjustablePriceField, string> =
  {
    base_price: '9999999999.99',
    cost_price: '9999999999.99',
    sale_price: '9999999999.99',
    profit_margin: '999.99',
  };

export interface PriceAdjustmentInstruction {
  op: PriceAdjustmentOp | `${PriceAdjustmentOp}`;
  value: number;
  /** Redondeo opcional al múltiplo más cercano (1 = unidad, 100 = centena). */
  round_to?: number;
}

export interface PriceAdjustmentResult {
  /** Valor final, ya redondeado, con 2 decimales como máximo y piso en 0. */
  next: Prisma.Decimal;
  /** `true` si el cálculo daba negativo y se cortó en 0. */
  clamped: boolean;
  /**
   * `true` si el valor antes del redondeo era > 0 y el redondeo lo dejó en 0
   * (p. ej. 40 + 10 % con redondeo a 100). La fila debe avisarlo.
   */
  roundedToZero: boolean;
  /**
   * `true` si el valor actual era > 0 y el propio ajuste (sin corte ni
   * redondeo) lo deja exactamente en 0: «Bajar 100 %» o «Bajar monto» igual al
   * valor. Mismo resultado visible que `roundedToZero`, así que la fila avisa.
   */
  zeroed: boolean;
}

type DecimalInput = Prisma.Decimal | number | string;

/**
 * Aplica una instrucción relativa sobre el valor actual.
 *
 * Orden: operación → piso en 0 → redondeo opcional al múltiplo (al más
 * cercano, el medio hacia arriba) → 2 decimales.
 */
export function applyPriceAdjustment(
  current: DecimalInput,
  instruction: PriceAdjustmentInstruction,
): PriceAdjustmentResult {
  const base = new Prisma.Decimal(current);
  const value = new Prisma.Decimal(instruction.value);
  const hundred = new Prisma.Decimal(100);

  let next: Prisma.Decimal;
  switch (instruction.op) {
    case PriceAdjustmentOp.INCREASE_PCT:
      next = base.plus(base.times(value).dividedBy(hundred));
      break;
    case PriceAdjustmentOp.DECREASE_PCT:
      next = base.minus(base.times(value).dividedBy(hundred));
      break;
    case PriceAdjustmentOp.INCREASE_AMOUNT:
      next = base.plus(value);
      break;
    case PriceAdjustmentOp.DECREASE_AMOUNT:
      next = base.minus(value);
      break;
    default:
      throw new Error(`Operación de ajuste desconocida: ${instruction.op}`);
  }

  // Piso en 0 ANTES de redondear: un negativo que el redondeo dejaría en
  // `-0` (p. ej. 10 − 50 con redondeo a 100, o 0,01 − 140 %) se reporta igual
  // como cortado, para que la fila avise.
  if (next.isNegative() && !next.isZero()) {
    return {
      next: new Prisma.Decimal(0),
      clamped: true,
      roundedToZero: false,
      zeroed: false,
    };
  }

  const beforeRounding = next;

  if (instruction.round_to !== undefined && instruction.round_to !== null) {
    const step = new Prisma.Decimal(instruction.round_to);
    if (step.greaterThan(0)) {
      next = next
        .dividedBy(step)
        .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
        .times(step);
    }
  }

  next = next.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  // `-0` de Decimal se normaliza a 0.
  const isZero = next.isZero();
  return {
    next: isZero ? new Prisma.Decimal(0) : next,
    clamped: false,
    roundedToZero: isZero && beforeRounding.greaterThan(0),
    zeroed: isZero && beforeRounding.isZero() && base.greaterThan(0),
  };
}
