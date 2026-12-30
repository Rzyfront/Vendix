import type { LoyaltySaleFacts, LoyaltySaleLine } from './loyalty-rules.types';

/** Centavos que separa el redondeo del impuesto por línea: no cuestan un sello. */
export const ROUNDING = 0.05;

const cents = (value: number): number => Math.round(value * 100);
const pesos = (value: number): number => value / 100;

/** Lo que el cliente pagó por la línea y no se le ha devuelto, en centavos. */
function keptCents(line: LoyaltySaleLine): number {
  if (line.refunded_quantity >= line.quantity) return 0;
  return Math.max(cents(line.net_amount) - cents(line.refunded_amount), 0);
}

/**
 * Base de la compra: productos después de descuentos, con impuestos y menos lo
 * devuelto. El envío y la propina no llegan aquí: no son líneas de la venta.
 */
export function qualifyingAmount(
  sale: Pick<LoyaltySaleFacts, 'lines' | 'undelivered_amount'>,
): number {
  const kept = sale.lines.reduce((sum, line) => sum + keptCents(line), 0);
  return pesos(Math.max(kept - cents(sale.undelivered_amount), 0));
}

/**
 * Unidades pagadas y vigentes de los productos que dan sello. No cuentan las que
 * quedaron en $0 ni la unidad del premio. Lo que una ruta no entregó no dice de
 * qué producto era: se descuenta de estos, para no dar sellos de más.
 */
export function qualifyingUnits(
  sale: Pick<LoyaltySaleFacts, 'lines' | 'undelivered_amount'>,
): number {
  let undelivered = cents(sale.undelivered_amount);
  let total = 0;
  for (const line of sale.lines) {
    const kept = keptCents(line);
    if (!line.earns || kept <= 0) continue;
    let units = Math.max(line.quantity - line.refunded_quantity - line.reward_units, 0);
    if (undelivered > 0 && units > 0) {
      const lost = Math.min(
        units,
        Math.max(Math.ceil((undelivered - cents(ROUNDING)) / (kept / units)), 0),
      );
      undelivered = Math.max(undelivered - Math.round((kept / units) * lost), 0);
      units -= lost;
    }
    total += units;
  }
  return total;
}
