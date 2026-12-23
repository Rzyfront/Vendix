import { readFileSync } from 'fs';
import { join } from 'path';

import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { MAPPING_EVENT_LABELS } from '../account-mappings/account-mapping.service';

/**
 * C2 (cuentas-contables): every mapping key that AutoEntryService resolves
 * must exist in DEFAULT_ACCOUNT_MAPPINGS. A key without a default resolves to
 * null (`resolveForPosting`), cannot be saved from Mapeos (ACC_MAPPING_002), and the
 * entry is dropped with SKIPPED_MISSING_MAPPING — the flow silently leaves
 * the books. This pins the literal keys of the service against the catalog.
 *
 * Mapping keys have the shape `<event>.<sub_event>.<role>` (three or more
 * dot-separated segments); two-segment literals are event/source names.
 * Keys built with template literals are out of this static check.
 */
const SERVICE_PATH = join(__dirname, 'auto-entry.service.ts');

function literalMappingKeys(source: string): string[] {
  const keys = new Set<string>();
  for (const m of source.matchAll(/'([a-z_]+(?:\.[a-z_]+){2,})'/g)) {
    keys.add(m[1]);
  }
  return [...keys].sort();
}

describe('AutoEntryService mapping keys vs DEFAULT_ACCOUNT_MAPPINGS', () => {
  const keys = literalMappingKeys(readFileSync(SERVICE_PATH, 'utf8'));

  it('finds the literal keys of the service', () => {
    expect(keys.length).toBeGreaterThan(100);
  });

  it('every literal mapping key used by auto-entry has a system default', () => {
    const missing = keys.filter((k) => !(k in DEFAULT_ACCOUNT_MAPPINGS));
    expect(missing).toEqual([]);
  });

  it('installment payments credit the receivable auxiliary 130505', () => {
    expect(
      DEFAULT_ACCOUNT_MAPPINGS['installment_payment.received.accounts_receivable'],
    ).toEqual(expect.objectContaining({ code: '130505' }));
  });

  it('every catalog key has an event label for the Mapeos screen', () => {
    const unlabeled = Object.keys(DEFAULT_ACCOUNT_MAPPINGS).filter((key) => {
      const parts = key.split('.');
      const event = parts.length > 2 ? parts.slice(0, 2).join('.') : parts[0];
      return !(event in MAPPING_EVENT_LABELS);
    });
    expect(unlabeled).toEqual([]);
  });
});
