import { SettingsService } from './settings.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * r1 H6 (C7d). Como dueño de una tienda en Configuración › Identidad fiscal,
 * quiero que el campo CIIU muestre el mismo código con el que se calculan el
 * ICA y la declaración, para que al volver a guardar el formulario no se pise
 * mi CIIU del RUT con un valor viejo.
 *
 * Caso «dos CIIU» de prod: JSON `ciiu`=A, columna `stores.ciiu_code`=B,
 * legado `settings.ica.ciiu_code`=C → el GET proyecta A en `ciiu` y en
 * `ciiu_code`; solo columna → B; solo legado → C.
 *
 * Camino: `GET /store/settings/fiscal-data` → `SettingsService.getFiscalData`.
 */
describe('SettingsService (tienda) — GET de identidad con una sola regla de CIIU (r1 H6)', () => {
  const ORG_ID = 6;
  const STORE_ID = 10;
  const A = '4711';
  const B = '4719';
  const C = '5611';

  const build = (opts: {
    scope?: 'STORE' | 'ORGANIZATION';
    settings?: Record<string, unknown>;
    storeRow?: Record<string, unknown>;
    orgSettings?: Record<string, unknown> | null;
    orgRow?: Record<string, unknown> | null;
  }) => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: ORG_ID,
    } as any);
    const orgDb = {
      organization_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.orgSettings ? { settings: opts.orgSettings } : null,
          ),
      },
    };
    const prisma: any = {
      store_settings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ settings: opts.settings ?? {} }),
      },
      withoutScope: () => ({
        stores: {
          findUnique: jest.fn().mockResolvedValue({
            legal_name: 'Tienda SAS',
            tax_id: '900123456',
            tax_id_dv: '8',
            nit_type: 'NIT',
            municipality_code: '11001',
            ciiu_code: null,
            ...opts.storeRow,
          }),
        },
        organizations: {
          findUnique: jest.fn().mockResolvedValue(opts.orgRow ?? null),
        },
      }),
    };
    const service = new SettingsService(
      prisma,
      { withoutScope: () => orgDb } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        requireFiscalScope: jest.fn().mockResolvedValue(opts.scope ?? 'STORE'),
      } as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, 'ensureDefaults').mockResolvedValue(undefined);
    return service;
  };

  afterEach(() => jest.restoreAllMocks());

  const ciiuOf = async (service: SettingsService) => {
    const data = (await service.getFiscalData()) as Record<string, unknown>;
    return { ciiu: data.ciiu, ciiu_code: data.ciiu_code };
  };

  it('JSON ciiu=A, columna=B, settings.ica=C → ciiu y ciiu_code = A', async () => {
    const service = build({
      settings: { fiscal_data: { nit: '900123456', ciiu: A }, ica: { ciiu_code: C } },
      storeRow: { ciiu_code: B },
    });
    expect(await ciiuOf(service)).toEqual({ ciiu: A, ciiu_code: A });
  });

  it('solo columna → B; solo settings.ica → C', async () => {
    expect(
      await ciiuOf(
        build({ settings: { fiscal_data: { nit: '900123456' } }, storeRow: { ciiu_code: B } }),
      ),
    ).toEqual({ ciiu: B, ciiu_code: B });
    expect(
      await ciiuOf(
        build({ settings: { fiscal_data: { nit: '900123456' }, ica: { ciiu_code: C } } }),
      ),
    ).toEqual({ ciiu: C, ciiu_code: C });
  });

  it('NIT: el par del JSON gana a la columna (misma regla que el emisor)', async () => {
    const service = build({
      settings: { fiscal_data: { nit: '811999888' } },
      storeRow: { tax_id: '900123456', tax_id_dv: '8' },
    });
    const data = (await service.getFiscalData()) as Record<string, unknown>;
    expect(data.nit).toBe('811999888');
    expect(data.tax_id).toBe('811999888');
  });

  it('NIT: sin JSON la columna sigue siendo el respaldo, con su DV', async () => {
    const service = build({ settings: { fiscal_data: {} } });
    const data = (await service.getFiscalData()) as Record<string, unknown>;
    expect(data.nit).toBe('900123456');
    expect(data.nit_dv).toBe('8');
  });

  it('alcance fiscal ORGANIZACIÓN: proyecta el CIIU de la organización con la misma regla', async () => {
    expect(
      await ciiuOf(
        build({
          scope: 'ORGANIZATION',
          orgSettings: { fiscal_data: { ciiu: A, ciiu_code: C } },
          orgRow: { ciiu_code: B },
        }),
      ),
    ).toEqual({ ciiu: A, ciiu_code: A });
    expect(
      await ciiuOf(
        build({ scope: 'ORGANIZATION', orgSettings: { fiscal_data: {} }, orgRow: { ciiu_code: B } }),
      ),
    ).toEqual({ ciiu: B, ciiu_code: B });
  });
});
