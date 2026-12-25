import { IMPORT_ENABLED_SCOPE } from '../../../../../../shared/constants/import-decisions';
import type {
  ImportAiConsentView,
  ImportRunView,
  ImportSourceView,
} from '../../../../../../shared/constants/imports-contract';

/**
 * `ImportRunView` for specs (contract of u0-03). Only spec files import it;
 * it never reaches a bundle.
 */
export function importRunViewFixture(patch: Partial<ImportRunView> = {}): ImportRunView {
  return {
    public_id: 'imp_test_1',
    number: 123,
    origin: 'importer',
    status: 'uploaded',
    needs_input_reason: null,
    failure_code: null,
    available_actions: [],
    revision: 1,
    can_confirm: false,
    confirm_mode: 'load',
    close_reason: null,
    expires_at: '2026-12-17T12:00:00.000Z',
    can_extend: true,
    completed_at: null,
    undo_until: null,
    can_continue_until: null,
    detail_level: 'full',
    context_hint: null,
    actor: { name: 'Rafael', is_me: true },
    ai_plan_enabled: true,
    ai_consent: null,
    classifier_estimate: null,
    counters: { created: 0, updated: 0, skipped: 0, errors: 0, reverted: 0, blocked: 0, ai_tokens: 0 },
    eta_range: null,
    message_key: '',
    decisions_open: 0,
    sources: [],
    tables: [],
    relations: [],
    ...patch,
  };
}

export function importSourceFixture(patch: Partial<ImportSourceView> = {}): ImportSourceView {
  return {
    source_id: 1,
    file_name: 'productos_siigo.xlsx',
    format: 'sheet',
    size: 2_200_000,
    pages_total: null,
    pages_done: null,
    pages_unread: [],
    pages_failed_ai: [],
    status: 'stored',
    ...patch,
  };
}

/** `ai_consent` as the server serves it: 1.000 tokens per page, the 20 % margin and a balance with room. */
export function importConsentFixture(
  bySource: Readonly<Record<number, readonly number[]>>,
  patch: Partial<ImportAiConsentView> = {},
): ImportAiConsentView {
  const by_source = Object.entries(bySource).map(([id, pages]) => ({
    source_id: Number(id),
    pages: pages.map((n) => ({ n, mode: 'image', tokens: 1_000 })),
  }));
  const tokens = by_source.reduce((sum, source) => sum + source.pages.length * 1_000, 0);
  const tokens_with_margin = Math.ceil(tokens * 1.2);
  const available = 400_000;
  return {
    estimate: { tokens, tokens_with_margin, plan_month_percent: 1, by_source },
    available_state: 'ok',
    available,
    percent_of_available: Math.ceil((tokens_with_margin / available) * 100),
    provider_note: null,
    read_range_pages: null,
    ...patch,
  } as ImportAiConsentView;
}

/** Pages `1..n`. */
export const pagesTo = (n: number): number[] => Array.from({ length: n }, (_, index) => index + 1);

/** Turns the reading with AI on for a case, as the phase that opens it will; returns how to turn it off. */
export function openImportAiScope(): () => void {
  const scope = IMPORT_ENABLED_SCOPE as { formats: readonly string[]; classifier: boolean };
  const before = { formats: scope.formats, classifier: scope.classifier };
  Object.assign(scope, { formats: [...before.formats, 'pdf', 'jpg'], classifier: true });
  return () => void Object.assign(scope, before);
}
