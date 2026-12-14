import { StoresService } from './stores.service';

/**
 * C7 (r2 H13): the super-admin store detail reads the NIT (`tax_id`) and the
 * CIIU (`ciiu_code`) with the single identity rule of
 * `fiscal-identity.helper.ts` (`resolveIdentityNit` / `resolveCiiu`):
 * `settings.fiscal_data` wins, the projected column is the fallback and, for
 * the CIIU, the legacy `settings.ica.ciiu_code` comes last. Response keys stay
 * the same.
 */
describe('Superadmin StoresService.findOne · fiscal identity read rule (C7 r2 H13)', () => {
  function build(store: Record<string, unknown>) {
    const prisma: any = {
      stores: { findFirst: jest.fn().mockResolvedValue(store) },
      currencies: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const s3: any = { signUrl: jest.fn() };
    const service = new StoresService(prisma, {} as any, {} as any, s3, undefined);
    return { service, prisma };
  }

  const baseStore = (overrides: Record<string, unknown>) => ({
    id: 7,
    name: 'Tienda',
    slug: 'tienda',
    organization_id: 3,
    organizations: { id: 3, name: 'Org', slug: 'org', state: 'active' },
    addresses: [],
    store_users: [],
    store_type: 'physical',
    is_active: true,
    ...overrides,
  });

  it('filled columns and no fiscal_data: same values as before', async () => {
    const { service, prisma } = build(
      baseStore({
        tax_id: '900123456',
        ciiu_code: '4711',
        store_settings: { settings: { currency_code: null } },
      }),
    );

    const result = await service.findOne(7);

    expect(result.tax_id).toBe('900123456');
    expect(result.ciiu_code).toBe('4711');
    expect(prisma.stores.findFirst).toHaveBeenCalledTimes(1);
  });

  it('empty columns: takes nit/ciiu from settings.fiscal_data', async () => {
    const { service } = build(
      baseStore({
        tax_id: '',
        ciiu_code: null,
        store_settings: {
          settings: { fiscal_data: { nit: '901555666', ciiu: '5611' } },
        },
      }),
    );

    const result = await service.findOne(7);

    expect(result.tax_id).toBe('901555666');
    expect(result.ciiu_code).toBe('5611');
  });

  it('blank nit/ciiu keys fall back to tax_id/ciiu_code inside fiscal_data', async () => {
    const { service } = build(
      baseStore({
        tax_id: null,
        ciiu_code: '',
        store_settings: {
          settings: {
            fiscal_data: { nit: '  ', tax_id: '902000111', ciiu: '', ciiu_code: '4772' },
          },
        },
      }),
    );

    const result = await service.findOne(7);

    expect(result.tax_id).toBe('902000111');
    expect(result.ciiu_code).toBe('4772');
  });

  it('empty CIIU column and no fiscal_data CIIU: takes legacy settings.ica.ciiu_code', async () => {
    const { service } = build(
      baseStore({
        tax_id: '900123456',
        ciiu_code: null,
        store_settings: { settings: { ica: { ciiu_code: '4719' } } },
      }),
    );

    const result = await service.findOne(7);

    expect(result.tax_id).toBe('900123456');
    expect(result.ciiu_code).toBe('4719');
  });

  it('nothing anywhere: null values, same keys', async () => {
    const { service } = build(
      baseStore({ tax_id: null, ciiu_code: null, store_settings: null }),
    );

    const result = await service.findOne(7);

    expect(result).toHaveProperty('tax_id', null);
    expect(result).toHaveProperty('ciiu_code', null);
  });

  it('both filled: fiscal_data wins, as in the helper precedence', async () => {
    const { service } = build(
      baseStore({
        tax_id: '900123456',
        ciiu_code: '4711',
        store_settings: {
          settings: { fiscal_data: { nit: '901555666', ciiu: '5611' } },
        },
      }),
    );

    const result = await service.findOne(7);

    expect(result.tax_id).toBe('901555666');
    expect(result.ciiu_code).toBe('5611');
  });
  it('H3: the DV is derived from the chosen NIT, never the stored one (fiscal_data or column)', async () => {
    const fromJson = build(
      baseStore({
        tax_id: '900123456',
        tax_id_dv: '1',
        store_settings: {
          settings: { fiscal_data: { nit: '901555666', nit_dv: '7' } },
        },
      }),
    );
    const json = await fromJson.service.findOne(7);
    expect(json.tax_id).toBe('901555666');
    expect(json.tax_id_dv).toBe('5'); // 901555666 -> 5; stored 7 ignored

    const fromColumn = build(baseStore({ tax_id: '900123456', tax_id_dv: '1' }));
    const column = await fromColumn.service.findOne(7);
    expect(column.tax_id).toBe('900123456');
    expect(column.tax_id_dv).toBe('8'); // 900123456 -> 8; stored 1 ignored
  });
});
