import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ProductsService } from '../../../../products/services/products.service';
import { UomService } from '../../../../inventory/services/uom.service';
import { Product } from '../../../../products/interfaces/product.interface';
import { RecipeIngredientsService, RecipesService } from '../../services';
import { Recipe, RecipeIngredientOption } from '../../interfaces';
import {
  RecipeFormPageComponent,
  YIELD_SEARCH_DEBOUNCE_MS,
  YIELD_SEARCH_LIMIT,
} from './recipe-form-page.component';
import { INGREDIENT_SEARCH_DEBOUNCE_MS } from '../../components/recipe-items-editor/recipe-items-editor.component';

/**
 * QUI-1212: editor de recetas en dos paneles. Cubre el layout (S1, S3, S4),
 * el selector de producto con búsqueda remota (S2) y que crear y editar
 * siguen enviando exactamente el mismo payload (S5).
 *
 * El arnés de Karma es zoneless (sin zone-testing): el tiempo del debounce se
 * controla con el reloj de Jasmine, no con `fakeAsync`.
 */
describe('RecipeFormPageComponent — QUI-1212 two-panel editor', () => {
  let fixture: ComponentFixture<RecipeFormPageComponent>;
  let getProducts: jasmine.Spy;
  let getProductById: jasmine.Spy;
  let create: jasmine.Spy;
  let update: jasmine.Spy;
  let replaceItems: jasmine.Spy;
  let getById: jasmine.Spy;
  let searchIngredients: jasmine.Spy;

  const product = (extra: Partial<Product>): Product =>
    ({
      id: 1,
      name: 'Plato',
      sku: null,
      stock_unit: 'und',
      state: 'active',
      product_type: 'prepared',
      is_batch_produced: false,
      product_variants: [],
      product_images: [],
      ...extra,
    }) as unknown as Product;

  const page = (rows: Product[]) => of({ data: rows, pagination: {} } as never);

  const recipe: Recipe = {
    id: 9,
    product_id: 30,
    product_variant_id: null,
    yield_quantity: 4,
    yield_unit: 'porción',
    waste_percent: 5,
    preparation_notes: 'Hornear 20 min',
    is_active: true,
    product: { id: 30, name: 'Lasaña', product_images: [] },
    items: [
      {
        id: 70,
        component_product_id: 500,
        quantity: 2,
        waste_percent: 10,
        waste_mode: 'percent',
        is_optional: false,
        notes: 'Picar fino',
      },
    ],
  } as unknown as Recipe;

  function setup(opts: { id?: string; query?: Record<string, string> } = {}) {
    const route = {
      snapshot: {
        paramMap: convertToParamMap(opts.id ? { id: opts.id } : {}),
        queryParamMap: convertToParamMap(opts.query ?? {}),
      },
    };
    TestBed.configureTestingModule({
      imports: [RecipeFormPageComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: route },
        { provide: ProductsService, useValue: { getProducts, getProductById } },
        {
          provide: RecipesService,
          useValue: { create, update, replaceItems, getById, restore: () => of(null) },
        },
        {
          provide: RecipeIngredientsService,
          useValue: {
            searchIngredients,
            listIngredients: (search?: string) =>
              searchIngredients(search),
          },
        },
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
        { provide: AuthFacade, useValue: { hasPermission: () => true } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']),
        },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        // app-input and the currency pipe read it; the real one needs HttpClient + NgRx.
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
          },
        },
      ],
    });
    spyOn(TestBed.inject(Router), 'navigate').and.returnValue(Promise.resolve(true));
    spyOn(TestBed.inject(Router), 'navigateByUrl').and.returnValue(Promise.resolve(true));
    fixture = TestBed.createComponent(RecipeFormPageComponent);
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const cmp = () => fixture.componentInstance;

  /** Avanza el reloj de Jasmine (debounce, halo del editor) y renderiza. */
  const advance = (ms: number) => {
    jasmine.clock().tick(ms);
    fixture.detectChanges();
  };

  afterEach(() => jasmine.clock().uninstall());

  beforeEach(() => {
    jasmine.clock().install();
    // debounceTime compares against scheduler.now() (Date.now): without a
    // mocked Date, ticking the clock never reaches the debounce target.
    jasmine.clock().mockDate(new Date(2026, 0, 1));
    getProducts = jasmine.createSpy('getProducts').and.returnValue(page([]));
    // The items editor reads each saved ingredient's unit from its detail.
    getProductById = jasmine
      .createSpy('getProductById')
      .and.returnValue(of(product({ id: 500, name: 'Harina', stock_unit: 'g' })));
    create = jasmine.createSpy('create').and.returnValue(of({ id: 41 }));
    update = jasmine.createSpy('update').and.returnValue(of({ id: 9 }));
    replaceItems = jasmine.createSpy('replaceItems').and.returnValue(of([]));
    getById = jasmine.createSpy('getById').and.returnValue(of(recipe));
    searchIngredients = jasmine
      .createSpy('searchIngredients')
      .and.returnValue(of({ items: [] as RecipeIngredientOption[], truncated: false }));
  });

  describe('layout (S1, S3, S4)', () => {
    it('renders configuration first and ingredients with notes in the second panel', () => {
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      const grid = root().querySelector('[data-testid="recipe-editor-grid"]');
      expect(grid).not.toBeNull();
      const panels = Array.from(grid!.children).map((el) => el.getAttribute('data-testid'));
      // DOM order = stacked order on tablet/phone: config, then ingredients.
      expect(panels).toEqual(['recipe-config-panel', 'recipe-items-panel']);

      const config = root().querySelector('[data-testid="recipe-config-panel"]')!;
      const right = root().querySelector('[data-testid="recipe-items-panel"]')!;
      expect(config.querySelector('app-selector[formcontrolname="yield_selection"]')).not.toBeNull();
      expect(config.querySelector('[formcontrolname="is_active"]')).not.toBeNull();
      expect(config.querySelector('[formcontrolname="preparation_notes"]')).toBeNull();

      expect(right.querySelector('app-recipe-items-editor')).not.toBeNull();
      const notes = right.querySelector('[data-testid="recipe-notes-section"]');
      expect(notes?.querySelector('[formcontrolname="preparation_notes"]')).not.toBeNull();
      // Notes go BELOW the ingredients inside the right panel.
      const editor = right.querySelector('app-recipe-items-editor')!;
      expect(editor.compareDocumentPosition(notes!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('adds and removes ingredients inside the right panel and shows the count', () => {
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();
      const right = root().querySelector('[data-testid="recipe-items-panel"]')!;
      // Visible number first; the sr-only suffix completes it for screen readers.
      const count = () =>
        (right.querySelector('[data-testid="recipe-items-count"]')?.textContent ?? '').trim().split(/\s+/)[0];
      expect(count()).toBe('0');

      (right.querySelector('[data-testid="recipe-add-item"] button') as HTMLButtonElement).click();
      advance(350);
      fixture.detectChanges();
      expect(right.querySelectorAll('[data-testid="recipe-item-row"]').length).toBe(1);
      expect(count()).toBe('1');

      // The accessible name lives on the inner <button>, not on the host.
      (right.querySelector('button[aria-label="Quitar ingrediente"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(right.querySelectorAll('[data-testid="recipe-item-row"]').length).toBe(0);
      expect(count()).toBe('0');
    });
  });

  describe('product selector with remote search (S2)', () => {
    it('loads the first page from the server with both candidate filters and merges by id', () => {
      const shared = product({ id: 1, name: 'Arepa', sku: 'ARE-1', is_batch_produced: true });
      const withVariants = product({
        id: 2,
        name: 'Pollo',
        product_variants: [{ id: 21, name: 'Picante', sku: 'POL-P' }] as never,
      });
      const batch = product({ id: 3, name: 'Salsa base', product_type: 'physical', is_batch_produced: true });
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page([shared, withVariants]) : page([shared, batch]),
      );

      setup();
      expect(cmp().isLoadingProducts()).toBeTrue();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      expect(getProducts).toHaveBeenCalledTimes(2);
      const base = { limit: YIELD_SEARCH_LIMIT, state: 'active', include_variants: true };
      expect(getProducts).toHaveBeenCalledWith({ ...base, product_type: 'prepared' });
      expect(getProducts).toHaveBeenCalledWith({ ...base, is_batch_produced: true });
      // Shared product appears once; the variantized dish never offers its base.
      expect(cmp().yieldOptions().map((o) => o.value)).toEqual(['1', '2:21', '3']);
      expect(cmp().isLoadingProducts()).toBeFalse();

      // The real searchable selector is wired in remote mode.
      const selector = root().querySelector('app-selector[formcontrolname="yield_selection"]')!;
      expect(selector.textContent).toContain('Busca un plato o sub-receta');
    });

    it('tells the user to refine when a page comes back full', () => {
      const many = Array.from({ length: YIELD_SEARCH_LIMIT }, (_, i) =>
        product({ id: 100 + i, name: `Plato ${i}` }),
      );
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page(many) : page([]),
      );
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);

      expect(cmp().yieldOptions().length).toBe(YIELD_SEARCH_LIMIT);
      const selector = root().querySelector('app-selector[formcontrolname="yield_selection"]')!;
      expect(selector.textContent).toContain('escribe el nombre o el código para afinar');
    });

    it('retries the same term after a failed search', () => {
      getProducts.and.returnValue(throwError(() => new Error('network')));
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      expect(cmp().yieldOptions()).toEqual([]);

      getProducts.calls.reset();
      getProducts.and.returnValue(page([product({ id: 4, name: 'Ajiaco' })]));
      // Reopening the panel emits '' again: it must not be swallowed.
      cmp().onYieldSearch('');
      advance(YIELD_SEARCH_DEBOUNCE_MS);

      expect(getProducts).toHaveBeenCalledTimes(2);
      expect(cmp().yieldOptions().map((o) => o.value)).toEqual(['4']);
    });

    it('does not repeat the query when the panel reopens with the same term', () => {
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      getProducts.calls.reset();
      cmp().onYieldSearch('');
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      expect(getProducts).not.toHaveBeenCalled();
    });

    it('searches the server by the typed term (name or code) after the debounce', () => {
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      getProducts.calls.reset();
      getProducts.and.returnValue(page([product({ id: 8, name: 'Lasaña', sku: 'LAS-8' })]));

      cmp().onYieldSearch('la');
      cmp().onYieldSearch('LAS-8');
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      expect(getProducts).toHaveBeenCalledTimes(2);
      expect(getProducts.calls.allArgs().every(([q]) => q.search === 'LAS-8')).toBeTrue();
      expect(cmp().yieldOptions().map((o) => o.value)).toEqual(['8']);
    });

    it('preselects a KDS deep-link dish that is not on the first page by reading its detail', () => {
      getProductById.and.returnValue(
        of(product({ id: 77, name: 'Sopa', product_variants: [{ id: 5, name: 'Grande' }] as never })),
      );
      setup({ query: { product_id: '77', product_variant_id: '5' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      expect(getProductById).toHaveBeenCalledWith(77);
      expect(cmp().form.controls.yield_selection.value).toBe('77:5');
      expect(cmp().yieldOptions()[0].label).toBe('Sopa — Grande');
      expect(cmp().submitError()).toBeNull();
    });

    it('drops the deep-link option from the list once the user picks another product', () => {
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page([product({ id: 18, name: 'Pizza' })]) : page([]),
      );
      getProductById.and.returnValue(of(product({ id: 77, name: 'Sopa' })));
      setup({ query: { product_id: '77' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      expect(cmp().yieldOptions().map((o) => o.value)).toEqual(['77', '18']);

      cmp().form.controls.yield_selection.setValue('18');
      fixture.detectChanges();
      expect(cmp().yieldOptions().map((o) => o.value)).toEqual(['18']);
    });

    it('preselects a KDS deep-link dish already on the first page without reading its detail', () => {
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page([product({ id: 15, name: 'Bandeja' })]) : page([]),
      );
      setup({ query: { product_id: '15' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);

      expect(getProductById).not.toHaveBeenCalled();
      expect(cmp().form.controls.yield_selection.value).toBe('15');
      expect(cmp().submitError()).toBeNull();
    });

    it('rejects a deep-link to an inactive dish', () => {
      getProductById.and.returnValue(of(product({ id: 77, name: 'Sopa', state: 'inactive' as never })));
      setup({ query: { product_id: '77' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);

      expect(cmp().form.controls.yield_selection.value).toBeNull();
      expect(cmp().submitError()).toContain('No se pudo preseleccionar');
    });

    it('keeps a manual pick when the deep-link detail answers later', () => {
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page([product({ id: 16, name: 'Caldo' })]) : page([]),
      );
      const detail$ = new Subject<Product>();
      getProductById.and.returnValue(detail$);
      setup({ query: { product_id: '77' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      expect(getProductById).toHaveBeenCalledWith(77);

      const control = cmp().form.controls.yield_selection;
      control.setValue('16');
      control.markAsDirty();
      detail$.next(product({ id: 77, name: 'Sopa' }));
      detail$.complete();
      fixture.detectChanges();

      expect(control.value).toBe('16');
      expect(cmp().submitError()).toBeNull();
    });

    it('rejects a deep-link to the base of a variantized dish', () => {
      getProductById.and.returnValue(
        of(product({ id: 77, name: 'Sopa', product_variants: [{ id: 5, name: 'Grande' }] as never })),
      );
      setup({ query: { product_id: '77' } });
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      expect(cmp().form.controls.yield_selection.value).toBeNull();
      expect(cmp().submitError()).toContain('No se pudo preseleccionar');
    });

    it('edit mode shows the locked recipe product without loading the catalog', () => {
      setup({ id: '9', query: { mode: 'edit' } });
      fixture.detectChanges();

      expect(getProducts).not.toHaveBeenCalled();
      expect(cmp().yieldOptions()).toEqual([
        { value: '30', label: 'Lasaña', disabled: true },
      ]);
      const selector = root().querySelector('app-selector[formcontrolname="yield_selection"]')!;
      expect(selector.textContent).toContain('Lasaña');
    });

    it('view then Editar opens the two-panel form without loading the catalog', () => {
      setup({ id: '9' });
      fixture.detectChanges();
      expect(cmp().isViewing()).toBeTrue();
      expect(root().querySelector('[data-testid="recipe-editor-grid"]')).toBeNull();

      cmp().onHeaderAction('edit');
      fixture.detectChanges();

      expect(getProducts).not.toHaveBeenCalled();
      expect(root().querySelector('[data-testid="recipe-editor-grid"]')).not.toBeNull();
      const selector = root().querySelector('app-selector[formcontrolname="yield_selection"]')!;
      expect(selector.textContent).toContain('Lasaña');
    });
  });

  describe('same payload (S5)', () => {
    it('create sends the same recipe and items payload as before', () => {
      getProducts.and.callFake((q: { product_type?: string }) =>
        q.product_type === 'prepared' ? page([product({ id: 12, name: 'Arepa' })]) : page([]),
      );
      setup();
      advance(YIELD_SEARCH_DEBOUNCE_MS);
      fixture.detectChanges();

      cmp().form.patchValue({
        yield_selection: '12',
        yield_quantity: 2,
        yield_unit: 'plato',
        waste_percent: 3,
        preparation_notes: 'Asar',
        is_active: true,
      });
      (root().querySelector('[data-testid="recipe-add-item"] button') as HTMLButtonElement).click();
      advance(350);
      cmp().itemsArray.at(0).patchValue({ component_product_id: 501, quantity: 1.5, notes: '  sin sal ' });
      cmp().submit();

      expect(create).toHaveBeenCalledOnceWith({
        product_id: 12,
        yield_quantity: 2,
        yield_unit: 'plato',
        waste_percent: 3,
        preparation_notes: 'Asar',
        is_active: true,
      });
      expect(replaceItems).toHaveBeenCalledOnceWith(41, [
        {
          id: undefined,
          component_product_id: 501,
          quantity: 1.5,
          waste_percent: 0,
          waste_mode: 'percent',
          waste_absolute: 0,
          is_optional: false,
          notes: 'sin sal',
        },
      ]);
    });

    it('edit sends the same update and items payload as before', () => {
      setup({ id: '9', query: { mode: 'edit' } });
      fixture.detectChanges();
      cmp().submit();

      expect(update).toHaveBeenCalledOnceWith(9, {
        yield_quantity: 4,
        yield_unit: 'porción',
        waste_percent: 5,
        preparation_notes: 'Hornear 20 min',
        is_active: true,
      });
      expect(replaceItems).toHaveBeenCalledOnceWith(9, [
        {
          id: 70,
          component_product_id: 500,
          quantity: 2,
          waste_percent: 10,
          waste_mode: 'percent',
          waste_absolute: 0,
          is_optional: false,
          notes: 'Picar fino',
        },
      ]);
    });
  });

  describe('saved ingredients, archived warning & remote search (QUI-1296)', () => {
    const burgerRecipe = (): Recipe =>
      ({
        id: 42,
        product_id: 30,
        product_variant_id: null,
        yield_quantity: 1,
        yield_unit: 'porción',
        waste_percent: 0,
        preparation_notes: 'Armar caliente',
        is_active: true,
        product: { id: 30, name: 'Hamburguesa Especial', product_images: [] },
        items: [
          {
            id: 1,
            component_product_id: 901,
            quantity: 1,
            waste_percent: 0,
            waste_mode: 'percent',
            is_optional: false,
            notes: null,
            component_product: {
              id: 901,
              name: 'Pan brioche',
              sku: 'PAN-1',
              state: 'active',
              stock_unit: null,
              stock_uom_id: 5,
              stock_uom: { id: 5, code: 'unit', name: 'Unidad' },
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 2,
            component_product_id: 902,
            quantity: 150,
            waste_percent: 12,
            waste_mode: 'percent',
            is_optional: false,
            notes: 'Asar término medio',
            component_product: {
              id: 902,
              name: 'Carne molida',
              sku: 'CAR-2',
              state: 'active',
              stock_unit: null,
              stock_uom_id: 1,
              stock_uom: { id: 1, code: 'g', name: 'Gramo' },
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 3,
            component_product_id: 903,
            quantity: 30,
            waste_percent: 5,
            waste_mode: 'percent',
            is_optional: true,
            notes: 'Derretir sobre la carne',
            component_product: {
              id: 903,
              name: 'Queso cheddar',
              sku: null,
              state: 'active',
              stock_unit: 'g',
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 4,
            component_product_id: 904,
            quantity: 20,
            waste_percent: 0,
            waste_mode: 'percent',
            is_optional: false,
            notes: null,
            component_product: {
              id: 904,
              name: 'Lechuga crespa',
              state: 'active',
              stock_unit: 'g',
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 5,
            component_product_id: 905,
            quantity: 25,
            waste_percent: 0,
            waste_mode: 'percent',
            is_optional: false,
            notes: null,
            component_product: {
              id: 905,
              name: 'Tomate chonto',
              state: 'active',
              stock_unit: 'g',
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 6,
            component_product_id: 906,
            quantity: 15,
            waste_percent: 0,
            waste_mode: 'percent',
            is_optional: false,
            notes: null,
            component_product: {
              id: 906,
              name: 'Salsa de la casa',
              state: 'active',
              stock_unit: 'ml',
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
          {
            id: 7,
            component_product_id: 907,
            quantity: 40,
            waste_percent: 0,
            waste_mode: 'percent',
            is_optional: false,
            notes: null,
            component_product: {
              id: 907,
              name: 'Tocineta ahumada',
              state: 'active',
              stock_unit: 'g',
              is_ingredient: false,
              is_sellable: false,
              product_images: [],
            },
          },
        ],
      }) as unknown as Recipe;

    it('shows all 7 saved ingredients (name, qty, unit, waste, optional, notes) on direct edit even when catalog search returns empty', () => {
      getById.and.returnValue(of(burgerRecipe()));
      searchIngredients.and.returnValue(of({ items: [], truncated: false }));

      setup({ id: '42', query: { mode: 'edit' } });
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      const rows = Array.from(root().querySelectorAll('[data-testid="recipe-item-row"]'));
      expect(rows.length).toBe(7);

      const expectedNames = [
        'Pan brioche (PAN-1)',
        'Carne molida (CAR-2)',
        'Queso cheddar',
        'Lechuga crespa',
        'Tomate chonto',
        'Salsa de la casa',
        'Tocineta ahumada',
      ];
      rows.forEach((row, idx) => {
        const selectorText = row.querySelector('app-selector')?.textContent ?? '';
        expect(selectorText).toContain(expectedNames[idx]);
        expect(selectorText).not.toContain('Busca un ingrediente');
      });

      // Row 1 (Carne molida): qty 150, unit g, waste 12, note
      expect(cmp().itemsArray.at(1).getRawValue()).toEqual(
        jasmine.objectContaining({
          component_product_id: 902,
          quantity: 150,
          waste_percent: 12,
          is_optional: false,
          notes: 'Asar término medio',
        }),
      );
      expect(rows[1].textContent).toContain('g');

      // Row 2 (Queso cheddar): waste 5, optional true, note
      expect(cmp().itemsArray.at(2).getRawValue()).toEqual(
        jasmine.objectContaining({
          component_product_id: 903,
          quantity: 30,
          waste_percent: 5,
          is_optional: true,
          notes: 'Derretir sobre la carne',
        }),
      );

      // No unnecessary getProductById calls when component_product was included
      expect(getProductById).not.toHaveBeenCalled();
    });

    it('shows all 7 saved ingredients identically when entering from the read ficha (Editar)', () => {
      getById.and.returnValue(of(burgerRecipe()));
      searchIngredients.and.returnValue(of({ items: [], truncated: false }));

      setup({ id: '42' });
      expect(cmp().isViewing()).toBeTrue();
      // Read ficha also displays UoM from stock_uom.code
      expect(cmp().profileRecipe()?.items[0].stock_unit).toBe('unit');
      expect(cmp().profileRecipe()?.items[1].stock_unit).toBe('g');

      cmp().onHeaderAction('edit');
      fixture.detectChanges();
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      const rows = Array.from(root().querySelectorAll('[data-testid="recipe-item-row"]'));
      expect(rows.length).toBe(7);
      expect(rows[0].querySelector('app-selector')?.textContent).toContain('Pan brioche (PAN-1)');
      expect(rows[6].querySelector('app-selector')?.textContent).toContain('Tocineta ahumada');
    });

    it('saving without changes and changing only one quantity both preserve every other ingredient intact', () => {
      getById.and.returnValue(of(burgerRecipe()));
      setup({ id: '42', query: { mode: 'edit' } });
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      // Save without changes
      cmp().submit();
      expect(replaceItems).toHaveBeenCalledTimes(1);
      const firstPayload = replaceItems.calls.mostRecent().args[1];
      expect(firstPayload.length).toBe(7);
      expect(firstPayload[2]).toEqual({
        id: 3,
        component_product_id: 903,
        quantity: 30,
        waste_percent: 5,
        waste_mode: 'percent',
        waste_absolute: 0,
        is_optional: true,
        notes: 'Derretir sobre la carne',
      });

      // Change only row 1's quantity
      replaceItems.calls.reset();
      cmp().itemsArray.at(1).controls.quantity.setValue(180);
      cmp().submit();
      const secondPayload = replaceItems.calls.mostRecent().args[1];
      expect(secondPayload.length).toBe(7);
      expect(secondPayload[1].quantity).toBe(180);
      expect(secondPayload[1].notes).toBe('Asar término medio');
      expect(secondPayload[2].is_optional).toBe(true);
      expect(secondPayload[6].component_product_id).toBe(907);
    });

    it('shows archived badge and warning for an archived ingredient while keeping its name visible', () => {
      const withArchived = burgerRecipe();
      withArchived.items = [
        {
          ...withArchived.items![0],
          component_product: {
            ...withArchived.items![0].component_product!,
            state: 'archived',
          },
        },
      ];
      getById.and.returnValue(of(withArchived));
      setup({ id: '42', query: { mode: 'edit' } });
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      const row = root().querySelector('[data-testid="recipe-item-row"]')!;
      expect(row.querySelector('app-selector')?.textContent).toContain('Pan brioche (PAN-1)');
      expect(row.querySelector('[data-testid="recipe-item-archived-badge"]')?.textContent).toContain('Archivado');
      expect(row.querySelector('[data-testid="recipe-item-archived-warning"]')?.textContent).toContain('archivado');
    });

    it('finds an ingredient beyond the first 200 products via debounced remote search without blanking other rows', () => {
      getById.and.returnValue(of(burgerRecipe()));
      const farIngredient: RecipeIngredientOption = {
        id: 9999,
        name: 'Pepinillos encurtidos',
        sku: 'PEP-9999',
        stock_unit: 'g',
        is_ingredient: true,
        is_sellable: false,
      };
      searchIngredients.and.callFake((term: string) =>
        term === 'PEP-9999'
          ? of({ items: [farIngredient], truncated: false })
          : of({ items: [], truncated: true }),
      );

      setup({ id: '42', query: { mode: 'edit' } });
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);
      expect(root().querySelector('[data-testid="recipe-ingredients-truncated"]')).not.toBeNull();

      // Add a new row and search by SKU on the server
      (root().querySelector('[data-testid="recipe-add-item"] button') as HTMLButtonElement).click();
      advance(350);

      const firstRow = root().querySelectorAll('[data-testid="recipe-item-row"]')[0];
      const trigger = firstRow.querySelector('app-selector button') as HTMLButtonElement;
      trigger.click();
      fixture.detectChanges();

      const input = firstRow.querySelector('app-selector input') as HTMLInputElement;
      input.value = 'PEP-9999';
      input.dispatchEvent(new Event('input'));
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      expect(searchIngredients).toHaveBeenCalledWith('PEP-9999', 50);
      expect(firstRow.querySelector('app-selector')?.textContent).toContain('Pepinillos encurtidos (PEP-9999)');

      // Saved row below still shows its pinned name (never blanked by the other row's search)
      const savedRow = root().querySelectorAll('[data-testid="recipe-item-row"]')[1];
      expect(savedRow.querySelector('app-selector')?.textContent).toContain('Pan brioche (PAN-1)');
    });

    it('shows loading indicator while recipe is loading and explicit error with retry on failure (never empty form)', () => {
      const pending$ = new Subject<Recipe>();
      getById.and.returnValue(pending$);

      setup({ id: '42', query: { mode: 'edit' } });
      expect(root().querySelector('[data-testid="recipe-form-loading"]')).not.toBeNull();
      expect(root().querySelector('app-recipe-items-editor')).toBeNull();

      pending$.error('Error de red al cargar');
      fixture.detectChanges();
      expect(root().querySelector('[data-testid="recipe-form-load-error"]')?.textContent).toContain(
        'Error de red al cargar',
      );
      expect(root().querySelector('app-recipe-items-editor')).toBeNull();

      // Retry succeeds and shows all 7 ingredients
      getById.and.returnValue(of(burgerRecipe()));
      (root().querySelector('[data-testid="recipe-form-load-retry"] button') as HTMLButtonElement).click();
      fixture.detectChanges();
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);
      expect(root().querySelectorAll('[data-testid="recipe-item-row"]').length).toBe(7);
    });

    it('shows explicit error with retry when ingredient search fails while keeping saved ingredients visible', () => {
      getById.and.returnValue(of(burgerRecipe()));
      searchIngredients.and.returnValue(throwError(() => new Error('500')));

      setup({ id: '42', query: { mode: 'edit' } });
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);

      expect(root().querySelector('[data-testid="recipe-ingredients-error"]')?.textContent).toContain(
        'No se pudieron cargar los insumos disponibles',
      );
      // Saved rows remain visible with their names
      const rows = root().querySelectorAll('[data-testid="recipe-item-row"]');
      expect(rows.length).toBe(7);
      expect(rows[0].querySelector('app-selector')?.textContent).toContain('Pan brioche (PAN-1)');

      // Retry recovers
      searchIngredients.and.returnValue(of({ items: [], truncated: false }));
      (root().querySelector('[data-testid="recipe-ingredients-retry"] button') as HTMLButtonElement).click();
      advance(INGREDIENT_SEARCH_DEBOUNCE_MS);
      expect(root().querySelector('[data-testid="recipe-ingredients-error"]')).toBeNull();
    });
  });
});
