/**
 * C3 / H4 — which accounts «Aplicar propuesta» may write in the fiscal
 * wizard. The industry proposal lists every mapping key, but applying it must
 * never overwrite what the merchant customised. A key is proposed only when:
 *
 *   - it still follows the system default (`source === 'default'`) and the
 *     industry proposes another account (`differs_from_default`), or
 *   - its current account cannot take entries (grouping, inactive, missing):
 *     the proposal is then the fix, whoever chose that account;
 *
 * and the proposed account differs from the value the form holds right now,
 * so an already applied (or saved) proposal is not offered again.
 */
export interface SuggestionItem {
  mapping_key: string;
  account_id: number;
  differs_from_default: boolean;
}

export type MappingSource = 'store' | 'organization' | 'default' | string;

export function suggestionPatch(
  items: ReadonlyArray<SuggestionItem>,
  current: Readonly<Record<string, number | string | null | undefined>>,
  sources: Readonly<Record<string, MappingSource | undefined>>,
  unusable: Readonly<Record<string, number>>,
): Record<string, number> {
  const patch: Record<string, number> = {};
  for (const item of items) {
    const key = item.mapping_key;
    const value = current[key];
    if (value != null && value !== '' && Number(value) === item.account_id) {
      continue;
    }
    const brokenNow =
      unusable[key] !== undefined && Number(value) === unusable[key];
    const followsDefault = (sources[key] ?? 'default') === 'default';
    if (brokenNow || (followsDefault && item.differs_from_default)) {
      patch[key] = item.account_id;
    }
  }
  return patch;
}
