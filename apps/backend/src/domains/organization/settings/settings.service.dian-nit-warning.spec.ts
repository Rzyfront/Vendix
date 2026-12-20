import { RequestContextService } from '@common/context/request-context.service';
import { SettingsService } from './settings.service';

/**
 * C7e (Parte C), alcance organización: cambiar el NIT de la identidad de la
 * organización con la DIAN ya activa SOLO avisa (no bloquea), con la forma
 * `warnings: [{ code, message }]`.
 */
describe('Organization SettingsService — aviso al cambiar el NIT con la DIAN activa (C7e)', () => {
  const ORG_ID = 10;

  const build = (opts: { fiscalData?: Record<string, unknown>; columnNit?: string | null; active: boolean }) => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: ORG_ID, user_id: 4 } as any);
    const dianFindFirst = jest.fn().mockResolvedValue(opts.active ? { id: 9 } : null);
    const orgUpdate = jest.fn().mockResolvedValue({});
    const orgSettingsUpdate = jest.fn().mockResolvedValue({});
    const prisma: any = {
      organization_settings: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          settings: { fiscal_data: opts.fiscalData ?? {} },
        }),
        update: orgSettingsUpdate,
      },
      withoutScope: () => ({
        organizations: {
          findUnique: jest.fn().mockResolvedValue({ tax_id: opts.columnNit ?? null }),
          update: orgUpdate,
        },
        dian_configurations: { findFirst: dianFindFirst },
      }),
    };
    const service = new SettingsService(
      prisma,
      { logUpdate: jest.fn() } as any,
      {} as any,
      { requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION') } as any,
      {} as any,
    );
    jest.spyOn(service as any, 'resolveFiscalDataTarget').mockResolvedValue({ scope: 'organization' });
    return { service, dianFindFirst, orgUpdate };
  };

  afterEach(() => jest.restoreAllMocks());

  it('NIT distinto con DIAN activa de la organización: guarda y avisa', async () => {
    const { service, dianFindFirst, orgUpdate } = build({ fiscalData: { nit: '900123456' }, active: true });

    const result = await service.updateFiscalDataWithCalendar({ nit: '811999888' });

    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN' }),
    ]);
    expect(orgUpdate).toHaveBeenCalled();
    expect(dianFindFirst.mock.calls[0][0].where).toMatchObject({
      organization_id: ORG_ID,
      store_id: null,
      environment: 'production',
      enablement_status: 'enabled',
    });
  });

  it('organización con la identidad solo en columnas: el NIT anterior sale de organizations.tax_id', async () => {
    const { service } = build({ fiscalData: {}, columnNit: '900123456', active: true });

    const result = await service.updateFiscalDataWithCalendar({ nit: '811999888' });

    expect(result.warnings).toHaveLength(1);
  });

  it('mismo NIT o sin DIAN activa: sin aviso', async () => {
    const same = build({ fiscalData: { nit: '900123456' }, active: true });
    expect((await same.service.updateFiscalDataWithCalendar({ nit: '900123456' })).warnings).toEqual([]);

    const inactive = build({ fiscalData: { nit: '900123456' }, active: false });
    expect((await inactive.service.updateFiscalDataWithCalendar({ nit: '811999888' })).warnings).toEqual([]);
  });
});
