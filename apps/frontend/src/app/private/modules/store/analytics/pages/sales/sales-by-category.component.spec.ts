import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { SalesByCategoryComponent } from './sales-by-category.component';
import { AnalyticsService } from '../../services/analytics.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { SalesByCategory } from '../../interfaces/sales-analytics.interface';

// Operating revenue of the period = 145.000 (the same "Ingresos" as Resumen de
// Ventas): three categories + the non-attributable shipping row.
const ROWS: SalesByCategory[] = [
  { category_id: 3, category_name: 'Bebidas', units_sold: 6, revenue: 54000, percentage_of_total: 37.24, attribution_policy: 'primary', attributable: true },
  { category_id: 0, category_name: 'Sin categoría', units_sold: 1, revenue: 45000, percentage_of_total: 31.03, attribution_policy: 'primary', attributable: true },
  { category_id: 7, category_name: 'Snacks', units_sold: 4, revenue: 36000, percentage_of_total: 24.83, attribution_policy: 'primary', attributable: true },
  { category_id: -1, category_name: 'Envío', units_sold: 0, revenue: 10000, percentage_of_total: 6.9, attribution_policy: 'primary', attributable: false },
];

// Real Angular signals; no Zone/fakeAsync and no chart rendering.
describe('SalesByCategoryComponent (QUI-612)', () => {
  let component: SalesByCategoryComponent;
  let api: jasmine.SpyObj<Pick<AnalyticsService, 'getSalesByCategory' | 'exportSalesAnalytics'>>;

  const build = (rows: SalesByCategory[]) => {
    api.getSalesByCategory.and.returnValue(of({ success: true, data: rows } as any));
    component = TestBed.runInInjectionContext(() => new SalesByCategoryComponent());
    component.ngOnInit();
  };

  beforeEach(() => {
    api = jasmine.createSpyObj('AnalyticsService', ['getSalesByCategory', 'exportSalesAnalytics']);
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
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({}) } } },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('pide TODAS las filas (sin limit) para que el total sea el del período', () => {
    build(ROWS);
    const query = api.getSalesByCategory.calls.mostRecent().args[0] as any;
    expect(query.limit).toBeUndefined();
    expect(query.page).toBeUndefined();
  });

  it('Total Ingresos = Σ de todas las filas, incluido el envío; los % suman 100', () => {
    build(ROWS);
    expect(component.tableTotals().revenue).toBe(145000);
    expect(component.getTotalRevenue()).toBe('$145000');
    expect(Math.abs(component.tableTotals().percentage - 100)).toBeLessThanOrEqual(0.01);
    // Unidades y conteo de categorías no cuentan la fila no atribuible.
    expect(component.tableTotals().units).toBe(11);
    expect(component.getCategoryCount()).toBe(3);
  });

  it('mantiene «Sin categoría» en la tabla aunque no esté entre las primeras', () => {
    const many: SalesByCategory[] = Array.from({ length: 12 }, (_, i) => ({
      category_id: i + 1,
      category_name: `Cat ${i + 1}`,
      units_sold: 1,
      revenue: 1000 - i,
      percentage_of_total: 8,
      attributable: true,
    }));
    many.push({ category_id: 0, category_name: 'Sin categoría', units_sold: 1, revenue: 1, percentage_of_total: 0.01, attributable: true });
    build(many);
    expect(component.chartData().length).toBe(13);
    expect(component.chartData().some((r) => r.category_id === 0)).toBeTrue();
  });

  it('dibuja una dona con el % del endpoint y agrupa en «Otras» solo en el gráfico', () => {
    const many: SalesByCategory[] = Array.from({ length: 10 }, (_, i) => ({
      category_id: i + 1,
      category_name: `Cat ${i + 1}`,
      units_sold: 1,
      revenue: 100,
      percentage_of_total: 10,
      attributable: true,
    }));
    build(many);
    const series = (component.chartOptions().series as any[])[0];
    expect(series.type).toBe('pie');
    expect(series.radius).toEqual(['45%', '70%']);
    expect(series.data.length).toBe(8);
    expect(series.data[7].name).toBe('Otras');
    expect(series.data[7].value).toBe(300);
    // La tabla no se recorta.
    expect(component.chartData().length).toBe(10);
  });

  it('declara la base y la política en la nota al pie', () => {
    build(ROWS);
    expect(component.attributionNote).toContain(
      'Participación sobre el ingreso operacional del período',
    );
    expect(component.attributionNote).toContain(
      'Cada venta se atribuye una sola vez a la categoría principal del producto (la de menor id).',
    );
    expect(component.attributionNote).toContain(
      'El envío se muestra aparte porque no pertenece a ninguna categoría.',
    );
  });
});
