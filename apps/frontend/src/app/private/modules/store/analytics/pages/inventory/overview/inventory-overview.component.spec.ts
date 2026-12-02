import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Store } from '@ngrx/store';
import { BehaviorSubject, of } from 'rxjs';
import { InventoryOverviewComponent } from './inventory-overview.component';
import * as InventorySelectors from './state/inventory-overview.selectors';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { InventorySummary } from '../../../interfaces/inventory-analytics.interface';

function buildSummary(overrides: Partial<InventorySummary> = {}): InventorySummary {
  return {
    total_sku_count: 10,
    total_stock_value: 1000,
    low_stock_count: 1,
    out_of_stock_count: 1,
    low_stock_percentage: 10,
    out_of_stock_percentage: 10,
    total_quantity_on_hand: 250000,
    skus_without_cost_layer: 0,
    coverage: {
      units_total: 250000,
      units_without_cost: 0,
      coverage_ratio: 1,
      is_authoritative: true,
    },
    as_of: '2026-08-04T15:32:00.000Z',
    timezone: 'America/Bogota',
    ...overrides,
  };
}

// Only the two computed signals of the snapshot header/warning (QUI-616).
describe('InventoryOverviewComponent snapshot computeds (QUI-616)', () => {
  let component: InventoryOverviewComponent;
  let summary$: BehaviorSubject<InventorySummary | null>;
  let currency: jasmine.SpyObj<Pick<CurrencyFormatService, 'format' | 'loadCurrency'>>;

  beforeEach(() => {
    summary$ = new BehaviorSubject<InventorySummary | null>(null);
    currency = jasmine.createSpyObj('CurrencyFormatService', ['format', 'loadCurrency']);
    currency.format.and.returnValue('$0');
    const store = {
      select: (selector: unknown) =>
        selector === InventorySelectors.selectSummary ? summary$ : of(undefined),
      dispatch: jasmine.createSpy('dispatch'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Store, useValue: store },
        { provide: CurrencyFormatService, useValue: currency },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({}) } } },
      ],
    });
    component = TestBed.runInInjectionContext(() => new InventoryOverviewComponent());
  });

  afterEach(() => TestBed.resetTestingModule());

  describe('snapshotLabel', () => {
    it('is empty without a summary', () => {
      expect(component.snapshotLabel()).toBe('');
    });

    it('is empty when as_of or timezone is missing', () => {
      summary$.next(buildSummary({ as_of: '' }));
      expect(component.snapshotLabel()).toBe('');
      summary$.next(buildSummary({ timezone: '' }));
      expect(component.snapshotLabel()).toBe('');
    });

    it('renders the instant in the STORE timezone (15:32 UTC -> 10:32 Bogotá)', () => {
      summary$.next(buildSummary());
      const label = component.snapshotLabel();
      expect(label).toContain('2026');
      expect(label).toContain('10:32');
      expect(label).not.toContain('15:32');
    });
  });

  describe('uncostedSkuText', () => {
    it('is empty without a summary or when every SKU has a cost', () => {
      expect(component.uncostedSkuText()).toBe('');
      summary$.next(buildSummary({ skus_without_cost_layer: 0 }));
      expect(component.uncostedSkuText()).toBe('');
    });

    it('uses the singular for one SKU, local thousands separators and the store currency zero', () => {
      summary$.next(
        buildSummary({
          skus_without_cost_layer: 1,
          coverage: {
            units_total: 250000,
            units_without_cost: 12345,
            coverage_ratio: 0.95,
            is_authoritative: false,
          },
        }),
      );

      expect(component.uncostedSkuText()).toBe(
        '1 SKU con existencias no tiene costo registrado (12.345 de 250.000 unidades) y entra al valor en $0. El valor en stock está subestimado hasta que se registre ese costo.',
      );
      expect(currency.format).toHaveBeenCalledWith(0, 0);
    });

    it('uses the plural for several SKUs', () => {
      summary$.next(
        buildSummary({
          skus_without_cost_layer: 3,
          coverage: {
            units_total: 40,
            units_without_cost: 7,
            coverage_ratio: 0.825,
            is_authoritative: false,
          },
        }),
      );

      expect(component.uncostedSkuText()).toBe(
        '3 SKU con existencias no tienen costo registrado (7 de 40 unidades) y entran al valor en $0. El valor en stock está subestimado hasta que se registre ese costo.',
      );
    });
  });
});
