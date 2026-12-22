import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { BehaviorSubject, EMPTY, NEVER, of } from 'rxjs';

import { CatalogComponent } from './catalog.component';
import { CatalogQuery, CatalogService } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { WishlistService } from '../../services/wishlist.service';
import { StoreUiService } from '../../services/store-ui.service';
import { TableContextService } from '../../services/table-context.service';
import { PromotionsAnalyticsService } from '../../services/promotions-analytics.service';
import { StoreSeoService } from '../../services/store-seo';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/**
 * El orden y la página del catálogo viven en la URL (`sort`, `page`): así
 * «atrás» desde un producto (o «Agregar a la orden» en el detalle) vuelve a
 * la misma página y con el mismo orden. Los productos se cargan desde los
 * query params, una sola vez por cambio.
 */
describe('CatalogComponent — orden y página en la URL', () => {
  let queryParams: BehaviorSubject<Params>;
  let getProducts: jasmine.Spy;
  let navigate: jasmine.Spy;

  const render = (initial: Params = {}, data: Record<string, unknown> = {}) => {
    queryParams = new BehaviorSubject<Params>(initial);
    getProducts = jasmine.createSpy('getProducts').and.callFake((query: CatalogQuery) =>
      of({
        success: true,
        data: [],
        meta: { total: 120, total_pages: 10, page: query.page ?? 1 },
      }),
    );
    // Como el router real: mezcla los params y los publica en `queryParams`.
    navigate = jasmine
      .createSpy('navigate')
      .and.callFake((_commands: unknown[], extras: { queryParams: Params }) => {
        const merged: Params = { ...queryParams.value };
        for (const [key, value] of Object.entries(extras.queryParams)) {
          if (value === null || value === undefined) delete merged[key];
          else merged[key] = value;
        }
        queryParams.next(merged);
        return Promise.resolve(true);
      });

    TestBed.configureTestingModule({
      imports: [CatalogComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ActivatedRoute, useValue: { queryParams, snapshot: { data } } },
        { provide: Router, useValue: { navigate } },
        {
          provide: CatalogService,
          useValue: {
            getProducts,
            // Sin ajustes públicos: solo los query params disparan la carga.
            getPublicConfig: () => NEVER,
            getCategories: () => NEVER,
            getBrands: () => NEVER,
            getActivePromotions: () => NEVER,
          },
        },
        { provide: CartService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: EMPTY } },
        { provide: StoreUiService, useValue: {} },
        { provide: TableContextService, useValue: {} },
        { provide: PromotionsAnalyticsService, useValue: {} },
        {
          provide: StoreSeoService,
          useValue: { listingPage: () => null, apply: () => undefined, release: () => undefined },
        },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(false) } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null } },
        { provide: ToastService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(CatalogComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(CatalogComponent);
    fixture.componentInstance.ngOnInit();
    return fixture.componentInstance;
  };

  const lastQuery = (): CatalogQuery => getProducts.calls.mostRecent().args[0];
  const lastUrlParams = (): Params => navigate.calls.mostRecent().args[1].queryParams;

  beforeEach(() => spyOn(window, 'scrollTo'));

  it('ir a la página 2 la deja en la URL y carga los productos una sola vez', () => {
    const component = render();
    expect(getProducts).toHaveBeenCalledTimes(1);
    getProducts.calls.reset();

    component.goToPage(2);

    expect(lastUrlParams()['page']).toBe(2);
    expect(queryParams.value['page']).toBe(2);
    expect(getProducts).toHaveBeenCalledTimes(1);
    expect(lastQuery().page).toBe(2);
    expect(component.current_page()).toBe(2);
  });

  it('al volver con «?sort=price_asc&page=3» se restauran el orden y la página', () => {
    const component = render({ sort: 'price_asc', page: '3' });

    expect(component.sort_by()).toBe('price_asc');
    expect(component.current_page()).toBe(3);
    expect(getProducts).toHaveBeenCalledTimes(1);
    expect(lastQuery()).toEqual(jasmine.objectContaining({ sort_by: 'price_asc', page: 3 }));
  });

  it('en ofertas el orden por defecto de la ruta no se escribe en la URL', () => {
    const component = render({}, { defaultFilters: { has_discount: true, sort_by: 'price_asc' } });
    expect(component.sort_by()).toBe('price_asc');
    expect(lastQuery()).toEqual(
      jasmine.objectContaining({ sort_by: 'price_asc', has_discount: true }),
    );

    component.goToPage(2);
    expect(lastUrlParams()['sort']).toBeNull();
    expect(queryParams.value['sort']).toBeUndefined();
    expect(queryParams.value['page']).toBe(2);

    // Un orden distinto al de la ruta sí queda en la URL.
    component.onSortChange('newest');
    expect(queryParams.value['sort']).toBe('newest');
  });
});
