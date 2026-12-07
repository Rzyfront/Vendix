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
  return {
    mode: raw.mode,
    percent: raw.percent ?? null,
    fixed_amount: raw.fixed_amount ?? null,
    tax_category_id: raw.tax_category_id ?? null,
  };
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
