/**
 * What the cascade's outcome means for `can_confirm` (§3.3, §4
 * `import_decisions`). Pure. The run view (u2-04) adds the staging side
 * (row errors, `ai_review_ack`, failed pages); this is the classification
 * side, and it is the same rule u2-04 must apply over `import_decisions`:
 *
 * - `deferred` and `unsupported` tables are ignored (SP4, §3.3);
 * - an `open` high-impact decision (stock, accounting) blocks the run;
 * - an `open` low-impact decision leaves its table out of `can_confirm`;
 * - a table counts only with a target and a movement;
 * - the run can confirm when nothing blocks and at least one table counts.
 */
import type { CascadeTableResult } from './cascade.types';

/** Tables that would load today, by the classification alone. */
export function cascadeConfirmableTables(
  tables: readonly CascadeTableResult[],
): CascadeTableResult[] {
  return tables.filter(
    (t) =>
      t.status === 'classified' &&
      !!t.target.key &&
      !!t.movement.kind &&
      !t.decisions.some((d) => d.status === 'open'),
  );
}

export function cascadeCanConfirm(tables: readonly CascadeTableResult[]): boolean {
  const blocked = tables.some(
    (t) => t.status === 'classified' && t.decisions.some((d) => d.status === 'open' && d.impact === 'high'),
  );
  return !blocked && cascadeConfirmableTables(tables).length > 0;
}

/** Open decisions of the run (the «N decisiones» counter counts only these). */
export function cascadeOpenDecisions(tables: readonly CascadeTableResult[]): number {
  return tables.reduce(
    (n, t) => n + (t.status === 'classified' ? t.decisions.filter((d) => d.status === 'open').length : 0),
    0,
  );
}
