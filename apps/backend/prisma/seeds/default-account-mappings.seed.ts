import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../src/common/services/data/default-account-mappings.data';

export interface SeedDefaultAccountMappingsResult {
  organizations_processed: number;
  mappings_created: number;
  mappings_skipped: number;
}

/**
 * Default PUC account code for each mapping key, derived from the single
 * source of truth shared with AccountMappingService so the seed can never drift
 * from the code fallback. Every code is an auxiliary account (6+ digits) that
 * accepts movements; see default-account-mappings.data.ts.
 */
const MAPPING_DEFAULTS: Record<string, string> = Object.fromEntries(
  Object.entries(DEFAULT_ACCOUNT_MAPPINGS).map(([key, def]) => [key, def.code]),
);

/**
 * DEPENDENCIES: Requires organizations and chart_of_accounts to exist.
 *
 * Seeds default accounting account mappings for all organizations.
 * For each organization, resolves PUC account codes from chart_of_accounts
 * and creates org-level (store_id = null) mapping records.
 *
 * Uses findFirst + create/update instead of upsert because the composite
 * unique constraint @@unique([organization_id, store_id, mapping_key])
 * does not work reliably with NULL store_id in Prisma upsert.
 *
 * Idempotent: can run multiple times safely.
 */
export async function seedDefaultAccountMappings(
  prisma?: PrismaClient,
): Promise<SeedDefaultAccountMappingsResult> {
  const client = prisma || getPrismaClient();

  const organizations = await client.organizations.findMany({
    select: { id: true, name: true },
  });

  let organizations_processed = 0;
  let mappings_created = 0;
  let mappings_skipped = 0;

  for (const org of organizations) {
    const accounts = await client.chart_of_accounts.findMany({
      where: { organization_id: org.id },
      select: { id: true, code: true },
    });

    const account_by_code = new Map(accounts.map((a) => [a.code, a.id]));

    for (const [mapping_key, account_code] of Object.entries(
      MAPPING_DEFAULTS,
    )) {
      const account_id = account_by_code.get(account_code);

      if (!account_id) {
        console.warn(
          `  [Account Mappings] Skipping "${mapping_key}" for org "${org.name}" (id=${org.id}): ` +
            `account code "${account_code}" not found in chart_of_accounts`,
        );
        mappings_skipped++;
        continue;
      }

      // Check if mapping already exists (findFirst because store_id is NULL)
      const existing = await client.accounting_account_mappings.findFirst({
        where: {
          organization_id: org.id,
          store_id: null,
          mapping_key,
        },
      });

      if (existing) {
        // Preserve user-edited mapping — never overwrite account_id once set.
        mappings_skipped++;
        continue;
      }

      await client.accounting_account_mappings.create({
        data: {
          organization_id: org.id,
          store_id: null,
          mapping_key,
          account_id,
          is_active: true,
        },
      });
      mappings_created++;
    }

    organizations_processed++;
  }

  console.log(
    `[Account Mappings] Processed ${organizations_processed} organizations: ` +
      `${mappings_created} mappings created, ${mappings_skipped} skipped (preserved existing)`,
  );

  return { organizations_processed, mappings_created, mappings_skipped };
}
