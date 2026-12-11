import { AccountMappingsService } from './account-mappings.service';

/**
 * r7 H4 — the platform mapping (SaaS entries) follows the same rule as the
 * store mapping: only an active AUXILIARY account of the platform PUC.
 */
describe('Superadmin AccountMappingsService.setOverride · cuenta auxiliar activa (r7 H4)', () => {
  const build = (account: any) => {
    const base = {
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue(account) },
      accounting_account_mappings: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn(),
      },
    };
    const service = new AccountMappingsService(
      { withoutScope: () => base } as any,
      {
        requirePlatformContext: jest
          .fn()
          .mockResolvedValue({ organization_id: 1, accounting_entity_id: 5 }),
      } as any,
    );
    return { service, base };
  };

  const KEY = 'saas_refund.revenue';

  it('rechaza una cuenta de agrupación con ACC_MAPPING_001 y no guarda', async () => {
    const { service, base } = build({
      id: 7, code: '4135', name: 'Comercio', is_active: true, accepts_entries: false,
    });
    await expect(service.setOverride(KEY, 7)).rejects.toMatchObject({
      errorCode: 'ACC_MAPPING_001',
    });
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
  });

  it('rechaza una cuenta inactiva con ACC_MAPPING_001', async () => {
    const { service, base } = build({
      id: 8, code: '413595', name: 'Otros', is_active: false, accepts_entries: true,
    });
    await expect(service.setOverride(KEY, 8)).rejects.toMatchObject({
      errorCode: 'ACC_MAPPING_001',
    });
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
  });

  it('guarda una auxiliar activa', async () => {
    const { service, base } = build({
      id: 9, code: '413595', name: 'Otros', is_active: true, accepts_entries: true,
    });
    await service.setOverride(KEY, 9);
    expect(base.accounting_account_mappings.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mapping_key: KEY, account_id: 9 }),
      }),
    );
  });

  it('una cuenta que no está en el PUC de la plataforma sigue dando ACC_FIND_001', async () => {
    const { service } = build(null);
    await expect(service.setOverride(KEY, 10)).rejects.toMatchObject({
      errorCode: 'ACC_FIND_001',
    });
  });
});
