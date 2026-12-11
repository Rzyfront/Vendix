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

  /**
   * r4 H3 — Como superadmin, si elijo para el ingreso SaaS una cuenta de
   * activo, no se guarda y veo el mismo motivo que en Mapeos de una tienda.
   */
  it('r4 H3: rechaza una cuenta de tipo contrario al concepto (activo para un ingreso)', async () => {
    const { service, base } = build({
      id: 11, code: '110505', name: 'Caja general', account_type: 'asset', is_active: true, accepts_entries: true,
    });
    const error: any = await service.setOverride(KEY, 11).catch((e) => e);
    expect(error).toMatchObject({ errorCode: 'ACC_MAPPING_001' });
    expect(error.message).toContain('es de tipo activo y este concepto necesita una cuenta de ingreso');
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
    expect(base.chart_of_accounts.findFirst.mock.calls[0][0].select).toMatchObject({ account_type: true });
  });

  it('r4 H3: guarda una auxiliar de ingreso para un concepto de ingreso', async () => {
    const { service, base } = build({
      id: 12, code: '415560', name: 'Actividades de informática', account_type: 'revenue', is_active: true, accepts_entries: true,
    });
    await service.setOverride(KEY, 12);
    expect(base.accounting_account_mappings.create).toHaveBeenCalled();
  });

  it('una cuenta que no está en el PUC de la plataforma sigue dando ACC_FIND_001', async () => {
    const { service } = build(null);
    await expect(service.setOverride(KEY, 10)).rejects.toMatchObject({
      errorCode: 'ACC_FIND_001',
    });
  });
});

/**
 * S8 / r11 B7 — superadmin Mapeos: same resolver status as the store screen,
 * and a saved override invalidates the engine cache right away.
 */
describe('Superadmin AccountMappingsService · estado del resolvedor y caché (S8)', () => {
  const ctx = { organization_id: 1, accounting_entity_id: 5 };

  it('invalida la caché del motor al guardar y al restablecer', async () => {
    const redis = { keys: jest.fn().mockResolvedValue(['acctmap:1:org:v2:x']), del: jest.fn() };
    const base = {
      chart_of_accounts: {
        findFirst: jest.fn().mockResolvedValue({ id: 9, code: '413595', name: 'Otros', is_active: true, accepts_entries: true }),
      },
      accounting_account_mappings: {
        findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 3 }),
        create: jest.fn().mockResolvedValue({ id: 3 }),
        delete: jest.fn(),
      },
    };
    const service = new AccountMappingsService(
      { withoutScope: () => base } as any,
      { requirePlatformContext: jest.fn().mockResolvedValue(ctx) } as any,
      redis as any,
    );
    await service.setOverride('saas_refund.revenue', 9);
    expect(base.accounting_account_mappings.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ origin: 'user' }) }),
    );
    expect(redis.keys).toHaveBeenCalledWith('acctmap:1:*');
    expect(redis.del).toHaveBeenCalledWith('acctmap:1:org:v2:x');
    await service.resetOverride('saas_refund.revenue');
    expect(redis.del).toHaveBeenCalledTimes(2);
  });

  it('un default con nombre ajeno en el plan de la plataforma sale meaning_mismatch', async () => {
    const base = {
      accounting_account_mappings: { findMany: jest.fn().mockResolvedValue([]) },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 4, code: '417005', name: 'Eliminación de desperdicios y aguas residuales', account_type: 'revenue',
            nature: 'credit', is_active: true, accepts_entries: true, accounting_entity_id: 5, parent: null,
          },
        ]),
      },
    };
    const service = new AccountMappingsService(
      { withoutScope: () => base } as any,
      { requirePlatformContext: jest.fn().mockResolvedValue(ctx) } as any,
    );
    const rows = await service.getMappings('saas_revenue.revenue');
    expect(rows[0]).toMatchObject({
      account_code: '417005',
      source: 'default',
      origin: 'system',
      account_status: 'meaning_mismatch',
      reason_text: 'en tu plan, 417005 es «Eliminación de desperdicios y aguas residuales»: no corresponde a este concepto',
    });
  });
});
