/**
 * Confidence × impact rule of §3.3. Pure: the same table decides every card
 * the cascade creates, and the UI paints from `import_decisions.status` /
 * `impact`, never from a rule of its own (§14.5).
 *
 * | Confidence           | Low impact                         | High impact |
 * |----------------------|------------------------------------|-------------|
 * | ≥ 0,5                | `resolved` (`chosen_by=suggested`) | `open`      |
 * | < 0,5, uncertain, —  | `open` («no reconocido»)           | `open`      |
 * | `null` (chat)        | `resolved` if it matches the deterministic signal, else `open` | `open` |
 */
import { CLASSIFIER_DEFAULTS } from '../../contracts/import-decisions';
import type { ImportDecisionImpact } from '../../contracts/imports-contract';

export interface DecisionRuleInput {
  /** `null` = the decider reports none (chat adapter). */
  confidence: number | null;
  impact: ImportDecisionImpact;
  /** There is a suggestion at all (`uncertain` / missing = no). */
  suggested: boolean;
  /** The suggestion equals the deterministic signal (R / mapper). */
  matchesDeterministic?: boolean;
  /** Below this confidence the card is «no reconocido» (metadata override). */
  unrecognizedBelow?: number;
}

export function decisionStatus(input: DecisionRuleInput): 'open' | 'resolved' {
  if (input.impact === 'high') return 'open';
  if (!input.suggested) return 'open';
  if (input.confidence === null) return input.matchesDeterministic ? 'resolved' : 'open';
  const floor = input.unrecognizedBelow ?? CLASSIFIER_DEFAULTS.unrecognizedBelowConfidence;
  return input.confidence >= floor ? 'resolved' : 'open';
}
