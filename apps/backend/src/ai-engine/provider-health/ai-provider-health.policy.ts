import type { ProviderProbe } from './ai-provider-probe';
import {
  isRefusalOver,
  type ProviderRefusal,
  type ProviderSignals,
} from './ai-provider-signals.service';

/** At most one problem of each family is open per provider. */
export type LinkProblem =
  | 'rejected'
  | 'unreachable'
  | 'expires_1d'
  | 'expires_7d';
export type BalanceProblem = 'no_balance' | 'low_balance_1d' | 'low_balance_7d';
export type ProviderProblem = LinkProblem | BalanceProblem;

/** Most urgent first. A less urgent problem gives way to a more urgent one. */
export const LINK_PROBLEMS: readonly LinkProblem[] = [
  'rejected',
  'unreachable',
  'expires_1d',
  'expires_7d',
];
export const BALANCE_PROBLEMS: readonly BalanceProblem[] = [
  'no_balance',
  'low_balance_1d',
  'low_balance_7d',
];

const DAY_MS = 24 * 60 * 60 * 1000;
/** Failed checks in a row (one every 5 min) before saying it does not answer. */
export const UNREACHABLE_CHECKS = 3;
/** Refusals that outlive a good check for this long win over the check. */
export const PERSISTENT_REFUSAL_MS = 5 * 60_000;

export interface ProviderEvidence {
  now: number;
  probe: ProviderProbe;
  unreachable_streak: number;
  signals: ProviderSignals[];
  previous_link: LinkProblem | null;
  previous_balance: BalanceProblem | null;
}

function standingRefusal(
  { signals, now }: ProviderEvidence,
  code: string,
): ProviderRefusal | null {
  const standing = signals
    .filter(
      ({ refusal, success_at }) =>
        refusal?.code === code && !isRefusalOver(refusal, success_at, now),
    )
    .map(({ refusal }) => refusal as ProviderRefusal);
  if (standing.length === 0) return null;
  return {
    code,
    first_at: Math.min(...standing.map((r) => r.first_at)),
    at: Math.max(...standing.map((r) => r.at)),
  };
}

const persists = (refusal: ProviderRefusal) =>
  refusal.at - refusal.first_at >= PERSISTENT_REFUSAL_MS;

/** The connection: does it answer, does it take the key, when does it expire. */
export function evaluateLink(evidence: ProviderEvidence): LinkProblem | null {
  const { probe, now, previous_link: previous } = evidence;
  if (probe.kind === 'rejected' || probe.kind === 'missing_key')
    return 'rejected';
  const refusal = standingRefusal(evidence, 'credentials_rejected');
  if (probe.kind === 'ok') {
    if (probe.expires_at !== null && probe.expires_at <= now) return 'rejected';
    // The provider vouches for the key: one stray refusal is not an outage.
    if (refusal && persists(refusal)) return 'rejected';
    if (probe.expires_at === null) return null;
    const left = probe.expires_at - now;
    if (left <= DAY_MS) return 'expires_1d';
    return left <= 7 * DAY_MS ? 'expires_7d' : null;
  }
  if (refusal) return 'rejected';
  if (probe.kind === 'unsupported') return null;
  // No answer proves nothing about the key: a refused one stays refused. An
  // expiry on its way gives way: not answering is already a failure today.
  if (previous === 'rejected') return previous;
  return evidence.unreachable_streak >= UNREACHABLE_CHECKS
    ? 'unreachable'
    : previous;
}

/** The balance: is there any, and for how many days at the current pace. */
export function evaluateBalance(
  evidence: ProviderEvidence,
): BalanceProblem | null {
  const { probe, previous_balance: previous } = evidence;
  const refusal = standingRefusal(evidence, 'credits_exhausted');
  if (probe.kind !== 'ok') return refusal ? 'no_balance' : previousIfUnknown();
  if (probe.balance !== null && probe.balance <= 0) return 'no_balance';
  // With a known balance, one refusal may just be a request too big for it.
  if (refusal && (probe.balance === null || persists(refusal)))
    return 'no_balance';
  if (probe.days_left === null) return null;
  // A margin to close, so a figure moving around the limit does not flap.
  const wasOne = previous === 'low_balance_1d';
  const wasLow = wasOne || previous === 'low_balance_7d';
  if (probe.days_left <= (wasOne ? 1.5 : 1)) return 'low_balance_1d';
  return probe.days_left <= (wasLow ? 8 : 7) ? 'low_balance_7d' : null;

  function previousIfUnknown(): BalanceProblem | null {
    return probe.kind === 'unsupported' ? null : previous;
  }
}
