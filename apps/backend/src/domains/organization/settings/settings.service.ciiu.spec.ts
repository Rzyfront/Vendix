import { RequestContextService } from '@common/context/request-context.service';
import { SettingsService } from './settings.service';

/**
 * r1 H6 (C7d). Como dueño de una organización en Configuración › Identidad
 * fiscal, quiero que el campo CIIU muestre el mismo código con el que se
 * calculan el ICA y la declaración, para que al volver a guardar el formulario
 * no se pise mi CIIU del RUT con un valor viejo.
 *
 * Caso «dos CIIU»: JSON `ciiu`=A, columna `ciiu_code`=B, legado
 * `settings.ica.ciiu_code`=C → `ciiu` y `ciiu_code` = A; solo columna → B;
 * solo legado → C. Vale para el destino organización y para el destino tienda.
 *
 * Camino: `GET /organization/settings/fiscal-data[?store_id=]` →
 * `SettingsService.getFiscalData`.
 */
describe('SettingsService (organización) — GET de identidad con una sola regla de CIIU (r1 H6)', () => {
  const ORG_ID = 10;
  const STORE_ID = 55;
  const A = '4711';
  const B = '4719';
  const C = '5611';

  const build = (opts: {
    scope: 'STORE' | 'ORGANIZATION';
    settings?: Record<string, unknown>;
    column?: string | null;
    taxIdColumn?: string | null;
  }) => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: ORG_ID } as any);
    const db = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({ id: STORE_ID }),
        findUnique: jest.fn().mockResolvedValue({
          municipality_code: '11001',
          ciiu_code: opts.column ?? null,
          tax_id: opts.taxIdColumn ?? null,
        }),
      },
      store_settings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ settings: opts.settings ?? {} }),
      },
      organizations: {
        findUnique: jest
          .fn()
          .mockResolvedValue({
            ciiu_code: opts.column ?? null,
            tax_id: opts.taxIdColumn ?? null,
          }),
      },
    };
    const prisma = {
      withoutScope: jest.fn(() => db),
      organization_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ settings: opts.settings ?? {} }),
      },
    };
    return new SettingsService(
      prisma as any,
      { logUpdate: jest.fn() } as any,
      {} as any,
      { requireFiscalScope: jest.fn().mockResolvedValue(opts.scope) } as any,
      {} as any,
    );
  };

  afterEach(() => jest.restoreAllMocks());

  const ciiuOf = async (
    opts: Parameters<typeof build>[0],
  ): Promise<{ ciiu: unknown; ciiu_code: unknown }> => {
    const storeId = opts.scope === 'STORE' ? STORE_ID : undefined;
    const data = (await build(opts).getFiscalData(storeId)) as Record<
      string,
      unknown
    >;
    return { ciiu: data.ciiu, ciiu_code: data.ciiu_code };
  };

  describe.each(['ORGANIZATION', 'STORE'] as const)('destino %s', (scope) => {
    it('JSON ciiu=A, columna=B, settings.ica=C → ciiu y ciiu_code = A', async () => {
      expect(
        await ciiuOf({
          scope,
          settings: { fiscal_data: { ciiu: A }, ica: { ciiu_code: C } },
          column: B,
        }),
      ).toEqual({ ciiu: A, ciiu_code: A });
    });

    it('solo columna → B; solo settings.ica → C', async () => {
      expect(
        await ciiuOf({ scope, settings: { fiscal_data: {} }, column: B }),
      ).toEqual({ ciiu: B, ciiu_code: B });
      expect(
        await ciiuOf({
          scope,
          settings: { fiscal_data: {}, ica: { ciiu_code: C } },
        }),
      ).toEqual({ ciiu: C, ciiu_code: C });
    });

    it('NIT: el par nit/tax_id sale con un solo valor (nit gana)', async () => {
      const storeId = scope === 'STORE' ? STORE_ID : undefined;
      const data = (await build({
        scope,
        settings: { fiscal_data: { nit: '900123456', tax_id: '111111111' } },
      }).getFiscalData(storeId)) as Record<string, unknown>;
      expect(data.nit).toBe('900123456');
      expect(data.tax_id).toBe('900123456');
    });

    it('H3: NIT with no JSON value falls back to the tax_id column (single rule)', async () => {
      const storeId = scope === 'STORE' ? STORE_ID : undefined;
      const data = (await build({
        scope,
        settings: { fiscal_data: {} },
        taxIdColumn: '900123456',
      }).getFiscalData(storeId)) as Record<string, unknown>;
      expect(data.nit).toBe('900123456');
      expect(data.tax_id).toBe('900123456');
    });
  });
});
