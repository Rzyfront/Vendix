import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { Subject, of, throwError } from 'rxjs';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { DialogService, ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { CategoriesService } from '../../products/services/categories.service';
import { SerialNumbersService } from '../../serial-numbers/services/serial-numbers.service';
import { PosApiService } from '../services/pos-api.service';
import { PosCartService } from '../services/pos-cart.service';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { PosProductOptionsService } from '../services/pos-product-options.service';
import { PosProductSortPreferenceService } from '../services/pos-product-sort-preference.service';
import { PosProductService } from '../services/pos-product.service';
import { PosRestaurantIntegrationService } from '../services/pos-restaurant-integration.service';
import { PosSaleUnitService } from '../services/pos-sale-unit.service';
import { PosScaleService } from '../services/pos-scale.service';
import { PosBarcodeService } from '../services/pos-barcode.service';
import { PosDocumentSearchComponent } from './pos-document-search/pos-document-search.component';
import { PosProductSelectionComponent } from './pos-product-selection.component';

/**
 * QUI-1396 · Como cajero, quiero que el POS pida la lista de productos una sola
 * vez al abrirse, para verla antes.
 */
describe('PosProductSelectionComponent — carga inicial (QUI-1396)', () => {
  const searchProducts = jasmine.createSpy('searchProducts');
  const isRestaurantMode = signal(true);
  const sortPreference = {
    read: jasmine.createSpy('read'),
    save: jasmine.createSpy('save'),
  };

  async function mount(inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(PosProductSelectionComponent);
    for (const [name, value] of Object.entries(inputs)) {
      fixture.componentRef.setInput(name, value);
    }
    await fixture.whenStable();
    return fixture;
  }

  beforeEach(() => {
    searchProducts.calls.reset();
    sortPreference.read.and.returnValue('price_asc');
    sortPreference.save.calls.reset();
    searchProducts.and.returnValue(of({ products: [], total: 0, page: 1 }));
    const stub = (token: unknown, useValue: object = {}) => ({
      provide: token,
      useValue,
    });
    TestBed.configureTestingModule({
      imports: [PosProductSelectionComponent],
      providers: [
        provideZonelessChangeDetection(),
        stub(PosProductService, {
          searchProducts,
          getCategories: () => of([]),
          getBrands: () => of([]),
          getPosStockScope: () => 'main_location',
        }),
        stub(PosProductSortPreferenceService, sortPreference),
        stub(CategoriesService, { getTopSellingCategories: () => of([]) }),
        stub(PosApiService, { getActivePromotions: () => of([]) }),
        stub(Store, { select: () => of(null), selectSignal: () => signal(null) }),
        stub(ToastService, { error: () => undefined }),
        stub(PosRestaurantIntegrationService, {
          isRestaurantMode,
          currentTableSession: signal(null),
        }),
        stub(PosCashRegisterService, { activeSession: signal(null) }),
        stub(PosCartService, { cartState: signal(null), cartItems: signal([]) }),
        stub(DialogService),
        stub(Router),
        stub(MenuFilterService),
        stub(CurrencyFormatService),
        stub(PosScaleService, { setReadingUnit: () => undefined }),
        stub(PosSaleUnitService),
        stub(SerialNumbersService),
        stub(PosProductOptionsService),
        stub(PosBarcodeService, { enabled: () => true }),
      ],
    });
    TestBed.overrideComponent(PosProductSelectionComponent, {
      set: { template: '', imports: [] },
    });
    TestBed.overrideComponent(PosDocumentSearchComponent, {
      set: { template: '', imports: [] },
    });
  });

  it('al abrir pide la lista una sola vez, también en restaurante', async () => {
    await mount();
    expect(searchProducts).toHaveBeenCalledTimes(1);
  });

  it('al volver a montarse después de una venta tampoco la repite', async () => {
    await mount({ refreshTrigger: 3 });
    expect(searchProducts).toHaveBeenCalledTimes(1);
  });

  it('después de cada venta sí la vuelve a pedir', async () => {
    const fixture = await mount();
    fixture.componentRef.setInput('refreshTrigger', 1);
    await fixture.whenStable();
    expect(searchProducts).toHaveBeenCalledTimes(2);
  });

  it('editando un pedido la primera lista ya viene sin planes', async () => {
    await mount({ excludePlans: true });
    expect(searchProducts).toHaveBeenCalledTimes(1);
    expect(searchProducts.calls.first().args[0].exclude_plans).toBeTrue();
  });

  /**
   * QUI-1527 · Como cajero, quiero elegir en qué orden veo los productos, para
   * encontrar antes el que voy a vender.
   */
  describe('Ordenar por (QUI-1527)', () => {
    const lastFilters = () => searchProducts.calls.mostRecent().args[0];

    it('QUI-1535: de fábrica pide menor precio primero, sin anteponer nada', async () => {
      const { componentInstance: pos } = await mount();
      expect(pos.filterValues()).toEqual({ sort_by: 'price_asc' });
      expect(lastFilters().sort_by).toBe('price_asc');
      expect(lastFilters().featured_first).toBeUndefined();
      expect(lastFilters().best_selling_first).toBeUndefined();
    });

    it('QUI-1535: de fábrica, la búsqueda y la categoría también van por menor precio', async () => {
      const { componentInstance: pos } = await mount();
      pos.searchQuery.set('cafe');
      pos.loadProducts();
      expect(lastFilters()).toEqual(
        jasmine.objectContaining({ query: 'cafe', sort_by: 'price_asc' }),
      );
      pos.searchQuery.set('');
      pos.categories.set([
        { id: '', name: 'Todos', icon: 'grid' },
        { id: '7', name: 'Bebidas', icon: 'tag' },
      ]);
      pos.onCategoryPillSelected('7');
      expect(lastFilters()).toEqual(
        jasmine.objectContaining({ category: '7', sort_by: 'price_asc' }),
      );
    });

    it('«Destacados y más vendidos» conserva el orden que tenía el POS', async () => {
      sortPreference.read.and.returnValue('featured');
      await mount();
      expect(lastFilters()).toEqual(
        jasmine.objectContaining({
          featured_first: true,
          best_selling_first: true,
          sort_by: 'price_asc',
        }),
      );
    });

    it('con «Destacados y más vendidos», una búsqueda va por relevancia', async () => {
      sortPreference.read.and.returnValue('featured');
      const { componentInstance: pos } = await mount();
      pos.searchQuery.set('cafe');
      pos.loadProducts();
      expect(lastFilters().query).toBe('cafe');
      expect(lastFilters().sort_by).toBeUndefined();
      expect(lastFilters().best_selling_first).toBeUndefined();
    });

    it('al elegir un orden recarga, lo recuerda y manda también con búsqueda', async () => {
      const { componentInstance: pos } = await mount();
      pos.searchQuery.set('cafe');
      pos.onOptionsFilterChange({ sort_by: 'name_asc' });
      expect(sortPreference.save).toHaveBeenCalledOnceWith('name_asc');
      expect(lastFilters()).toEqual(
        jasmine.objectContaining({ query: 'cafe', sort_by: 'name_asc' }),
      );
      expect(lastFilters().featured_first).toBeUndefined();
    });

    it('abre con el orden recordado y limpiar filtros no lo borra', async () => {
      sortPreference.read.and.returnValue('price_desc');
      const { componentInstance: pos } = await mount();
      expect(lastFilters().sort_by).toBe('price_desc');
      pos.onClearFilters();
      expect(pos.filterValues()).toEqual({ sort_by: 'price_desc' });
      expect(lastFilters().sort_by).toBe('price_desc');
      expect(sortPreference.save).not.toHaveBeenCalled();
    });

    it('quitar el orden elegido vuelve a menor precio y se recuerda', async () => {
      sortPreference.read.and.returnValue('newest');
      const { componentInstance: pos } = await mount();
      pos.onOptionsFilterChange({ sort_by: null });
      expect(sortPreference.save).toHaveBeenCalledOnceWith('price_asc');
      expect(pos.filterValues()).toEqual({ sort_by: 'price_asc' });
      expect(lastFilters().sort_by).toBe('price_asc');
    });

    describe('Enter con un orden elegido', () => {
      const media = { id: '1', sku: 'A-120' };
      const enter = async (query: string, products: object[], total = products.length) => {
        sortPreference.read.and.returnValue('price_asc');
        searchProducts.and.returnValue(of({ products, total, page: 1 }));
        const { componentInstance: pos } = await mount();
        pos.searchQuery.set(query);
        pos.loadProducts();
        spyOn(pos, 'isProductCardUnavailable').and.returnValue(false);
        const add = spyOn(pos, 'onAddToCart').and.resolveTo();
        searchProducts.calls.reset();
        return { pos, add };
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve));

      it('agrega el código exacto y no el primero de la lista', async () => {
        const exact = { id: '2', sku: 'a-12' };
        const { pos, add } = await enter('A-12', [media, exact]);
        pos.onSearchEnter();
        expect(add).toHaveBeenCalledOnceWith(exact as never);
        expect(searchProducts).not.toHaveBeenCalled();
      });

      it('reconoce el código de una variante', async () => {
        const shirt = { id: '2', sku: 'CAM', product_variants: [{ sku: 'A-11' }, { sku: 'A-12' }] };
        const { pos, add } = await enter('A-12', [media, shirt]);
        pos.onSearchEnter();
        expect(add).toHaveBeenCalledOnceWith(shirt as never);
      });

      it('si el exacto no está cargado, lo busca por parecido antes de agregar', async () => {
        const exact = { id: '30', sku: 'A-12' };
        const { pos, add } = await enter('A-12', [media], 25);
        searchProducts.and.returnValue(of({ products: [exact], total: 25, page: 1 }));
        pos.onSearchEnter();
        pos.onSearchEnter();
        await settle();
        expect(searchProducts).toHaveBeenCalledTimes(1);
        expect(lastFilters().query).toBe('A-12');
        expect(lastFilters().sort_by).toBeUndefined();
        expect(add).toHaveBeenCalledOnceWith(exact as never);
      });

      it('QUI-1535: con el nombre exacto agrega ese producto y no uno más barato', async () => {
        const small = { id: '1', name: 'Coca Cola 250 ml', sku: 'C-250' };
        const regular = { id: '2', name: 'Coca Cola', sku: 'C-1' };
        const { pos, add } = await enter('coca cola', [small, regular]);
        pos.onSearchEnter();
        expect(add).toHaveBeenCalledOnceWith(regular as never);
      });

      it('si el texto no es un código, agrega el primero que se ve', async () => {
        const { pos, add } = await enter('media', [media], 25);
        searchProducts.and.returnValue(of({ products: [{ id: '30', sku: 'X' }], total: 25, page: 1 }));
        pos.onSearchEnter();
        await settle();
        expect(add).toHaveBeenCalledOnceWith(media as never);
      });

      it('si no se puede confirmar el código, avisa y no agrega nada', async () => {
        const { pos, add } = await enter('A-12', [media], 25);
        searchProducts.and.returnValue(throwError(() => new Error('sin red')));
        const error = spyOn(TestBed.inject(ToastService), 'error');
        pos.onSearchEnter();
        await settle();
        expect(error).toHaveBeenCalledTimes(1);
        expect(add).not.toHaveBeenCalled();
      });

      it('si el cajero cambia el texto mientras se confirma, no agrega nada', async () => {
        const { pos, add } = await enter('A-12', [media], 25);
        const reply = new Subject<object>();
        searchProducts.and.returnValue(reply);
        pos.onSearchEnter();
        pos.searchQuery.set('otro');
        reply.next({ products: [{ id: '30', sku: 'A-12' }], total: 25, page: 1 });
        await settle();
        expect(add).not.toHaveBeenCalled();
      });
    });

    it('QUI-1535: con variantes, la tarjeta muestra el precio de la más barata', async () => {
      const { componentInstance: pos } = await mount();
      const shirt = {
        final_price: 50000,
        active_promotion: { promotional_price: 25000 },
        variants_price: { price: 2500, regular_price: 5000, from: true },
      };
      expect(pos.promotionalPrice(shirt)).toBe(2500);
      expect(pos.regularPrice(shirt)).toBe(5000);
      expect(pos.hasGenuinePromotion(shirt)).toBeTrue();
      expect(pos.hasGenuinePromotion({ ...shirt, variants_price: { price: 5000, regular_price: 5000, from: true } })).toBeFalse();
      expect(pos.regularPrice({ final_price: 900 })).toBe(900);
    });

    /** QUI-1535 — ventana «Buscar productos» de la caja en tabla. */
    describe('Enter en la ventana de la caja en tabla', () => {
      const cheap = { id: '1', sku: 'A-120' };
      const exact = { id: '2', sku: 'A-12' };
      const openPicker = async (products: object[], total = products.length) => {
        searchProducts.and.returnValue(of({ products, total, page: 1 }));
        const fixture = TestBed.createComponent(PosDocumentSearchComponent);
        await fixture.whenStable();
        const picker = fixture.componentInstance;
        spyOn(picker, 'isProductCardUnavailable').and.returnValue(false);
        spyOn(picker, 'isSingleUnitPick').and.returnValue(false);
        spyOn(picker, 'maxPickQuantity').and.returnValue(null);
        picker.pickerOpen.set(true);
        picker.searchQuery.set('A-12');
        picker.loadProducts();
        return picker;
      };

      it('marca el del código escrito y no el más barato de la lista', async () => {
        const picker = await openPicker([cheap, exact]);
        expect(lastFilters().sort_by).toBe('price_asc');
        await picker.onPickerEnter();
        expect(picker.pickedQuantity(exact as never)).toBe(1);
        expect(picker.pickedQuantity(cheap as never)).toBe(0);
      });

      it('si ese código no está cargado, lo consulta antes de marcar', async () => {
        const picker = await openPicker([cheap], 25);
        searchProducts.and.returnValue(of({ products: [exact], total: 25, page: 1 }));
        await picker.onPickerEnter();
        expect(picker.pickedQuantity(exact as never)).toBe(1);
        expect(picker.pickedQuantity(cheap as never)).toBe(0);
      });
    });

    it('el contador solo dice «mejores coincidencias primero» cuando la búsqueda va por relevancia', async () => {
      sortPreference.read.and.returnValue('featured');
      searchProducts.and.returnValue(of({ products: [{ id: '1' }], total: 3, page: 1 }));
      const { componentInstance: pos } = await mount();
      pos.searchQuery.set('cafe');
      pos.loadProducts();
      expect(pos.counterText()).toBe('Mostrando 1 de 3 · mejores coincidencias primero');

      pos.onOptionsFilterChange({ sort_by: 'price_asc' });
      expect(pos.counterText()).toBe('Mostrando 1 de 3');
    });

    it('con categoría activa, el orden elegido manda y se envía junto con la categoría', async () => {
      sortPreference.read.and.returnValue('price_asc');
      const { componentInstance: pos } = await mount();
      pos.categories.set([
        { id: '', name: 'Todos', icon: 'grid' },
        { id: '7', name: 'Bebidas', icon: 'tag' },
      ]);
      pos.onCategoryPillSelected('7');
      expect(lastFilters()).toEqual(
        jasmine.objectContaining({ category: '7', sort_by: 'price_asc' }),
      );
      expect(lastFilters().featured_first).toBeUndefined();
      expect(lastFilters().best_selling_first).toBeUndefined();
    });
  });
});
