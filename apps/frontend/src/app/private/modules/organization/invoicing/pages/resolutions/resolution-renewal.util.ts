import type { OrgResolutionRow } from '../../services/org-invoicing.service';

/**
 * QUI-1141 · Renewal of a resolution assigned to establishments.
 *
 * When the organization registers the new DIAN resolution (the prefix is
 * always new: it is unique per fiscal entity), the form proposes the stores
 * of the resolution it replaces so they do not end up without numbering.
 * Pure helpers so the proposal is the same everywhere and testable.
 */

/** Days before `valid_to` from which a resolution is considered expiring. */
export const RENEWAL_EXPIRING_DAYS = 30;
/** Remaining share of the range from which a resolution is considered almost used up. */
export const RENEWAL_LOW_RANGE_RATIO = 0.1;

export type RenewalState = 'inactive' | 'expired' | 'exhausted' | 'expiring' | 'low_range' | 'current';

export const RENEWAL_STATE_LABELS: Record<RenewalState, string> = {
  inactive: 'inactiva',
  expired: 'vencida',
  exhausted: 'agotada',
  expiring: 'por vencer',
  low_range: 'casi agotada',
  current: 'vigente',
};

export function renewalState(row: OrgResolutionRow, now: Date): RenewalState {
  if (!row.is_active) return 'inactive';
  const validTo = row.valid_to ? new Date(row.valid_to) : null;
  if (validTo && validTo.getTime() < now.getTime()) return 'expired';
  const from = Number(row.range_from);
  const to = Number(row.range_to);
  const current = Number(row.current_number);
  if (current >= to) return 'exhausted';
  if (validTo) {
    const limit = new Date(now);
    limit.setDate(limit.getDate() + RENEWAL_EXPIRING_DAYS);
    if (validTo.getTime() <= limit.getTime()) return 'expiring';
  }
  const size = to - from + 1;
  if (size > 0 && (to - current) / size <= RENEWAL_LOW_RANGE_RATIO) return 'low_range';
  return 'current';
}

export function needsRenewal(row: OrgResolutionRow, now: Date): boolean {
  return renewalState(row, now) !== 'current';
}

/**
 * Resolutions of the same document type that a new one can replace: not
 * archived and with stores assigned. The ones that need renewal come first,
 * the most recent `valid_to` first: with history (an old expired one and the
 * newer one that replaced it) the one being renewed now is the newest, and it
 * carries the current set of stores.
 */
export function renewalCandidates(
  rows: readonly OrgResolutionRow[],
  documentType: string,
  now: Date,
): OrgResolutionRow[] {
  const time = (row: OrgResolutionRow) =>
    row.valid_to ? new Date(row.valid_to).getTime() : Number.MAX_SAFE_INTEGER;
  return rows
    .filter(
      (row) =>
        !row.archived_at &&
        (row.document_type ?? 'sales_invoice') === documentType &&
        (row.establishment_store_ids ?? []).length > 0,
    )
    .sort((a, b) => {
      const renewA = needsRenewal(a, now) ? 0 : 1;
      const renewB = needsRenewal(b, now) ? 0 : 1;
      return renewA - renewB || time(b) - time(a) || b.id - a.id;
    });
}

/**
 * The resolution the new one most likely replaces: the first candidate that
 * needs renewal (expired, used up, inactive or about to) and still leaves at
 * least one of its stores without another healthy resolution of the same
 * type. A current one without a renewal signal is never proposed on its own:
 * the new resolution may be for another store, and assigning a second
 * numbering to a store that invoices fine is a fiscal mistake. For the same
 * reason an old one already renewed (all its stores covered by a newer,
 * healthy one) is not proposed either. `null` = the user picks it, if any.
 */
export function suggestedPredecessor(
  rows: readonly OrgResolutionRow[],
  documentType: string,
  now: Date,
): OrgResolutionRow | null {
  const coveredStores = new Set<number>();
  for (const row of rows) {
    if (
      !row.archived_at &&
      (row.document_type ?? 'sales_invoice') === documentType &&
      renewalState(row, now) === 'current'
    ) {
      for (const storeId of row.establishment_store_ids ?? []) coveredStores.add(storeId);
    }
  }
  return (
    renewalCandidates(rows, documentType, now).find(
      (row) =>
        needsRenewal(row, now) &&
        (row.establishment_store_ids ?? []).some((storeId) => !coveredStores.has(storeId)),
    ) ?? null
  );
}

/** Option label: prefix, number, stores and state, never ids. */
export function renewalOptionLabel(row: OrgResolutionRow, now: Date): string {
  const stores = (row.establishments ?? []).map((e) => e.store_name).filter(Boolean);
  const parts = [`${row.prefix} · ${row.resolution_number}`.trim()];
  if (stores.length > 0) parts.push(stores.join(', '));
  parts.push(RENEWAL_STATE_LABELS[renewalState(row, now)]);
  return parts.join(' — ');
}
