import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AiScanJobService } from '../../../../../../core/services/ai-scan-job.service';
import { AnalyticsService } from '../../../analytics/services/analytics.service';
import { ProductsService } from '../../services/products.service';
import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * Como dueño, al quitar una presentación que fue premio de fidelidad quiero saber
 * cuántos premios quedan sin reclamar.
 */
describe('ProductCreatePageComponent · quitar una variante con premios vivos (QUI-1492)', () => {
  const notice = 'Queda 1 premio de fidelidad sin reclamar de «Grande».';

  const remove = async (data: { loyalty_notice?: string } | null) => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AnalyticsService, useValue: {} },
        { provide: AiScanJobService, useValue: {} },
      ],
    });
    const toast = jasmine.createSpyObj('ToastService', ['success', 'warning', 'error']);
    const page = Object.assign(Object.create(ProductCreatePageComponent.prototype) as object, {
      generatedVariants: [{ id: 7, name: 'Grande' }],
      variantAttributes: [],
      removedVariantKeys: new Set<string>(),
      dialogService: { confirm: async () => true },
      productsService: TestBed.inject(ProductsService),
      toastService: toast,
    }) as unknown as { generatedVariants: unknown[]; removeVariant(index: number): Promise<void> };
    const removing = page.removeVariant(0);
    await Promise.resolve();
    TestBed.inject(HttpTestingController)
      .expectOne(({ method, url }) => method === 'DELETE' && url.endsWith('/store/products/variants/7'))
      .flush({ success: true, message: 'Eliminada', data });
    await removing;
    expect(page.generatedVariants).toEqual([]);
    expect(toast.success).toHaveBeenCalledTimes(1);
    return toast;
  };

  it('la quita y dice cuántos premios quedan', async () => {
    expect((await remove({ loyalty_notice: notice })).warning).toHaveBeenCalledOnceWith(notice);
  });

  it('sin premios vivos no avisa nada más', async () => {
    expect((await remove(null)).warning).not.toHaveBeenCalled();
  });
});
