import type { Prisma } from '@prisma/client';
import { order_state_enum, payments_state_enum } from '@prisma/client';
import { SETTLED_PAYMENT_STATES } from '../order-flow/order-cancellation-policy.util';
import {
  getUnpaidBalanceForFinish,
  OrderActionSnapshot,
} from '../order-flow/order-action-policy.util';

/**
 * QUI-1314 — «Sin pagar»: órdenes con saldo por cobrar (sin pagar del todo o
 * pagadas en parte). Misma definición que las pendientes por saldo del cierre
 * de caja (QUI-920, `sessions.service.ts`):
 *  - las anuladas (`cancelled`/`refunded`) nunca deben nada;
 *  - `remaining_balance > 0` (abonos parciales, crédito, contraentrega), o
 *  - total > 0 sin ningún pago saldado y que no sea venta a crédito: las
 *    órdenes POS/mesa nacen con `remaining_balance = 0` (default del esquema)
 *    aunque nadie las haya cobrado, así que mirar solo la columna las perdería.
 * Un total de $0 (cupón del 100 %) no debe nada.
 */
export const PENDING_BALANCE_VOID_STATES: ReadonlyArray<order_state_enum> = [
  order_state_enum.cancelled,
  order_state_enum.refunded,
];

/** Filtro `where` de órdenes con saldo por cobrar (se suma al auto-scope de tienda). */
export function pendingBalanceOrderWhere(): Prisma.ordersWhereInput {
  return {
    state: { notIn: [...PENDING_BALANCE_VOID_STATES] },
    OR: [
      { remaining_balance: { gt: 0 } },
      {
        grand_total: { gt: 0 },
        OR: [{ payment_form: { not: '2' } }, { payment_form: null }],
        payments: {
          none: { state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] } },
        },
      },
    ],
  };
}

/**
 * QUI-1371 — saldo por cobrar tal como lo muestra el detalle de la orden:
 *  - anulada: 0, aunque la contraentrega conserve su `remaining_balance`;
 *  - venta a crédito: `remaining_balance`, que es la cuenta por cobrar;
 *  - el resto: `getUnpaidBalanceForFinish`. Sin pagos saldados debe el total
 *    actual, no la columna: nace en 0 en POS y no sigue al total cuando se
 *    cambian los productos.
 * La orden debe traer `payments` y `refunds`.
 */
export function orderBalanceDue(
  order: { state: string } & Parameters<typeof getUnpaidBalanceForFinish>[0],
): number {
  if (PENDING_BALANCE_VOID_STATES.includes(order.state as order_state_enum)) return 0;
  const balance =
    order.payment_form === '2'
      ? Number(order.remaining_balance ?? 0)
      : getUnpaidBalanceForFinish(order);
  return Math.round(balance * 100) / 100;
}

/**
 * Saldo por cobrar de una orden, en pesos. Mismo cálculo que el saldo de las
 * pendientes de caja: 0 si está anulada; si no, el mayor entre
 * `remaining_balance` y el saldo que bloquea «Finalizar»
 * (`getUnpaidBalanceForFinish`).
 */
export function computeOrderPendingBalance(
  order: { state: string } & Pick<
    OrderActionSnapshot,
    'grand_total' | 'remaining_balance' | 'payment_form' | 'payments'
  >,
): number {
  if (PENDING_BALANCE_VOID_STATES.includes(order.state as order_state_enum)) return 0;
  const balance = Math.max(
    Number(order.remaining_balance ?? 0),
    getUnpaidBalanceForFinish(order),
  );
  return Math.round(balance * 100) / 100;
}
