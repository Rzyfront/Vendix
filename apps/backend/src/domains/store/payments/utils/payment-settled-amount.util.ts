/**
 * QUI-576 — Monto que un pago SALDÓ de la orden.
 *
 * Un cobro POS de contado a un cliente agente retenedor recauda el NETO
 * (`payments.amount`) y la retención sufrida que el cliente practicó salda el
 * resto de su porción (`payments.withheld_amount`). Todo cálculo de "cuánto
 * está pagado" de una orden (saldo pendiente, ¿se puede cobrar otra vez?,
 * reparto de la venta entre pagos, analítica en base caja) usa
 * `amount + withheld_amount`. Los movimientos de caja y el recaudo por medio de
 * pago siguen usando `amount`: ese es el dinero que entró.
 *
 * Si la fila no trae la columna (select sin `withheld_amount`), cae a la copia
 * histórica en `gateway_response.metadata.withholding_amount`. Sin retención
 * devuelve `amount` intacto.
 */
import { Prisma } from '@prisma/client';

type MoneyLike = Prisma.Decimal | number | string | null | undefined;

export interface SettledPaymentRow {
  amount?: MoneyLike;
  withheld_amount?: MoneyLike;
  gateway_response?: unknown;
}

function toFiniteDecimal(value: unknown): Prisma.Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const decimal = new Prisma.Decimal(value as Prisma.Decimal.Value);
    return decimal.isFinite() ? decimal : null;
  } catch {
    return null;
  }
}

/** Retención sufrida que saldó este pago (0 si no hay o no es válida). */
export function paymentWithheldDecimal(row: SettledPaymentRow): Prisma.Decimal {
  const column = toFiniteDecimal(row?.withheld_amount);
  if (column !== null) {
    return column.gt(0) ? column : new Prisma.Decimal(0);
  }
  const metadata = (
    row?.gateway_response as
      | { metadata?: { withholding_amount?: unknown } }
      | null
      | undefined
  )?.metadata;
  const legacy = toFiniteDecimal(metadata?.withholding_amount);
  return legacy !== null && legacy.gt(0) ? legacy : new Prisma.Decimal(0);
}

/** `amount + withheld_amount`, exacto en Decimal. */
export function settledPaymentDecimal(row: SettledPaymentRow): Prisma.Decimal {
  const amount = toFiniteDecimal(row?.amount) ?? new Prisma.Decimal(0);
  return amount.plus(paymentWithheldDecimal(row)).toDecimalPlaces(2);
}

/** `amount + withheld_amount` como número (redondeado al centavo). */
export function settledPaymentAmount(row: SettledPaymentRow): number {
  return settledPaymentDecimal(row).toNumber();
}
