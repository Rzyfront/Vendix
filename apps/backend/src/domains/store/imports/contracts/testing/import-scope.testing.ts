import { IMPORT_ENABLED_SCOPE, IMPORT_EXISTING_CHOICES, type ImportEnabledScope } from '../import-decisions';
import { IMPORT_DEFERRED_KINDS, type ImportDeferredKind } from '../imports-contract';

/** What O5 leaves on: specs of code that a later phase switches on run with it. */
export const FULL_IMPORT_SCOPE: Partial<ImportEnabledScope> = {
  formats: ['xlsx', 'xls', 'csv', 'tsv', 'txt', 'ods', 'docx', 'json', 'xml', 'ofx', 'qfx', 'mt940', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'heic', 'zip'],
  max_rows: 50_000,
  existing_choices: IMPORT_EXISTING_CHOICES,
  classifier: true,
  free_text: true,
  undo: true,
};

/**
 * Runs every test of the current `describe` (or file) with another scope and
 * with `on` out of the deferred list (`'all'` empties it), and puts the real
 * one back after each test. Only specs import it.
 */
export function useImportScope(
  patch: Partial<ImportEnabledScope> = FULL_IMPORT_SCOPE,
  on: readonly ImportDeferredKind[] | 'all' = 'all',
): void {
  const scope = IMPORT_ENABLED_SCOPE as unknown as Record<string, unknown>;
  const kinds = IMPORT_DEFERRED_KINDS as Record<string, unknown>;
  let before: { scope: Record<string, unknown>; kinds: Record<string, unknown> };
  beforeEach(() => {
    before = { scope: { ...scope }, kinds: { ...kinds } };
    Object.assign(scope, patch);
    for (const key of on === 'all' ? Object.keys(kinds) : on) delete kinds[key];
  });
  afterEach(() => {
    Object.assign(scope, before.scope);
    Object.assign(kinds, before.kinds);
  });
}
