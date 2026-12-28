import { Prisma } from '@prisma/client';

/**
 * Hospitality Suite (H3.5) — deposit arithmetic of a reservation. Pure: the
 * service reads the ledger rows (`lodging_deposits`) and decides with these.
 */

const ZERO = new Prisma.Decimal(0);

export interface DepositRow {
  kind: 'received' | 'applied' | 'retained';
  status: 'pending' | 'completed' | 'cancelled';
  amount: Prisma.Decimal | number | string;
}

export interface DepositTotals {
  received: Prisma.Decimal;
  applied: Prisma.Decimal;
  retained: Prisma.Decimal;
  /** Still held for the reservation: received - applied - retained. */
  balance: Prisma.Decimal;
}

/** Totals of the completed rows (a pending Wompi link is not money yet). */
export function depositTotals(rows: readonly DepositRow[]): DepositTotals {
  const sum = (kind: DepositRow['kind']) =>
    rows
      .filter((row) => row.kind === kind && row.status === 'completed')
      .reduce((total, row) => total.add(new Prisma.Decimal(row.amount)), ZERO);
  const received = sum('received');
  const applied = sum('applied');
  const retained = sum('retained');
  const balance = received.sub(applied).sub(retained);
  return { received, applied, retained, balance: balance.isNegative() ? ZERO : balance };
}

export interface DepositSettlement {
  penalty: Prisma.Decimal;
  /** Kept from the deposit to cover the penalty. */
  retained: Prisma.Decimal;
  /** Penalty the deposit does not cover. */
  to_collect: Prisma.Decimal;
  /** Deposit left over after the penalty: owed back to the guest. */
  to_refund: Prisma.Decimal;
}

/**
 * Cancellation or no-show: the penalty is covered by the deposit held first.
 * "Penalidad $250.000 · retenido $225.000 · por cobrar $25.000", or "por
 * devolver" when the deposit exceeds the penalty. `available` caps what can
 * really be retained (the holder's wallet may hold less than the ledger).
 */
export function settleDeposit(
  penalty: Prisma.Decimal | null,
  held: Prisma.Decimal,
  available: Prisma.Decimal = held,
): DepositSettlement {
  const due = penalty && penalty.gt(0) ? penalty : ZERO;
  const cap = Prisma.Decimal.min(held, available);
  const retained = Prisma.Decimal.max(ZERO, Prisma.Decimal.min(due, cap));
  return {
    penalty: due,
    retained,
    to_collect: due.sub(retained),
    to_refund: held.sub(retained),
  };
}

/** Spanish label of the method a deposit was received with. */
export const DEPOSIT_METHOD_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  bank_transfer: 'Transferencia',
  wompi_link: 'Link Wompi',
  addi: 'Addi',
  // QUI-1063 — the store's payment page, while the web hold waits for its payment.
  payment_request: 'Página de pago',
};

/** Spanish label of a deposit row's status; `completed` needs no label. */
export const DEPOSIT_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente de pago',
  cancelled: 'Cancelado',
};

/**
 * How a ledger row reads to staff: the method for money received, or what
 * happened to the deposit for the internal debits (`applied`/`retained`).
 */
export function depositMovementLabel(row: { kind: string; method?: string | null }): string {
  if (row.kind === 'applied') return 'Aplicado a la cuenta';
  if (row.kind === 'retained') return 'Retenido por penalidad';
  return DEPOSIT_METHOD_LABELS[row.method ?? ''] ?? 'Depósito';
}

/**
 * QUI-1063 — the order detail lists only the money actually RECEIVED as
 * "Anticipos recibidos"; `applied` (check-in) and `retained` (penalty) are
 * debits of that same money, so they go apart, labelled, and never read as a
 * second deposit. Labels come translated so the screen never shows `cash`.
 */
export function splitDepositsForOrderDetail<
  T extends { kind: string; status: string; method?: string | null },
>(rows: readonly T[]) {
  const label = (row: T) => ({
    ...row,
    method_label: depositMovementLabel(row),
    status_label: DEPOSIT_STATUS_LABELS[row.status] ?? null,
  });
  return {
    received: rows.filter((row) => row.kind === 'received').map(label),
    movements: rows.filter((row) => row.kind !== 'received').map(label),
  };
}

export interface DepositSummary {
  received: string;
  applied: string;
  retained: string;
  /** Still held for the reservation (`balance` of `depositTotals`). */
  available: string;
  /** What the order still owes once the held deposit is counted. */
  pending_balance: string;
}

/**
 * QUI-1063 — the deposit read next to the order total: received / applied /
 * retained / still available and the balance left after it. The deposit stays
 * a customer advance (2805): nothing here becomes an order payment. What was
 * already APPLIED is a real payment of the order (`LodgingFolioService.
 * applyDeposit` creates it and increments `total_paid`), so only the part
 * still available is subtracted — never the applied amount twice.
 * `pending_balance = max(0, grand_total − total_paid − available)`.
 * A cancelled or refunded order owes nothing (`grand_total` is kept only for
 * history), so its `pending_balance` is `0.00` and whatever is left of the
 * deposit is never counted against it.
 */
export function depositSummary(
  rows: readonly DepositRow[],
  order: {
    grand_total: Prisma.Decimal | number | string | null | undefined;
    total_paid: Prisma.Decimal | number | string | null | undefined;
    state?: string | null;
  },
): DepositSummary {
  const totals = depositTotals(rows);
  const closed = order.state === 'cancelled' || order.state === 'refunded';
  const pending = closed
    ? ZERO
    : new Prisma.Decimal(order.grand_total ?? 0)
        .sub(new Prisma.Decimal(order.total_paid ?? 0))
        .sub(totals.balance);
  return {
    received: totals.received.toFixed(2),
    applied: totals.applied.toFixed(2),
    retained: totals.retained.toFixed(2),
    available: totals.balance.toFixed(2),
    pending_balance: (pending.isNegative() ? ZERO : pending).toFixed(2),
  };
}

export type LodgingDepositEventType =
  | 'lodging_deposit_received'
  | 'lodging_deposit_applied'
  | 'lodging_deposit_retained';

const DEPOSIT_EVENT_TITLES: Record<DepositRow['kind'], string> = {
  received: 'Anticipo recibido',
  applied: 'Anticipo aplicado a la cuenta',
  retained: 'Anticipo retenido por penalidad',
};

/**
 * QUI-1063 — read-only history steps derived from the deposit ledger of the
 * reservation the order belongs to. Synthetic: never written to
 * `order_events`/`audit_logs`; the string `id` (`lodging-deposit-<row id>`)
 * cannot collide with the numeric ids of real rows. Only `completed` rows:
 * a pending Wompi link is not money yet (the detail card already lists it
 * as «Pendiente de pago») and a cancelled one never happened. Same shape as
 * a mapped `order_events` row so both timeline branches can carry it.
 */
export function depositTimelineEvents(
  reservationNumber: string,
  rows: readonly {
    id: number;
    kind: string;
    status: string;
    amount: Prisma.Decimal | number | string;
    method?: string | null;
    created_at: Date | string | null;
  }[],
) {
  return rows
    .filter(
      (row) =>
        row.status === 'completed' &&
        (row.kind === 'received' || row.kind === 'applied' || row.kind === 'retained'),
    )
    .map((row) => {
      const kind = row.kind as DepositRow['kind'];
      const method = row.method ?? null;
      return {
        id: `lodging-deposit-${row.id}`,
        event_type: `lodging_deposit_${kind}` as LodgingDepositEventType,
        from_state: null,
        to_state: null,
        actor: null,
        actor_source: 'system' as const,
        payment_id: null,
        order_item_id: null,
        amount: new Prisma.Decimal(row.amount).toFixed(2),
        payload: {
          reservation_number: reservationNumber,
          method,
          method_label:
            kind === 'received' ? (DEPOSIT_METHOD_LABELS[method ?? ''] ?? 'Depósito') : null,
          label: `${DEPOSIT_EVENT_TITLES[kind]} · Reserva ${reservationNumber}`,
        },
        created_at: row.created_at,
      };
    });
}
