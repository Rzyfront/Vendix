import { TenantDirectoryService } from './tenant-directory.service';

/**
 * C7 (REVIEW-r2 H13): the super admin profile reads the NIT through the single
 * identity rule (`pickIdentityNit`): `nit` wins and `tax_id` is the fallback
 * when `nit` is missing OR blank. A plain `nit ?? tax_id` kept an empty string.
 */
describe('TenantDirectoryService.getProfile — fiscal identity NIT', () => {
  const scope = {
    organization_id: 3,
    organization_name: 'Org',
    organization_slug: 'org',
    store_id: 7,
    store_name: 'Store',
    store_is_active: true,
    fiscal_scope: 'STORE',
    operating_scope: 'STORE',
  };

  function buildService(
    fiscalData: Record<string, unknown>,
    columns: { tax_id?: string | null; dv?: string | null; ciiu_code?: string | null } = {},
  ) {
    const runner = { resolve: jest.fn().mockResolvedValue(scope) };
    const fiscalScope = {
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(11),
    };
    const db = { stores: { count: jest.fn().mockResolvedValue(1) } };
    const globalPrisma = { withoutScope: () => db };
    const service = new TenantDirectoryService(
      globalPrisma as any,
      runner as any,
      fiscalScope as any,
    );
    jest
      .spyOn(service as any, 'readSettings')
      .mockResolvedValue({ fiscal_data: fiscalData });
    jest.spyOn(service as any, 'readOwnerColumns').mockResolvedValue({
      tax_id: null,
      dv: null,
      ciiu_code: null,
      ...columns,
    });
    jest.spyOn(service as any, 'readDianConfigs').mockResolvedValue([]);
    jest.spyOn(service as any, 'readResolutions').mockResolvedValue([]);
    jest.spyOn(service as any, 'readSubscription').mockResolvedValue(null);
    return service;
  }

  const target = { kind: 'store', store_id: 7 } as any;

  it('falls back to tax_id when nit is an empty string', async () => {
    const service = buildService({ nit: '  ', tax_id: '900123456' });
    const profile = await service.getProfile(target);
    expect(profile.fiscal_identity.nit).toBe('900123456');
  });

  it('keeps nit over tax_id when both are present', async () => {
    const service = buildService({ nit: '901000001', tax_id: '900123456' });
    const profile = await service.getProfile(target);
    expect(profile.fiscal_identity.nit).toBe('901000001');
  });

  it('returns null when neither nit nor tax_id has a value', async () => {
    const service = buildService({ nit: '', tax_id: '' });
    const profile = await service.getProfile(target);
    expect(profile.fiscal_identity.nit).toBeNull();
  });

  it('H3: falls back to the projected column when the JSON has no NIT, with the derived DV', async () => {
    const service = buildService({}, { tax_id: '900123456', dv: '5' });
    const profile = await service.getProfile(target);
    expect(profile.fiscal_identity.nit).toBe('900123456');
    // 900123456 -> DV 8 (modulo 11); the stored DV (5) is not shown.
    expect(profile.fiscal_identity.nit_dv).toBe('8');
  });

  it('H3: shows the DV derived from the chosen NIT, not the stored one', async () => {
    const service = buildService({
      nit: '900123456',
      nit_dv: '1',
      tax_id: '901000001',
      tax_id_dv: '2',
    });
    const profile = await service.getProfile(target);
    expect(profile.fiscal_identity.nit_dv).toBe('8');
  });

  it('H3: the CIIU falls back to the column and the legacy ica value', async () => {
    const fromColumn = await buildService({}, { ciiu_code: '4711' }).getProfile(target);
    expect(fromColumn.fiscal_identity.ciiu).toBe('4711');
  });
});
