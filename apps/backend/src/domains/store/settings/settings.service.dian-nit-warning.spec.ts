import { SettingsService } from './settings.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * C7e (Parte C). Como dueño de una tienda con facturación electrónica activa,
 * quiero que al cambiar el NIT en Identidad fiscal me avisen (sin bloquearme) de
 * que el certificado y la habilitación DIAN son del NIT anterior, para revisar
 * Config DIAN.
 *
 * Camino: `PATCH /store/settings/fiscal-data` → `updateFiscalDataWithCalendar`
 * → `warnings: [{ code, message }]` aditivo en la respuesta.
 */
describe('SettingsService — aviso al cambiar el NIT con la DIAN activa (C7e)', () => {
  const ORG_ID = 6;
  const STORE_ID = 10;
  const WARNING = {
    code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN',
    message:
      'Cambiaste el NIT con la facturación electrónica activa. El certificado y la habilitación DIAN son del NIT anterior: revisa Config DIAN.',
  };

  const build = (opts: {
    previousFiscalData?: Record<string, unknown>;
    previousColumnNit?: string | null;
    activeDian?: boolean;
    dianLookupFails?: boolean;
  }) => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: ORG_ID,
      user_id: 15,
    } as any);

    const dianFindFirst = opts.dianLookupFails
      ? jest.fn().mockRejectedValue(new Error('db down'))
      : jest.fn().mockResolvedValue(opts.activeDian ? { id: 3 } : null);
    const txStoresUpdate = jest.fn().mockResolvedValue({});
    const prisma: any = {
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          store_id: STORE_ID,
          settings: { fiscal_data: opts.previousFiscalData ?? {} },
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (fn: any) =>
        fn({
          $queryRaw: jest.fn(),
          store_settings: { findUnique: prisma.store_settings.findUnique, upsert: jest.fn().mockResolvedValue({}) },
          stores: { update: txStoresUpdate },
        }),
      ),
      withoutScope: () => ({
        stores: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ tax_id: opts.previousColumnNit ?? null }),
        },
        dian_configurations: { findFirst: dianFindFirst },
      }),
    };
    const service = new SettingsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logUpdate: jest.fn() } as any,
      {} as any,
      { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      {} as any,
      { invalidateStore: jest.fn() } as any,
    );
    return { service, dianFindFirst, txStoresUpdate };
  };

  afterEach(() => jest.restoreAllMocks());

  it('NIT distinto + DIAN activa (producción habilitada): guarda y devuelve el aviso aditivo', async () => {
    const { service, dianFindFirst, txStoresUpdate } = build({
      previousFiscalData: { nit: '900123456' },
      activeDian: true,
    });

    const result = await service.updateFiscalDataWithCalendar({ nit: '811999888' });

    expect(result.warnings).toEqual([WARNING]);
    expect(txStoresUpdate).toHaveBeenCalled(); // no bloquea
    expect(dianFindFirst.mock.calls[0][0].where).toMatchObject({
      organization_id: ORG_ID,
      store_id: STORE_ID,
      environment: 'production',
      enablement_status: 'enabled',
    });
  });

  it('el NIT anterior sale del par tax_id si no hay nit, o de la columna si el JSON estaba vacío', async () => {
    const a = build({ previousFiscalData: { tax_id: '900123456' }, activeDian: true });
    expect((await a.service.updateFiscalDataWithCalendar({ nit: '811999888' })).warnings).toEqual([WARNING]);

    const b = build({ previousFiscalData: {}, previousColumnNit: '900123456', activeDian: true });
    expect((await b.service.updateFiscalDataWithCalendar({ nit: '811999888' })).warnings).toEqual([WARNING]);
  });

  it('NIT distinto sin DIAN activa: sin aviso', async () => {
    const { service } = build({ previousFiscalData: { nit: '900123456' }, activeDian: false });

    const result = await service.updateFiscalDataWithCalendar({ nit: '811999888' });

    expect(result.warnings).toEqual([]);
  });

  it('mismo NIT (aunque cambie el formato): sin aviso y ni consulta la DIAN', async () => {
    const { service, dianFindFirst } = build({
      previousFiscalData: { nit: '900123456' },
      activeDian: true,
    });

    const result = await service.updateFiscalDataWithCalendar({ nit: '900.123.456-8' });

    expect(result.warnings).toEqual([]);
    expect(dianFindFirst).not.toHaveBeenCalled();
  });

  it('un guardado sin NIT en el payload no avisa', async () => {
    const { service } = build({ previousFiscalData: { nit: '900123456' }, activeDian: true });

    const result = await service.updateFiscalDataWithCalendar({ legal_name: 'Mi tienda SAS' });

    expect(result.warnings).toEqual([]);
  });

  it('si la consulta de la DIAN falla, el guardado sigue y no hay aviso', async () => {
    const { service, txStoresUpdate } = build({
      previousFiscalData: { nit: '900123456' },
      dianLookupFails: true,
    });

    const result = await service.updateFiscalDataWithCalendar({ nit: '811999888' });

    expect(result.warnings).toEqual([]);
    expect(txStoresUpdate).toHaveBeenCalled();
  });
});
