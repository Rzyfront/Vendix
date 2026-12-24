import { ResponseService } from '@common/responses/response.service';
import { ProductTaxesController } from './product-taxes.controller';
import type { ProductTaxExcelService } from './product-tax-excel.service';
import type { ProductTaxReviewService } from './product-tax-review.service';

/**
 * `PermissionsGuard` acepta por prefijo de ruta: quien solo puede crear
 * productos pasaría estos POST. El controller exige el permiso por nombre.
 */
describe('ProductTaxesController: solo aplica quien puede editar (QUI-1209)', () => {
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
  const calls = [
    ['preview', (r: any) => controller.previewExcel(file, r), excel.preview],
    ['apply', (r: any) => controller.applyExcel(dto, r), excel.apply],
    ['revert', (r: any) => controller.revert('x', r), review.revertBatch],
  ] as const;

  beforeEach(() => jest.clearAllMocks());

  it.each(calls)('%s: rechaza sin el permiso', async (_n, run, target) => {
    for (const req of [
      request('store:products:create'),
      request('store:products:bulk_update', 'inactive'),
      {},
    ]) {
      await expect(run(req)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    }
    expect(target).not.toHaveBeenCalled();
  });

  it.each(calls)('%s: pasa con el permiso', async (_n, run, target) => {
    await run(request('store:products:bulk_update'));
    expect(target).toHaveBeenCalledTimes(1);
  });
});
