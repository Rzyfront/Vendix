import { readFileSync } from 'fs';
import { join } from 'path';
import type { PrismaClient } from '@prisma/client';
import { DefaultChartOfAccountsSeederService } from './default-chart-of-accounts-seeder.service';
import {
  seedDefaultPuc,
  seedDefaultPucForAllOrgs,
} from '../../../prisma/seeds/default-puc.seed';

interface EntityRow {
  id: number;
  scope: 'STORE' | 'ORGANIZATION';
  store_id: number | null;
}

/**
 * Contract §4: the dev/demo PUC seed owns no seeding logic; it delegates to
 * DefaultChartOfAccountsSeederService.seed (anti-clash and no-rewrite rules).
 */
describe('default-puc.seed delegates to DefaultChartOfAccountsSeederService', () => {
  const buildClient = (entities: EntityRow[], orgs: { id: number; name: string }[] = []) => {
    const chart_of_accounts = {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      upsert: jest.fn(),
    };
    const client = {
      accounting_entities: { findMany: jest.fn().mockResolvedValue(entities) },
      organizations: { findMany: jest.fn().mockResolvedValue(orgs) },
      chart_of_accounts,
    };
    return { client: client as unknown as PrismaClient, chart_of_accounts };
  };

  let seedSpy: jest.SpyInstance;
  beforeEach(() => {
    seedSpy = jest
      .spyOn(DefaultChartOfAccountsSeederService.prototype, 'seed')
      .mockResolvedValue({
        organization_id: 1,
        accounting_entities_processed: 1,
        accounts_processed: 10,
        forced: true,
      });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('seeds an organization entity through the service with force and no store', async () => {
    const { client, chart_of_accounts } = buildClient([
      { id: 5, scope: 'ORGANIZATION', store_id: null },
    ]);
    const result = await seedDefaultPuc(1, client, { accounting_entity_ids: [5] });

    expect(seedSpy).toHaveBeenCalledTimes(1);
    expect(seedSpy).toHaveBeenCalledWith({
      organization_id: 1,
      store_id: undefined,
      force: true,
    });
    expect(result.accounts_created).toBe(10);
    // The seed itself never writes accounts.
    expect(chart_of_accounts.create).not.toHaveBeenCalled();
    expect(chart_of_accounts.updateMany).not.toHaveBeenCalled();
    expect(chart_of_accounts.upsert).not.toHaveBeenCalled();
  });

  it('passes the store of each STORE entity and de-duplicates targets', async () => {
    const { client } = buildClient([
      { id: 1, scope: 'STORE', store_id: 11 },
      { id: 2, scope: 'STORE', store_id: 12 },
      { id: 3, scope: 'ORGANIZATION', store_id: null },
      { id: 4, scope: 'ORGANIZATION', store_id: null },
    ]);
    await seedDefaultPuc(1, client);
    const stores = seedSpy.mock.calls.map(([p]) => p.store_id);
    expect(stores).toEqual([11, 12, undefined]);
  });

  it('writes nowhere when the requested entities match none', async () => {
    const { client } = buildClient([]);
    const result = await seedDefaultPuc(1, client, { accounting_entity_ids: [99] });
    expect(seedSpy).not.toHaveBeenCalled();
    expect(result.accounts_created).toBe(0);
  });

  it('lets the service bootstrap the entity of an organization without any', async () => {
    const { client } = buildClient([]);
    await seedDefaultPuc(7, client);
    expect(seedSpy).toHaveBeenCalledWith({
      organization_id: 7,
      store_id: undefined,
      force: true,
    });
  });

  it('keeps going over all organizations when the service refuses one', async () => {
    const { client } = buildClient([], [
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
    ]);
    seedSpy.mockRejectedValueOnce(new Error('Fiscal STORE scope requires a store context'));
    const result = await seedDefaultPucForAllOrgs(client);
    expect(seedSpy).toHaveBeenCalledTimes(2);
    expect(result.organizations_processed).toBe(2);
    expect(result.total_accounts).toBe(10);
  });

  it('roku-demo has no fallback that rewrites existing accounts', () => {
    const src = readFileSync(
      join(__dirname, '../../../scripts/roku-demo/stages/01-foundation.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/chart_of_accounts\.(updateMany|upsert)/);
  });
});
