import type { Prisma } from '@prisma/client';
import { order_state_enum, payments_state_enum } from '@prisma/client';
import { SETTLED_PAYMENT_STATES } from '../order-flow/order-cancellation-policy.util';
import {
  getUnpaidBalanceForFinish,
  OrderActionSnapshot,
} from '../order-flow/order-action-policy.util';
import {
  INTEREST_KEPT_OWED_WHERE,
  owesKeptInterest,
  type RefundInterestRow,
} from './credit-interest-return.util';

/**
 * QUI-1314 — «Sin pagar»: órdenes con saldo por cobrar (sin pagar del todo o
 * pagadas en parte). Misma definición que las pendientes por saldo del cierre
 * de caja (QUI-920, `sessions.service.ts`):
 *  - las anuladas (`cancelled`/`refunded`) no deben nada, salvo la venta a crédito
 *    devuelta en la que se decidió que el cliente siga debiendo los intereses (QUI-1398);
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
    OR: [
      {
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
      },
      {
        state: order_state_enum.refunded,
        payment_form: '2',
        remaining_balance: { gt: 0 },
        refunds: { some: INTEREST_KEPT_OWED_WHERE },
      },
    ],
  };
}

/** Saldo de una anulada: 0, o los intereses que se decidió que siga debiendo (QUI-1398). */
function voidOrderBalance(order: {
  state: string;
  remaining_balance?: OrderActionSnapshot['remaining_balance'];
  payment_form?: string | null;
  refunds?: readonly RefundInterestRow[] | null;
}): number {
  return order.state === order_state_enum.refunded && owesKeptInterest(order)
    ? Math.round(Number(order.remaining_balance ?? 0) * 100) / 100
    : 0;
}

/**
 * QUI-1371 — saldo por cobrar tal como lo muestra el detalle de la orden:
 *  - anulada: 0, aunque la contraentrega conserve su `remaining_balance`, salvo
 *    los intereses que siga debiendo (`voidOrderBalance`);
 *  - venta a crédito: `remaining_balance`, que es la cuenta por cobrar;
 *  - el resto: `getUnpaidBalanceForFinish`. Sin pagos saldados debe el total
 *    actual, no la columna: nace en 0 en POS y no sigue al total cuando se
 *    cambian los productos.
 * La orden debe traer `payments` y `refunds`.
 */
export function orderBalanceDue(
  order: { state: string } & Parameters<typeof getUnpaidBalanceForFinish>[0],
): number {
  if (PENDING_BALANCE_VOID_STATES.includes(order.state as order_state_enum)) {
    return voidOrderBalance(order);
  }
  const balance =
    order.payment_form === '2'
      ? Number(order.remaining_balance ?? 0)
      : getUnpaidBalanceForFinish(order);
  return Math.round(balance * 100) / 100;
}

/**
 * Saldo por cobrar de una orden, en pesos. Mismo cálculo que el saldo de las
 * pendientes de caja: 0 si está anulada (salvo `voidOrderBalance`); si no, el mayor entre
 * `remaining_balance` y el saldo que bloquea «Finalizar»
 * (`getUnpaidBalanceForFinish`).
 */
export function computeOrderPendingBalance(
  order: { state: string; refunds?: readonly RefundInterestRow[] | null } & Pick<
    OrderActionSnapshot,
    'grand_total' | 'remaining_balance' | 'payment_form' | 'payments'
  >,
): number {
  if (PENDING_BALANCE_VOID_STATES.includes(order.state as order_state_enum)) {
    return voidOrderBalance(order);
  }
  const balance = Math.max(
    Number(order.remaining_balance ?? 0),
    getUnpaidBalanceForFinish(order),
  );
  return Math.round(balance * 100) / 100;
}
