import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { EMPTY, of } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { type VexiUiHost, VexiUiHostRegistry } from '../../../../core/services/vexi-ui-host.registry';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { Product } from './interfaces';
import { ProductsComponent } from './products.component';
import { BrandsService } from './services/brands.service';
import { CategoriesService } from './services/categories.service';
import { ProductsService } from './services/products.service';
import { readProductListReturnParams } from './utils/product-list-url.util';

@Component({ template: '' })
class EditStubComponent {}

/**
 * QUI-1331 — Como administrador de una tienda, quiero que los filtros y la
 * búsqueda de Productos se mantengan al entrar a un producto y volver, para
 * seguir trabajando sobre la misma lista sin volver a filtrar.
 */
describe('ProductsComponent · filtros en la URL (QUI-1331)', () => {
  let harness: RouterTestingHarness;
  let router: Router;
  let getProducts: jasmine.Spy;
  let vexi: VexiUiHost;

  beforeEach(async () => {
    getProducts = jasmine.createSpy('getProducts').and.callFake((query) =>
      of({
        data: [{ id: 1 }],
        pagination: { page: query.page, limit: query.limit, total: 90, totalPages: 9 },
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'admin/products', component: ProductsComponent },
          { path: 'admin/products/edit/:id', component: EditStubComponent },
        ]),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        { provide: AuthFacade, useValue: { userStore$: EMPTY, hasPermission: () => true } },
        { provide: CategoriesService, useValue: { getCategories: () => of([]), getTopSellingCategories: () => of([]) } },
        { provide: BrandsService, useValue: { getBrands: () => of([]) } },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: VexiUiHostRegistry, useValue: { register: (host: VexiUiHost) => (vexi = host), unregister: () => undefined } },
      ],
    }).overrideComponent(ProductsComponent, {
      set: {
        template: '',
        imports: [],
        providers: [{ provide: ProductsService, useValue: { getProducts } }],
      },
    });
    harness = await RouterTestingHarness.create();
    router = TestBed.inject(Router);
  });

  const open = (url: string) => harness.navigateByUrl(url, ProductsComponent);
  const lastQuery = () => getProducts.calls.mostRecent().args[0];

  it('e2-11: «Ver productos importados» pide solo los de esa importación, y Vexi al filtrar no la quita', async () => {
    const import_run = '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b';
    await open(`/admin/products?usage_nature=all&import_run=${import_run}`);
    expect(lastQuery()).toEqual({ import_run, page: 1, limit: 10 });

    await vexi.setFilter!({ category_id: 7 });
    expect(lastQuery()).toEqual(jasmine.objectContaining({ category_id: 7, import_run }));
  });

  it('al recargar con filtros en la URL, la primera carga ya va filtrada', async () => {
    await open('/admin/products?search=pan&category_id=7&page=2');

    expect(getProducts).toHaveBeenCalledTimes(1);
    expect(lastQuery()).toEqual({
      search: 'pan',
      category_id: 7,
      usage_nature: 'sale',
      page: 2,
      limit: 10,
    });
  });

  it('buscar, filtrar y paginar quedan en la URL con una sola carga por cambio', async () => {
    const list = await open('/admin/products');
    list.onSearch('pan');
    list.onFilter({ category_id: 7, usage_nature: 'sale' });
    list.changePage(3);
    await harness.fixture.whenStable();

    expect(router.url).toBe('/admin/products?search=pan&category_id=7&page=3');
    expect(getProducts).toHaveBeenCalledTimes(4);
  });

  it('entrar a un producto y volver muestra la misma lista', async () => {
    const list = await open('/admin/products');
    list.onSearch('pan');
    list.onFilter({ category_id: 7 });
    list.changePage(3);
    await harness.fixture.whenStable();
    const before = lastQuery();

    list.navigateToEditPage({ id: 5 } as Product);
    await harness.fixture.whenStable();
    const editUrl = router.parseUrl(router.url);
    expect(router.url).toContain('/admin/products/edit/5?');
    // `product_type`/`is_combo` prellenan el formulario: nunca van sueltos.
    expect(Object.keys(editUrl.queryParams)).toEqual(['fromPage', 'fromFilters']);

    await router.navigate(['/admin/products'], {
      queryParams: readProductListReturnParams(editUrl.queryParams),
    });
    await harness.fixture.whenStable();

    expect(getProducts).toHaveBeenCalledTimes(5);
    expect(lastQuery()).toEqual(before);
  });

  it('limpiar los filtros vuelve a la lista completa y deja la URL limpia', async () => {
    const list = await open('/admin/products?search=pan&category_id=7&page=2');
    list.onSearch('');
    list.onFilter({ usage_nature: 'sale' });
    await harness.fixture.whenStable();

    expect(router.url).toBe('/admin/products');
    expect(lastQuery()).toEqual({ usage_nature: 'sale', page: 1, limit: 10 });
  });

  it('si la URL cambia por fuera (menú lateral), la lista la sigue', async () => {
    const list = await open('/admin/products?search=pan');
    await router.navigateByUrl('/admin/products');

    expect(list.searchTerm).toBe('');
    expect(list.urlState()?.search).toBe('');
    expect(lastQuery()).toEqual({ usage_nature: 'sale', page: 1, limit: 10 });
  });

  it('si la última página quedó vacía, retrocede y la URL dice la página que se ve', async () => {
    getProducts.and.callFake((query) =>
      of({
        data: query.page > 2 ? [] : [{ id: 1 }],
        pagination: { page: query.page, limit: query.limit, total: 20, totalPages: 2 },
      }),
    );
    const list = await open('/admin/products?search=pan');
    list.changePage(3);
    await harness.fixture.whenStable();

    expect(lastQuery().page).toBe(2);
    expect(router.url).toBe('/admin/products?search=pan&page=2');
    expect(getProducts).toHaveBeenCalledTimes(3);
  });

  it('respeta los parámetros ajenos al listado', async () => {
    const list = await open('/admin/products?origen=menu');
    list.onSearch('pan');
    await harness.fixture.whenStable();

    expect(router.url).toBe('/admin/products?origen=menu&search=pan');
  });
});
