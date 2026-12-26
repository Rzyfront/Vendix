import { ResponseService } from '@common/responses/response.service';
import { ProductTaxesController } from './product-taxes.controller';
import type { ProductTaxExcelService } from './product-tax-excel.service';
import type { ProductTaxReviewService } from './product-tax-review.service';

/**
 * `PermissionsGuard` también acepta por coincidencia de ruta y método. El
 * controller exige además el permiso por nombre.
 */
describe('ProductTaxesController: solo aplican el dueño y el contador (QUI-1209, T37.5)', () => {
  const excel = {
    preview: jest.fn().mockResolvedValue({}),
    apply: jest.fn().mockResolvedValue({}),
  };
  const review = { revertBatch: jest.fn().mockResolvedValue({}) };
  const controller = new ProductTaxesController(
    excel as unknown as ProductTaxExcelService,
    review as unknown as ProductTaxReviewService,
    new ResponseService(),
  );
  const request = (name: string, status = 'active', roles = ['manager']) => ({
    user: { roles, permissions: [{ name, status }] },
  });
  const file = { buffer: Buffer.from('') } as Express.Multer.File;
  const dto = { batch_id: 'x', items: [] };
  const BULK = 'store:products:bulk_update';
  const APPROVE = 'store:products:taxes:approve';
  const preview = (r: any) => controller.previewExcel(file, r);
  const calls = [
    ['apply', (r: any) => controller.applyExcel(dto, r), excel.apply],
    ['revert', (r: any) => controller.revert('x', r), review.revertBatch],
  ] as const;

  beforeEach(() => jest.clearAllMocks());

  it.each(calls)('%s: la edición masiva sola no basta, y dice quién puede', async (_n, run, target) => {
    for (const req of [request(BULK), request(APPROVE, 'inactive'), {}]) {
      await expect(run(req)).rejects.toMatchObject({
        errorCode: 'PROD_TAX_APPROVE_001',
        message: expect.stringContaining('Solo el dueño o el contador'),
      });
    }
    expect(target).not.toHaveBeenCalled();
  });

  it('preview: lo prepara quien edita en lista o quien aprueba', async () => {
    for (const req of [
      request('store:products:create'),
      request(BULK, 'inactive'),
      {},
    ]) {
      await expect(preview(req)).rejects.toMatchObject({
        errorCode: 'AUTH_PERM_001',
      });
    }
    expect(excel.preview).not.toHaveBeenCalled();
    await preview(request(BULK));
    await preview(request(APPROVE));
    expect(excel.preview).toHaveBeenCalledTimes(2);
  });

  it.each(calls)('%s: pasa con el permiso', async (_n, run, target) => {
    await run(request(APPROVE));
    expect(target).toHaveBeenCalledTimes(1);
  });
});
