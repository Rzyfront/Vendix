import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { DefaultChartOfAccountsSeederService } from '../../src/common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '../../src/common/services/fiscal-scope.service';
import type { GlobalPrismaService } from '../../src/prisma/services/global-prisma.service';
import type { StorePrismaService } from '../../src/prisma/services/store-prisma.service';

export interface SeedDefaultPucResult {
  /**
   * Accounts the seeder processed (created or already present). The service
   * never rewrites an existing account (S13), so this is an upper bound of
   * what was created.
   */
  accounts_created: number;
}

/**
 * Builds the contract §4 seeder on top of the seed's own Prisma client.
 *
 * `DefaultChartOfAccountsSeederService.seed` only needs the unscoped client
 * (`withoutScope()`) of both Prisma services and never reads the request
 * context, so a minimal `withoutScope` provider is enough. This avoids opening
 * two extra connection pools and keeps the seed on its own client.
 */
export function buildPucSeeder(
  client: PrismaClient,
): DefaultChartOfAccountsSeederService {
  const unscoped = { withoutScope: () => client };
  const fiscalScope = new FiscalScopeService(
    unscoped as unknown as StorePrismaService,
  );
  return new DefaultChartOfAccountsSeederService(
    unscoped as unknown as GlobalPrismaService,
    fiscalScope,
  );
}

/**
 * DEPENDENCIES: Requires an organization to exist.
 *
 * Seeds the Colombian PUC for an organization. It does NOT own any seeding
 * logic: contract §4 makes `DefaultChartOfAccountsSeederService.seed` the only
 * way to seed the chart (parent resolution, 2650 anti-clash rules and the
 * "never rewrite an existing account" rule live there). This function only
 * picks which accounting entities to seed and delegates, with `force: true`
 * so re-runs are idempotent (missing accounts are created, existing ones are
 * kept as they are).
 *
 * @param organization_id - The organization to seed accounts for
 * @param prisma - Optional PrismaClient instance
 * @param options.accounting_entity_ids - Restrict seeding to these entities.
 *   By default every active entity of the organization is seeded. A caller
 *   that created one entity should pass its id to avoid writing the plan for
 *   entities it never asked about.
 */
export async function seedDefaultPuc(
  organization_id: number,
  prisma?: PrismaClient,
  options?: { accounting_entity_ids?: number[] },
): Promise<SeedDefaultPucResult> {
  const client = prisma || getPrismaClient();
  const seeder = buildPucSeeder(client);

  const requested = options?.accounting_entity_ids;
  const entities = await client.accounting_entities.findMany({
    where: {
      organization_id,
      is_active: true,
      ...(requested?.length ? { id: { in: requested } } : {}),
    },
    select: { id: true, scope: true, store_id: true },
  });

  // Callers that asked for specific entities and matched none must not write
  // anywhere else.
  if (requested?.length && !entities.length) {
    return { accounts_created: 0 };
  }

  // One seeder call per distinct target. The service resolves the fiscal
  // accounting entity itself (creating the organization entity when needed).
  const targets = new Set<number | null>();
  if (!entities.length) targets.add(null);
  for (const entity of entities) {
    targets.add(entity.scope === 'STORE' ? entity.store_id : null);
  }

  let accounts_created = 0;
  for (const store_id of targets) {
    const result = await seeder.seed({
      organization_id,
      store_id: store_id ?? undefined,
      force: true,
    });
    accounts_created += result.accounts_processed;
  }

  console.log(
    `[PUC Seed] Processed ${accounts_created} accounts for organization ${organization_id}`,
  );

  return { accounts_created };
}

/**
 * Seeds PUC chart of accounts for ALL organizations.
 * Called by the main seed runner.
 */
export async function seedDefaultPucForAllOrgs(
  prisma?: PrismaClient,
): Promise<{ organizations_processed: number; total_accounts: number }> {
  const client = prisma || getPrismaClient();

  const organizations = await client.organizations.findMany({
    select: { id: true, name: true },
  });

  let total_accounts = 0;

  for (const org of organizations) {
    console.log(`[PUC Seed] Seeding PUC for organization "${org.name}" (id=${org.id})...`);
    try {
      const result = await seedDefaultPuc(org.id, client);
      total_accounts += result.accounts_created;
    } catch (error) {
      // The service refuses to guess a fiscal entity (e.g. STORE scope with
      // several stores and no entity yet). Dev seeds report it and go on.
      console.warn(
        `[PUC Seed] Skipped organization ${org.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  console.log(
    `[PUC Seed] Completed: ${organizations.length} organizations, ${total_accounts} total accounts`,
  );

  return { organizations_processed: organizations.length, total_accounts };
}
