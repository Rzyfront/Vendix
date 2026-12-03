import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';
import { of } from 'rxjs';

import { SalesByDimensionReportComponent } from './sales-by-dimension-report.component';
import { AnalyticsService } from '../../../analytics/services/analytics.service';
import { SuppliersService } from '../../../inventory/services/suppliers.service';
import { BrandsService } from '../../../products/services/brands.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';

/**
 * QUI-853 — with 1-2 rows the results card is short (~160-200 px) and the
 * floating Filtros panel (~380 px) was clipped by `overflow: hidden`.
 *
 * Not provable without a real browser at each width: the visual result of the
 * panel fully visible at 1920/1440/1280/1024 px. This spec pins the two causes
 * (overflow + min height) and the viewport-fit opt-in on the dropdown.
 */
describe('SalesByDimensionReportComponent (QUI-853 filters panel clipping)', () => {
  let fixture: ComponentFixture<SalesByDimensionReportComponent>;

  async function render(dimension: 'supplier' | 'brand'): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [SalesByDimensionReportComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: { dimension }, queryParamMap: convertToParamMap({}) },
          },
        },
        {
          provide: AnalyticsService,
          useValue: {
            getSalesByDimension: () =>
              of({
                data: [{ dimension_name: 'Proveedor A', units: 1, net_sales: '1000' }],
                meta: { total: 1, totalPages: 1 },
              }),
            requestInvalidation: () => undefined,
          },
        },
        { provide: SuppliersService, useValue: { getSuppliers: () => of({ data: [] }) } },
        { provide: BrandsService, useValue: { getAllBrands: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => String(v) },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SalesByDimensionReportComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => TestBed.resetTestingModule());

  for (const dimension of ['supplier', 'brand'] as const) {
    it(`lets the Filtros panel overflow the results card with the standard min height (${dimension})`, async () => {
      await render(dimension);

      const cardDe = fixture.debugElement.query(By.directive(CardComponent));
      const card = cardDe.componentInstance as CardComponent;
      expect(card.overflow()).toBe('visible');
      expect(card.customClasses()).toContain('md:min-h-[400px]');

      const cardRoot = (cardDe.nativeElement as HTMLElement).firstElementChild as HTMLElement;
      expect(cardRoot.className).toContain('overflow-visible');
      expect(cardRoot.className).not.toContain('overflow-hidden');
      expect(cardRoot.className).toContain('md:min-h-[400px]');
    });
  }

  it('opts the report dropdown into viewport fitting', async () => {
    await render('supplier');

    const dropdown = fixture.debugElement.query(By.directive(OptionsDropdownComponent))
      .componentInstance as OptionsDropdownComponent;
    expect(dropdown.panelFit()).toBeTrue();
  });
});
