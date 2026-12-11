/**
 * C3 / H4 — which accounts «Aplicar propuesta» may write in the fiscal
 * wizard. The industry proposal lists every mapping key, but applying it must
 * never overwrite what the merchant customised. A key is proposed only when:
 *
 *   - it still follows the system default (`source === 'default'`, see
 *     `proposalSource`) and the industry proposes another account (`differs_from_default`), or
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

/**
 * r6 H2 — origin of a mapping row as far as the proposal is concerned. The
 * seed and the migration to auxiliaries leave organisation rows on exactly
 * the system code (`is_system_default`, from backend `getMappings`) without
 * the merchant having chosen it, so those rows follow the default too and
 * receive the industry account. A row on any other code keeps its origin.
 */
export function proposalSource(row: {
  source?: MappingSource | null;
  is_system_default?: boolean | null;
}): MappingSource {
  if (row.is_system_default === true) return 'default';
  return row.source ?? 'default';
}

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

/** Notice shown when the industry proposal could not be loaded (r8 H4). */
export const SUGGESTION_LOAD_FAILED_NOTICE =
  'No se pudo cargar la propuesta de cuentas para tu tipo de negocio. Puedes revisar y elegir las cuentas a mano.';

/**
 * r8 H4 — the proposal is a help, never a blocker, but a failure must not be
 * silent: a payload without `items` (request failed or malformed) becomes an
 * empty proposal that only carries a notice.
 */
export function suggestionFromPayload<T extends { items: unknown[] }>(
  payload: unknown,
): T | { industry: string; industry_label: string; notice: string; items: [] } {
  const body = (payload as { data?: unknown } | null)?.data ?? payload;
  if (Array.isArray((body as { items?: unknown } | null)?.items)) return body as T;
  return {
    industry: '',
    industry_label: '',
    notice: SUGGESTION_LOAD_FAILED_NOTICE,
    items: [],
  };
}
