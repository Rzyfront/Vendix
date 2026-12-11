import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../src/common/services/data/default-account-mappings.data';

export interface SeedDefaultAccountMappingsResult {
  organizations_processed: number;
  mappings_created: number;
  mappings_skipped: number;
}

/**
 * D4 (odd/tasks/cuentas-contables-raiz.md) — the seed NO LONGER creates
 * mapping rows. Defaults live in code (`DEFAULT_ACCOUNT_MAPPINGS`) and are
 * validated by meaning on every use; a seeded row used to "launder" a system
 * code into a merchant choice that no check looked at again (r11 H1). Rows
 * created by earlier deploys are marked `origin = 'system'` by migration
 * `20270312090000_account_mapping_origin`.
 *
 * Kept as a no-op so the seed runners (`seed.ts`, `seed-production.ts`, run
 * on every deploy) keep their step list and report.
 */
export async function seedDefaultAccountMappings(
  prisma?: PrismaClient,
): Promise<SeedDefaultAccountMappingsResult> {
  void prisma;
  void getPrismaClient;
  console.log(
    `[Account Mappings] No rows seeded: the ${Object.keys(DEFAULT_ACCOUNT_MAPPINGS).length} ` +
      'system defaults are resolved in code and validated by meaning.',
  );
  return { organizations_processed: 0, mappings_created: 0, mappings_skipped: 0 };
}
