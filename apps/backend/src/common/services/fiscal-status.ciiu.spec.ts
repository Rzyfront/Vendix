import { FiscalStatusService } from './fiscal-status.service';

/**
 * r1 H6 (C7d). Como dueño en el asistente de activación fiscal, quiero que el
 * paso «Datos legales» precargue el mismo CIIU con el que se calculan el ICA y
 * la declaración, para no ver un código distinto según la pantalla.
 *
 * Caso «dos CIIU»: JSON `ciiu`=A, columna `ciiu_code`=B, legado
 * `settings.ica.ciiu_code`=C → A; solo columna → B; solo legado → C. Vale con
 * alcance fiscal tienda y organización.
 */
describe('FiscalStatusService — precarga del CIIU con la regla única (r1 H6)', () => {
  const A = '4711';
  const B = '4719';
  const C = '5611';

  const prefillCiiu = async (
    scope: 'STORE' | 'ORGANIZATION',
    settings: Record<string, unknown>,
    column: string | null,
  ) => {
    const client = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          legal_name: 'Org SAS',
          tax_id: null,
          ciiu_code: scope === 'ORGANIZATION' ? column : null,
        }),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ ciiu_code: column }),
      },
      organization_settings: {
        findUnique: jest.fn().mockResolvedValue({ settings }),
      },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({ settings }),
      },
      dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
      addresses: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new FiscalStatusService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const result = await (service as any).readLegalData(
      client,
      1,
      scope === 'STORE' ? 2 : null,
      scope,
    );
    return result.prefill?.ciiu;
  };

  describe.each(['STORE', 'ORGANIZATION'] as const)('alcance %s', (scope) => {
    it('JSON ciiu=A, columna=B, settings.ica=C → A', async () => {
      expect(
        await prefillCiiu(
          scope,
          { fiscal_data: { ciiu: A }, ica: { ciiu_code: C } },
          B,
        ),
      ).toBe(A);
    });

    it('solo columna → B; solo settings.ica → C; nada → null', async () => {
      expect(await prefillCiiu(scope, { fiscal_data: {} }, B)).toBe(B);
      expect(
        await prefillCiiu(scope, { fiscal_data: {}, ica: { ciiu_code: C } }, null),
      ).toBe(C);
      expect(await prefillCiiu(scope, { fiscal_data: {} }, null)).toBeNull();
    });
  });
});
