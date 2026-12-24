import type {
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
