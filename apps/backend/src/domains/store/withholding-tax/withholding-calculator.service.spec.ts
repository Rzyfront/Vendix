import { VendixHttpException } from 'src/common/errors';
import { WithholdingCalculatorService } from './withholding-calculator.service';

describe('WithholdingCalculatorService.getUvtValue (RQ5.3)', () => {
  const officialUvt = jest.fn();
  const service = new WithholdingCalculatorService({
    uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
    official_uvt_values: { findFirst: officialUvt },
  } as any);

  beforeEach(() => officialUvt.mockReset());

  it('returns the UVT value of the year as a number', async () => {
    officialUvt.mockResolvedValue({ year: 2026, value_cop: '52374.00' });
    await expect(service.getUvtValue(1, 2026)).resolves.toBe(52374);
  });

  it('sin UVT del año calcula con la anterior en vez de fallar (QUI-1207)', async () => {
    officialUvt.mockResolvedValue({ year: 2026, value_cop: '52374.00' });
    await expect(service.getUvtValue(1, 2027)).resolves.toBe(52374);
  });

  it('throws WHT_UVT_NOT_FOUND with the year in the message and a suggested action, never 0', async () => {
    officialUvt.mockResolvedValue(null);

    let error: VendixHttpException | undefined;
    try {
      await service.getUvtValue(1, 2027);
    } catch (e) {
      error = e as VendixHttpException;
    }

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error!.errorCode).toBe('WHT_UVT_NOT_FOUND');
    const body = error!.getResponse() as any;
    expect(body.message).toBe(
      'Aún no está disponible el valor de la UVT 2027 en Vendix. Tus retenciones de este periodo quedan pendientes y se calculan solas cuando se publique.',
    );
    expect(body.details.suggested_action).toEqual({
      label: 'Registrar UVT',
      route: '/admin/accounting/taxes/withholding',
    });
  });
});
