import { FiscalOnboardingService, emissionIncluded } from './fiscal-onboarding.service';
import { FiscalOnboardingQueryDto } from './dto/fiscal-onboarding-query.dto';

const NOW = new Date('2026-12-06T12:00:00Z');
const CERT = {
  certificate_s3_key: 'certs/x.p12',
  certificate_kms_key_id: null,
  certificate_expiry: new Date('2027-06-01T00:00:00Z'),
};
const NO_CERT = {
  certificate_s3_key: null,
  certificate_kms_key_id: null,
  certificate_expiry: null,
};

function configRow(o: Record<string, unknown>) {
  return {
    configuration_type: 'invoicing',
    environment: 'test',
    enablement_status: 'not_started',
    created_at: new Date('2026-11-26T12:00:00Z'),
    ...NO_CERT,
    ...o,
  };
}

/**
 * Universe:
 *  - store 10 (org 1, STORE scope, plan Emprendedor that does NOT emit), enabled + production resolution.
 *  - org 2 (ORGANIZATION scope, stores 20/21 both on a plan that emits), certificate loaded.
 *  - store 30 (org 3, API partner, plan that does not emit), just started, 60 days ago.
 *  - store 40 (org 4) inactive store: excluded.
 */
function buildService() {
  const dian_configurations = {
    findMany: jest.fn().mockResolvedValue([
      configRow({
        organization_id: 1,
        store_id: 10,
        accounting_entity_id: 100,
        environment: 'production',
        enablement_status: 'enabled',
        ...CERT,
        organization: { name: 'Org Uno', fiscal_scope: 'STORE', account_type: 'SINGLE_STORE' },
        store: { name: 'Tienda Diez', is_active: true },
      }),
      configRow({
        organization_id: 2,
        store_id: null,
        accounting_entity_id: 200,
        ...CERT,
        organization: { name: 'Grupo Dos', fiscal_scope: 'ORGANIZATION', account_type: 'MULTI_STORE_ORG' },
        store: null,
      }),
      configRow({
        organization_id: 3,
        store_id: 30,
        accounting_entity_id: 300,
        created_at: new Date('2026-10-07T12:00:00Z'),
        organization: { name: 'Aliado Tres', fiscal_scope: 'STORE', account_type: 'API_PARTNER' },
        store: { name: 'Comercio Treinta', is_active: true },
      }),
      configRow({
        organization_id: 4,
        store_id: 40,
        accounting_entity_id: 400,
        organization: { name: 'Org Cuatro', fiscal_scope: 'STORE', account_type: 'SINGLE_STORE' },
        store: { name: 'Cerrada', is_active: false },
      }),
    ]),
  };
  const invoice_resolutions = {
    findMany: jest.fn().mockResolvedValue([
      {
        accounting_entity_id: 100,
        prefix: 'FE',
        document_type: 'sales_invoice',
        is_active: true,
        valid_to: new Date('2027-12-31T00:00:00Z'),
      },
    ]),
  };
  const stores = {
    findMany: jest.fn().mockResolvedValue([
      { id: 20, organization_id: 2 },
      { id: 21, organization_id: 2 },
    ]),
  };
  const client = { dian_configurations, invoice_resolutions, stores };
  const prisma = { withoutScope: () => client };
  const platformOrg = { getPlatformOrganizationId: jest.fn().mockResolvedValue(99) };
  const plans: Record<number, { code: string; name: string; enabled: boolean | null }> = {
    10: { code: 'emprendedor', name: 'Emprendedor', enabled: false },
    20: { code: 'empresarial-pro', name: 'Empresarial Pro', enabled: true },
    21: { code: 'empresarial-pro', name: 'Empresarial Pro', enabled: true },
    30: { code: 'emprendedor', name: 'Emprendedor', enabled: false },
  };
  const planAccess = {
    emissionForStore: jest.fn(async (id: number) => ({
      current: { code: plans[id].code, name: plans[id].name, cycle: 'monthly' },
      enabled: plans[id].enabled,
    })),
  };
  const service = new FiscalOnboardingService(
    prisma as any,
    platformOrg as any,
    planAccess as any,
  );
  return { service, dian_configurations, planAccess };
}

function query(o: Partial<FiscalOnboardingQueryDto> = {}): FiscalOnboardingQueryDto {
  return Object.assign(new FiscalOnboardingQueryDto(), o);
}

describe('FiscalOnboardingService (QUI-1082)', () => {
  it('lists one row per store, one per organization in ORGANIZATION scope, oldest first', async () => {
    const { service } = buildService();
    const result = await service.list(query(), NOW);

    expect(result.data.map((r) => r.key)).toEqual(['store:30', 'org:2', 'store:10']);
    expect(result.total).toBe(3);

    const org = result.data.find((r) => r.key === 'org:2')!;
    expect(org.scope).toBe('ORGANIZATION');
    expect(org.store_id).toBeNull();
    expect(org.state).toBe('certificate_loaded');
    expect(org.plans).toEqual([{ code: 'empresarial-pro', name: 'Empresarial Pro' }]);
    expect(org.plan_includes_emission).toBe(true);
    expect(org.upgrade_opportunity).toBe(false);

    const store = result.data.find((r) => r.key === 'store:10')!;
    expect(store.state).toBe('operating');
    expect(store.environment).toBe('production');
    expect(store.days_since_start).toBe(10);
  });

  it('flags the upgrade opportunity: configured invoicing but the plan does not emit', async () => {
    const { service } = buildService();
    const result = await service.list(query({ upgrade_opportunity: true }), NOW);
    expect(result.data.map((r) => r.key)).toEqual(['store:10']);
    expect(result.summary.upgrade_opportunity).toBe(1);
  });

  it('API partners are governed by their API plan: no upgrade signal', async () => {
    const { service } = buildService();
    const result = await service.list(query(), NOW);
    const partner = result.data.find((r) => r.key === 'store:30')!;
    expect(partner.plan_includes_emission).toBeNull();
    expect(partner.upgrade_opportunity).toBe(false);
  });

  it('filters by state, plan, environment, scope, age and search', async () => {
    const { service } = buildService();
    const keys = async (o: Partial<FiscalOnboardingQueryDto>) =>
      (await service.list(query(o), NOW)).data.map((r) => r.key);

    expect(await keys({ state: 'started' })).toEqual(['store:30']);
    expect(await keys({ plan: 'emprendedor' })).toEqual(['store:30', 'store:10']);
    expect(await keys({ environment: 'production' })).toEqual(['store:10']);
    expect(await keys({ scope: 'ORGANIZATION' })).toEqual(['org:2']);
    expect(await keys({ min_days: 30 })).toEqual(['store:30']);
    expect(await keys({ max_days: 15 })).toEqual(['org:2', 'store:10']);
    expect(await keys({ search: 'grupo' })).toEqual(['org:2']);
  });

  it('paginates after filtering and keeps the summary of the whole universe', async () => {
    const { service } = buildService();
    const result = await service.list(query({ page: 2, limit: 2 }), NOW);
    expect(result.data.map((r) => r.key)).toEqual(['store:10']);
    expect(result.total).toBe(3);
    expect(result.summary.total).toBe(3);
    expect(result.summary.by_state.operating).toBe(1);
    expect(result.plans.map((p) => p.code)).toEqual(['emprendedor', 'empresarial-pro']);
  });

  it('excludes the platform organization and demo organizations by default', async () => {
    const { service, dian_configurations } = buildService();
    await service.list(query(), NOW);
    expect(dian_configurations.findMany.mock.calls[0][0].where).toEqual({
      organization_id: { not: 99 },
      organization: { mode: 'production' },
    });

    await service.list(query({ include_non_production: true }), NOW);
    expect(dian_configurations.findMany.mock.calls[1][0].where).toEqual({
      organization_id: { not: 99 },
    });
  });

  it('an unresolvable plan never reads as "does not emit"', async () => {
    const { service, planAccess } = buildService();
    planAccess.emissionForStore.mockRejectedValue(new Error('redis down'));
    const result = await service.list(query(), NOW);
    expect(result.data.every((r) => r.upgrade_opportunity === false)).toBe(true);
  });
});

describe('emissionIncluded (union rule of the emission gate)', () => {
  it('blocks only when every store is configured not to emit', () => {
    expect(emissionIncluded([false, false])).toBe(false);
    expect(emissionIncluded([false, true])).toBe(true);
    expect(emissionIncluded([false, null])).toBeNull();
    expect(emissionIncluded([])).toBeNull();
  });
});
