import type {
  ScheduledOrderCancellationMode,
  ScheduledOrderCancellationPolicy,
} from '../../../settings/interfaces/store-settings.interface';

/** QUI-1015 — pure money helpers of the scheduled-order retention. All money is integer cents. */

export const REFUND_ALL_POLICY: ScheduledOrderCancellationPolicy = {
  mode: 'refund_all',
  percent: null,
  fixed_amount: null,
  tax_category_id: null,
  refund_destination: 'original_payment',
  retain_within_hours: null,
  show_on_ticket: false,
  show_online: false,
  customer_notice: null,
};

const MODES: ReadonlySet<string> = new Set<ScheduledOrderCancellationMode>([
  'refund_all',
  'retain_percent',
  'retain_fixed',
  'retain_all',
]);

export const toCents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

/**
 * Policy of a `scheduled_orders` settings section. A section saved before
 * QUI-1015 (or one with an unknown mode) reads `refund_all`: today's behavior.
 */
export function readCancellationPolicy(
  section: { cancellation_policy?: Partial<ScheduledOrderCancellationPolicy> | null } | null | undefined,
): ScheduledOrderCancellationPolicy {
  const raw = section?.cancellation_policy;
  if (!raw || typeof raw.mode !== 'string' || !MODES.has(raw.mode)) return { ...REFUND_ALL_POLICY };
  const hours = Number(raw.retain_within_hours);
  return {
    mode: raw.mode,
    percent: raw.percent ?? null,
    fixed_amount: raw.fixed_amount ?? null,
    tax_category_id: raw.tax_category_id ?? null,
    refund_destination: raw.refund_destination === 'store_credit' ? 'store_credit' : 'original_payment',
    retain_within_hours: Number.isInteger(hours) && hours > 0 ? hours : null,
    show_on_ticket: raw.show_on_ticket === true,
    show_online: raw.show_online === true,
    customer_notice:
      typeof raw.customer_notice === 'string' && raw.customer_notice.trim() ? raw.customer_notice.trim() : null,
  };
}

/** Whether the policy changes anything for the customer (retains or keeps store credit). */
export function policyIsActive(policy: ScheduledOrderCancellationPolicy): boolean {
  return policy.mode !== 'refund_all' || policy.refund_destination === 'store_credit';
}

/**
 * Time rule: with `retain_within_hours` the retention applies only when the
 * cancellation happens less than that many hours before the scheduled start,
 * after it, or when the order is marked no show. Without it, always.
 */
export function isWithinRetentionWindow(
  policy: Pick<ScheduledOrderCancellationPolicy, 'retain_within_hours'>,
  schedule: { scheduled_start: Date | string | null; status?: string | null } | null,
  now: Date = new Date(),
): boolean {
  const hours = policy.retain_within_hours ?? null;
  if (hours === null) return true;
  if (schedule?.status === 'no_show') return true;
  if (!schedule?.scheduled_start) return true;
  const start = new Date(schedule.scheduled_start).getTime();
  if (Number.isNaN(start)) return true;
  return start - now.getTime() < hours * 3_600_000;
}

const pesos = (value: number): string =>
  `$${new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(value)}`;

/**
 * Customer-facing text of the policy (ticket and online store). The store's
 * own `customer_notice` wins; otherwise it is generated from the rules.
 * `null` when the policy changes nothing for the customer.
 */
export function describeCancellationPolicy(policy: ScheduledOrderCancellationPolicy): string | null {
  if (policy.customer_notice) return policy.customer_notice;
  if (!policyIsActive(policy)) return null;
  let retained: string | null = null;
  switch (policy.mode) {
    case 'retain_percent':
      retained = policy.percent ? `se retiene el ${policy.percent} % del anticipo como gastos de reserva` : null;
      break;
    case 'retain_fixed':
      retained = policy.fixed_amount
        ? `se retienen ${pesos(Number(policy.fixed_amount))} del anticipo como gastos de reserva`
        : null;
      break;
    case 'retain_all':
      retained = 'se retiene el anticipo completo como gastos de reserva';
      break;
  }
  const credit = policy.refund_destination === 'store_credit';
  if (!retained) {
    return credit
      ? 'Política de cancelación: si cancelas, el anticipo queda como saldo a favor para tu próxima compra.'
      : null;
  }
  const rest = credit ? 'el resto queda como saldo a favor para tu próxima compra' : 'el resto se devuelve';
  const when = policy.retain_within_hours
    ? `si cancelas con menos de ${policy.retain_within_hours} horas de anticipación o no recoges el pedido`
    : 'si cancelas o no recoges el pedido';
  const otherwise = policy.retain_within_hours
    ? credit
      ? ' Con más anticipación, el anticipo completo queda como saldo a favor.'
      : ' Con más anticipación, se devuelve el anticipo completo.'
    : '';
  return `Política de cancelación: ${when}, ${retained}; ${rest}.${otherwise}`;
}

export function computeSuggestedRetentionCents(
  policy: Pick<ScheduledOrderCancellationPolicy, 'mode' | 'percent' | 'fixed_amount'>,
  retainableCents: number,
): number {
  const base = Math.max(0, Math.trunc(retainableCents));
  switch (policy.mode) {
    case 'retain_all':
      return base;
    case 'retain_percent':
      if (policy.percent === null || policy.percent === undefined) return 0;
      return Math.min(base, Math.max(0, Math.round((base * Number(policy.percent)) / 100)));
    case 'retain_fixed':
      if (policy.fixed_amount === null || policy.fixed_amount === undefined) return 0;
      return Math.min(base, Math.max(0, toCents(policy.fixed_amount)));
    default:
      return 0;
  }
}

export interface RetentionLeg {
  payment_id: number;
  cents: number;
}

/** Assigns the retained cents to the legs in ascending payment id; each portion is at most its leg. */
export function allocateRetentionToLegs(retainedCents: number, legs: RetentionLeg[]): RetentionLeg[] {
  let left = Math.max(0, Math.trunc(retainedCents));
  const portions: RetentionLeg[] = [];
  for (const leg of [...legs].sort((a, b) => a.payment_id - b.payment_id)) {
    if (left <= 0) break;
    const cents = Math.min(left, Math.max(0, leg.cents));
    if (cents > 0) portions.push({ payment_id: leg.payment_id, cents });
    left -= cents;
  }
  return portions;
}
