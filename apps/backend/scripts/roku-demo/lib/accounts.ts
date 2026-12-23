/**
 * Account codes of the demo come from the system defaults, never from
 * literals: each stage names the mapping key (or the retefuente
 * `applies_to`) and the seeder-owned default resolves the code.
 */
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  RETEFUENTE_ACCOUNT_BY_APPLIES_TO,
} from '../../../src/common/services/data/default-account-mappings.data';

export function accountCodeByKey(mapping_key: string): string {
  const entry = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
  if (!entry) throw new Error(`roku-demo: unknown mapping key ${mapping_key}`);
  return entry.code;
}

export function retefuenteAccountCode(
  applies_to: keyof typeof RETEFUENTE_ACCOUNT_BY_APPLIES_TO,
): string {
  return RETEFUENTE_ACCOUNT_BY_APPLIES_TO[applies_to];
}
