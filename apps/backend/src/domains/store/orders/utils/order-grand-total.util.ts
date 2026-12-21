import type { Prisma } from '@prisma/client';
import { roundMoney } from '../../products/services/price-unit.util';

/**
 * Paso 5 (B1+B2) — total de cabecera único (invariante I-6):
 * `grand_total = max(0, subtotal + tax − descuento + envío + propina)`.
 *
 * Fuente única: `OrdersService.computeOrderGrandTotal` delega aquí y la
 * asignación de mesa desde el detalle de la orden (quita el envío) lo usa
 * para no reinventar la fórmula. Sin propina el término es 0.
 */
export function computeOrderGrandTotal(args: {
  subtotal: number;
  tax: number;
  discount: number;
  shipping: number;
  tip?: number | string | Prisma.Decimal | null;
}): number {
  const tip = Number(args.tip ?? 0);
  return Math.max(
    0,
    roundMoney(
      Number(args.subtotal) +
        Number(args.tax) -
        Number(args.discount) +
        Number(args.shipping) +
        (Number.isFinite(tip) ? tip : 0),
    ),
  );
}
