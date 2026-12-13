import { OrganizationsService } from './organizations.service';

/**
 * C7 (r2 H13): the super-admin organization detail reads the NIT (`tax_id`)
 * and the CIIU (`ciiu_code`) with the single identity rule of
 * `fiscal-identity.helper.ts` (`resolveIdentityNit` / `resolveCiiu`):
 * `settings.fiscal_data` wins, the projected column is the fallback and, for
 * the CIIU, the legacy `settings.ica.ciiu_code` comes last. Response keys stay
 * the same.
 */
describe('Superadmin OrganizationsService.findOne · fiscal identity read rule (C7 r2 H13)', () => {
  function build(organization: Record<string, unknown>) {
    const prisma: any = {
      organizations: { findUnique: jest.fn().mockResolvedValue(organization) },
    };
    const s3: any = { signUrl: jest.fn() };
    const service = new OrganizationsService(prisma, s3);
    return { service, prisma };
  }

  const baseOrganization = (overrides: Record<string, unknown>) => ({
    id: 3,
    name: 'Org',
    slug: 'org',
    email: 'org@org.co',
    state: 'active',
    addresses: [],
    ...overrides,
  });

  it('filled columns and no fiscal_data: same values as before', async () => {
    const { service, prisma } = build(
      baseOrganization({
        tax_id: '900123456',
        ciiu_code: '4711',
        organization_settings: { settings: { color_primary: '#000' } },
      }),
    );

    const result = await service.findOne(3);

    expect(result.tax_id).toBe('900123456');
    expect(result.ciiu_code).toBe('4711');
    expect(prisma.organizations.findUnique).toHaveBeenCalledTimes(1);
  });

  it('empty columns: takes nit/ciiu from settings.fiscal_data', async () => {
    const { service } = build(
      baseOrganization({
        tax_id: '',
        ciiu_code: null,
        organization_settings: {
          settings: { fiscal_data: { nit: '901555666', ciiu: '5611' } },
        },
      }),
    );

    const result = await service.findOne(3);

    expect(result.tax_id).toBe('901555666');
    expect(result.ciiu_code).toBe('5611');
  });

  it('blank nit/ciiu keys fall back to tax_id/ciiu_code inside fiscal_data', async () => {
    const { service } = build(
      baseOrganization({
        tax_id: null,
        ciiu_code: '',
        organization_settings: {
          settings: {
            fiscal_data: { nit: '', tax_id: '902000111', ciiu: '  ', ciiu_code: '4772' },
          },
        },
      }),
    );

    const result = await service.findOne(3);

    expect(result.tax_id).toBe('902000111');
    expect(result.ciiu_code).toBe('4772');
  });

  it('empty CIIU column and no fiscal_data CIIU: takes legacy settings.ica.ciiu_code', async () => {
    const { service } = build(
      baseOrganization({
        tax_id: '900123456',
        ciiu_code: null,
        organization_settings: { settings: { ica: { ciiu_code: '4719' } } },
      }),
    );

    const result = await service.findOne(3);

    expect(result.tax_id).toBe('900123456');
    expect(result.ciiu_code).toBe('4719');
  });

  it('nothing anywhere: null values, same keys', async () => {
    const { service } = build(
      baseOrganization({ tax_id: null, ciiu_code: null, organization_settings: null }),
    );

    const result = await service.findOne(3);

    expect(result).toHaveProperty('tax_id', null);
    expect(result).toHaveProperty('ciiu_code', null);
  });

  it('both filled: fiscal_data wins, as in the helper precedence', async () => {
    const { service } = build(
      baseOrganization({
        tax_id: '900123456',
        ciiu_code: '4711',
        organization_settings: {
          settings: { fiscal_data: { nit: '901555666', ciiu: '5611' } },
        },
      }),
    );

    const result = await service.findOne(3);

    expect(result.tax_id).toBe('901555666');
    expect(result.ciiu_code).toBe('5611');
  });
  it('H3: the DV is derived from the chosen NIT, never the stored one', async () => {
    const fromJson = build(
      baseOrganization({
        tax_id: '900123456',
        verification_digit: '1',
        organization_settings: {
          settings: { fiscal_data: { nit: '901555666', nit_dv: '7' } },
        },
      }),
    );
    const json = await fromJson.service.findOne(3);
    expect(json.tax_id).toBe('901555666');
    expect(json.verification_digit).toBe('5'); // 901555666 -> 5; stored 7 ignored

    const fromColumn = build(baseOrganization({ tax_id: '900123456', verification_digit: '1' }));
    const column = await fromColumn.service.findOne(3);
    expect(column.tax_id).toBe('900123456');
    expect(column.verification_digit).toBe('8'); // 900123456 -> 8; stored 1 ignored
  });
});
