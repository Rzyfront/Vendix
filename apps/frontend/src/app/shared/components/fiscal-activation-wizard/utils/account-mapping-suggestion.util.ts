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

/**
 * A concept whose system account means something else in the store's plan and
 * has no single equivalent: it is NEVER applied, the person must choose.
 */
export interface SuggestionRequiresChoice {
  mapping_key: string;
  proposed_code: string;
  reason_text: string;
}

/** Origin sent with each saved row (backend `origin`). */
export type MappingOrigin = 'user' | 'system';

/** Text on a row of the proposal that needs the person's choice. */
export const REQUIRES_CHOICE_LABEL = 'Requiere tu elección';

export type MappingSource = 'store' | 'organization' | 'default' | string;

/**
 * r6 H2 — origin of a mapping row as far as the proposal is concerned. The
 * seed and the migration to auxiliaries leave organisation rows on exactly
 * the system code (`is_system_default`, from backend `getMappings`) without
 * the merchant having chosen it, so those rows follow the default too and
 * receive the industry account. A row on any other code keeps its origin,
 * and a row the merchant confirmed (origin 'user') is never proposed over.
 */
export function proposalSource(row: {
  source?: MappingSource | null;
  is_system_default?: boolean | null;
  origin?: MappingOrigin | null;
}): MappingSource {
  // r7 H12: an account the merchant confirmed (origin 'user') is never
  // replaced by the proposal, even when it is the system code (413505 kept
  // on purpose by a restaurant).
  if (row.origin === 'user') {
    return row.source && row.source !== 'default' ? row.source : 'store';
  }
  if (row.is_system_default === true || row.origin === 'system') return 'default';
  return row.source ?? 'default';
}

export function suggestionPatch(
  items: ReadonlyArray<SuggestionItem>,
  current: Readonly<Record<string, number | string | null | undefined>>,
  sources: Readonly<Record<string, MappingSource | undefined>>,
  unusable: Readonly<Record<string, number>>,
  requiresChoice: ReadonlyArray<Pick<SuggestionRequiresChoice, 'mapping_key'>> = [],
): Record<string, number> {
  const patch: Record<string, number> = {};
  const skipped = new Set(requiresChoice.map((r) => r.mapping_key));
  for (const item of items) {
    const key = item.mapping_key;
    // Defensive: a concept that requires the person's choice is never applied.
    if (skipped.has(key)) continue;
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

/**
 * B9 — «Continuar» saves ONLY the rows that changed versus what the server
 * returned, each with its origin: `system` when the account came from the
 * proposal and was not edited afterwards, `user` otherwise.
 */
export function changedMappingRows(
  current: Readonly<Record<string, number | string | null | undefined>>,
  loaded: Readonly<Record<string, number | string | null | undefined>>,
  appliedFromProposal: Readonly<Record<string, number>>,
): Array<{ mapping_key: string; account_id: number; origin: MappingOrigin }> {
  const rows: Array<{ mapping_key: string; account_id: number; origin: MappingOrigin }> = [];
  for (const [mapping_key, value] of Object.entries(current)) {
    if (value === null || value === undefined || value === '') continue;
    const account_id = Number(value);
    const before = loaded[mapping_key];
    if (before != null && before !== '' && Number(before) === account_id) continue;
    rows.push({
      mapping_key,
      account_id,
      origin: appliedFromProposal[mapping_key] === account_id ? 'system' : 'user',
    });
  }
  return rows;
}

/**
 * r5 H1 — «Continuar» without changes. The step is complete when the backend
 * says so (`prefill.accounting_mappings.complete`: rows saved, or every
 * concept resolves to a real account of the plan, since the system defaults
 * live in code and are not seeded), never by counting rows here.
 * - inherited store view: it cannot save, so it only advances when complete;
 * - own view: it advances, and says which entries still go to the suspense
 *   account instead of claiming the step is configured.
 */
export type MappingsConfirmation =
  | { kind: 'blocked'; message: string }
  | { kind: 'advance'; variant: 'info' | 'warning'; message: string };

export function mappingsStepConfirmation(input: {
  complete: boolean;
  inherited: boolean;
  suspense_count: number;
  /** `suspenseDestinationText` of the loaded rows («van a …»). */
  suspense_destination: string;
  /**
   * Scope of the person finishing the step. In the organization panel the
   * Mapeos page is read-only, so the accounts are chosen here, in the wizard.
   */
  scope?: 'organization' | 'store';
}): MappingsConfirmation {
  if (input.complete) {
    return {
      kind: 'advance',
      variant: 'info',
      message: 'Este paso ya está configurado. Avanzando al siguiente paso.',
    };
  }
  if (input.inherited) {
    return {
      kind: 'blocked',
      message:
        // r8 H12: the organization's Mapeos page is read-only; the accounts
        // are edited in the organization's fiscal setup wizard.
        'La configuración fiscal heredada todavía no tiene una cuenta válida para cada concepto. Complétala en el asistente de configuración fiscal de la organización, paso «Mapeos contables».',
    };
  }
  const count = Math.max(input.suspense_count, 1);
  if (input.scope === 'organization') {
    return {
      kind: 'advance',
      variant: 'warning',
      message: `${count} concepto(s) siguen sin cuenta válida: sus asientos ${input.suspense_destination}. Puedes elegirlas luego volviendo a este paso del asistente fiscal; Contabilidad → Mapeos solo las muestra.`,
    };
  }
  return {
    kind: 'advance',
    variant: 'warning',
    message: `${count} concepto(s) siguen sin cuenta válida: sus asientos ${input.suspense_destination}. Puedes elegirlas luego en Contabilidad → Mapeos.`,
  };
}
