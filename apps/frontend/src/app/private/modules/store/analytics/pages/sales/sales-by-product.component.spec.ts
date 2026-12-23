import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { AnalyticsService } from '../../services/analytics.service';
import { SalesByProductComponent } from './sales-by-product.component';

const RANGE = {
  start_date: '2026-12-01T08:00',
  end_date: '2026-12-12T18:30',
  preset: 'custom' as const,
};

describe('SalesByProductComponent (QUI-1354)', () => {
  let component: SalesByProductComponent;
  let api: jasmine.SpyObj<Pick<AnalyticsService, 'getSalesByProduct' | 'exportReport'>>;
  let save: jasmine.Spy;

  beforeEach(() => {
    const rows = Array.from({ length: 14 }, (_, i) => ({
      product_id: i + 1,
      product_name: `Producto ${i + 1}`,
      units_sold: 2,
      revenue: 100,
    }));
    api = jasmine.createSpyObj('AnalyticsService', ['getSalesByProduct', 'exportReport']);
    api.getSalesByProduct.and.returnValue(of({ data: rows } as never));
    api.exportReport.and.returnValue(of(new Blob(['x'])));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AnalyticsService, useValue: api },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
            formatChartAxis: (v: number) => `${v}`,
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({}) } },
        },
      ],
    });
    TestBed.inject(DateRangeSyncService).setDateRange(RANGE);
    save = spyOn(TestBed.inject(ReportDownloadService), 'save');
    component = TestBed.runInInjectionContext(() => new SalesByProductComponent());
    component.ngOnInit();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('las tarjetas suman todas las filas del Excel; la gráfica muestra 10', () => {
    expect(component.getTotalUnits()).toBe(28);
    expect(component.getTotalRevenue()).toBe('$1400');
    const series = (component.topProductsChartOptions().series as { data: unknown[] }[])[0];
    expect(series.data.length).toBe(10);
  });

  it('abre con el rango elegido en otra vista y descarga ese mismo rango', () => {
    expect(api.getSalesByProduct.calls.mostRecent().args[0]?.date_range).toEqual(RANGE);
    component.exportReport();
    expect(api.exportReport).toHaveBeenCalledOnceWith('sales/by-product', { date_range: RANGE });
    expect(save).toHaveBeenCalledOnceWith(
      jasmine.any(Blob),
      jasmine.objectContaining({ base: 'ventas_por_producto', range: RANGE }),
    );
  });
});
