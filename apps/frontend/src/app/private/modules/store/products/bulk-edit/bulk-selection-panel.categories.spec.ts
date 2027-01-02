import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { NEVER, Subject, of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreOfficialFiscalService } from '../../../../../shared/official-fiscal/store-official-fiscal.service';
import { ManufacturingPlantsService } from '../../manufacturing/services/manufacturing-plants.service';
import { UomService } from '../../inventory/services/uom.service';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import { KdsStationsService } from '../../restaurant-ops/kds/services';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { ImportRunApi } from '../../settings/imports/services/import-run.api';
import { BrandsService } from '../services/brands.service';
import { CategoriesService } from '../services/categories.service';
import { TaxesService } from '../services/taxes.service';
import {
  BulkSelectionPanelComponent,
  EMPTY_BULK_SELECTION_FILTERS,
} from './bulk-selection-panel.component';
import { BulkConfirmModalComponent } from './bulk-confirm-modal.component';
import { ProductsBulkEditPageComponent } from './products-bulk-edit-page.component';
import {
  ProductsBulkEditService,
  buildBulkSelectionQuery,
} from './products-bulk-edit.service';

/**
 * QUI-1364 — Como encargado del catálogo en Productos → Edición masiva, quiero
 * filtrar por una o varias categorías con un toque, para seleccionar y cambiar
 * de una vez todos los productos de esas categorías y ninguno más.
 */
describe('Edición masiva · filtro por categorías (QUI-1364)', () => {
  describe('panel', () => {
    let fixture: ComponentFixture<BulkSelectionPanelComponent>;
    let root: HTMLElement;

    async function setup(categories: number): Promise<void> {
      await TestBed.configureTestingModule({
        imports: [BulkSelectionPanelComponent],
        providers: [
          {
            provide: CurrencyFormatService,
            useValue: { format: (value: number) => String(value) },
          },
        ],
      }).compileComponents();
      fixture = TestBed.createComponent(BulkSelectionPanelComponent);
      fixture.componentRef.setInput(
        'categoryOptions',
        Array.from({ length: categories }, (_, i) => ({
          value: i + 1,
          label: `Categoría ${i + 1}`,
        })),
      );
      root = fixture.nativeElement as HTMLElement;
      await render();
    }
    async function render(): Promise<void> {
      fixture.detectChanges();
      await fixture.whenStable();
    }
    const tab = (id: string) =>
      root.querySelector<HTMLButtonElement>(
        `[data-testid="bulk-category-${id}"]`,
      )!;
    const tap = async (id: string) => {
      tab(id).click();
      await render();
    };
    const pressed = () =>
      Array.from(root.querySelectorAll('button.scrollable-tab'))
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.textContent!.trim());
    const filters = () => fixture.componentInstance.filters();

    it('un toque agrega, otro quita, y se ve cuáles están activas', async () => {
      await setup(3);
      expect(pressed()).toEqual(['Todas']);

      await tap('2');
      await tap('3');
      expect(filters().category_ids).toEqual([2, 3]);
      expect(pressed()).toEqual(['Categoría 2', 'Categoría 3']);

      await tap('2');
      expect(filters().category_ids).toEqual([3]);

      await tap('none');
      expect(filters().without_category).toBeTrue();
      expect(pressed()).toEqual(['Sin categoría', 'Categoría 3']);

      await tap('all');
      expect(filters()).toEqual(EMPTY_BULK_SELECTION_FILTERS);
      expect(pressed()).toEqual(['Todas']);
    });

    it('e2-11: con la importación puesta muestra su chip, y quitarlo deja los demás filtros', async () => {
      TestBed.configureTestingModule({
        providers: [
          { provide: AuthFacade, useValue: { hasPermission: () => true } },
          { provide: ImportRunApi, useValue: { get: () => of({ number: 12 }) } },
        ],
      });
      await setup(3);
      fixture.componentInstance.filters.set({ ...EMPTY_BULK_SELECTION_FILTERS, search: 'café', import_run: 'run-12' });
      await render();
      const chip = root.querySelector('app-import-run-chip')!;
      expect(chip.textContent!.trim()).toBe('Importación #12');
      chip.querySelector('button')!.click();
      await render();
      expect(root.querySelector('app-import-run-chip')).toBeNull();
      expect(filters()).toEqual({ ...EMPTY_BULK_SELECTION_FILTERS, search: 'café' });
    });

    it('se combina con los otros filtros y «Quitar filtros» limpia todo', async () => {
      await setup(12);
      fixture.componentInstance.onSearchChange('café');
      fixture.componentInstance.onStateChange('active');
      await tap('1');
      expect(filters()).toEqual({
        ...EMPTY_BULK_SELECTION_FILTERS,
        search: 'café',
        state: 'active',
        category_ids: [1],
      });

      const clear = Array.from(root.querySelectorAll('button')).find(
        (b) => b.textContent!.trim() === 'Quitar filtros',
      )!;
      clear.click();
      await render();
      expect(filters()).toEqual(EMPTY_BULK_SELECTION_FILTERS);
      expect(pressed()).toEqual(['Todas']);
      expect(fixture.componentInstance.filterForm.value.categories).toEqual([]);
    });

    it('con pocas categorías no hay buscador; con muchas se busca por nombre y queda igual que la fila', async () => {
      await setup(8);
      expect(root.querySelector('app-multi-selector')).toBeNull();

      fixture.componentRef.setInput(
        'categoryOptions',
        Array.from({ length: 30 }, (_, i) => ({
          value: i + 1,
          label: `Categoría ${i + 1}`,
        })),
      );
      await render();
      await tap('4');
      const selector = root.querySelector<HTMLElement>('app-multi-selector')!;
      expect(selector.textContent).toContain('Categoría 4');

      selector.querySelector('button')!.click();
      await render();
      const input = selector.querySelector('input')!;
      input.value = '27';
      input.dispatchEvent(new Event('input'));
      await render();
      const found = Array.from(
        selector.querySelectorAll<HTMLButtonElement>('.py-1 > button'),
      );
      expect(found.map((b) => b.textContent!.trim())).toEqual(['Categoría 27']);
      found[0].click();
      await render();
      expect(filters().category_ids).toEqual([4, 27]);
      expect(pressed()).toEqual(['Categoría 4', 'Categoría 27']);
    });
  });

  it('la lista y «Seleccionar los N» mandan exactamente los mismos filtros', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const service = TestBed.inject(ProductsBulkEditService);
    const http = TestBed.inject(HttpTestingController);
    const query = buildBulkSelectionQuery({
      ...EMPTY_BULK_SELECTION_FILTERS,
      search: 'café',
      state: 'active',
      product_types: ['physical'],
      category_ids: [3, 7],
      without_category: true,
    });
    service.getProductsPage(query).subscribe();
    service.getProductIds(query).subscribe();

    const list = http.expectOne((r) => r.url.endsWith('/store/products'));
    const ids = http.expectOne((r) => r.url.endsWith('/store/products/ids'));
    expect(ids.request.params.toString()).toBe(list.request.params.toString());
    expect(ids.request.params.get('category_ids')).toBe('3,7');
    expect(ids.request.params.get('without_category')).toBe('true');
    http.verify();
  });

  it('sin categorías elegidas no manda ningún filtro de categoría', () => {
    expect(buildBulkSelectionQuery(EMPTY_BULK_SELECTION_FILTERS)).toEqual({});
  });

  it('el modal de confirmación cerrado no lanza errores que dejen la lista a medio pintar', async () => {
    await TestBed.configureTestingModule({
      imports: [BulkConfirmModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => String(value) },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(BulkConfirmModalComponent);
    expect(() => fixture.detectChanges()).not.toThrow();
  });

  describe('página', () => {
    const RUN = '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b';

    it('una respuesta vieja no pisa la lista ni selecciona productos del filtro anterior', async () => {
      const pages: Subject<{ data: unknown[]; total: number }>[] = [];
      const ids: Subject<{ ids: number[]; total: number; capped: boolean }>[] = [];
      const bulkEdit = {
        getProductsPage: jasmine.createSpy('page').and.callFake(() => {
          pages.push(new Subject());
          return pages[pages.length - 1];
        }),
        getProductIds: jasmine.createSpy('ids').and.callFake(() => {
          ids.push(new Subject());
          return ids[ids.length - 1];
        }),
        getProductsByIds: () => of([]),
        getDataCollectionTemplates: () => of([]),
        progress: signal(null),
        resetProgress: () => undefined,
      };
      await TestBed.configureTestingModule({
        imports: [ProductsBulkEditPageComponent],
        providers: [
          { provide: ProductsBulkEditService, useValue: bulkEdit },
          {
            provide: AuthFacade,
            useValue: new Proxy(
              {},
              {
                get: (_t, key) =>
                  String(key).endsWith('$') ? NEVER : () => [],
              },
            ),
          },
          { provide: UomService, useValue: { getCatalog: () => NEVER } },
          { provide: TaxesService, useValue: { getTaxCategories: () => NEVER } },
          {
            provide: CategoriesService,
            useValue: { getAllCategories: () => of([{ id: 5, name: 'Bebidas' }]) },
          },
          { provide: BrandsService, useValue: { getAllBrands: () => NEVER } },
          {
            provide: PriceTierCacheService,
            useValue: { getActiveTiers: () => NEVER },
          },
          { provide: KdsStationsService, useValue: { listStations: () => NEVER } },
          {
            provide: KitchenTicketPrintService,
            useValue: { kitchenMode: signal('physical') },
          },
          {
            provide: ManufacturingPlantsService,
            useValue: { list: () => NEVER },
          },
          {
            provide: StoreOfficialFiscalService,
            useValue: { getTable: () => NEVER },
          },
          { provide: ToastService, useValue: { error: () => undefined } },
          { provide: Router, useValue: {} },
          // e2-11: se entra desde «Ver productos importados».
          {
            provide: ActivatedRoute,
            useValue: { snapshot: { queryParams: { fromPage: '1', fromFilters: `usage_nature=all&import_run=${RUN}` } } },
          },
        ],
      })
        .overrideComponent(ProductsBulkEditPageComponent, {
          set: { template: '', imports: [] },
        })
        .compileComponents();
      const page = TestBed.createComponent(
        ProductsBulkEditPageComponent,
      ).componentInstance;
      expect(page.categoryOptions()).toEqual([{ value: 5, label: 'Bebidas' }]);
      // QUI-1518 — los campos siguen el modo de cocina de la tienda.
      expect(page.fieldContext().kitchenMode).toBe('physical');
      expect(page.filterCatalogs().kitchenMode).toBe('physical');

      page.onSelectAllFiltered();
      expect(bulkEdit.getProductIds).toHaveBeenCalledOnceWith({ import_run: RUN });
      expect(bulkEdit.getProductsPage).toHaveBeenCalledWith(jasmine.objectContaining({ import_run: RUN }));
      page.onFiltersChanged({
        ...EMPTY_BULK_SELECTION_FILTERS,
        category_ids: [5],
      });
      expect(page.pickingAll()).toBeFalse();
      ids[0].next({ ids: [1, 2, 3], total: 3, capped: false });
      expect(page.selectedIds().size).toBe(0);

      pages[1].next({ data: [], total: 1 });
      pages[0].next({ data: [], total: 500 });
      expect(page.totalItems()).toBe(1);

      page.onSelectAllFiltered();
      expect(bulkEdit.getProductIds).toHaveBeenCalledWith({ category_ids: [5] });
      ids[1].next({ ids: [9], total: 1, capped: false });
      expect([...page.selectedIds()]).toEqual([9]);
    });
  });
});
