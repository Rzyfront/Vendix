import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { BehaviorSubject, EMPTY, of } from 'rxjs';

import { CatalogComponent } from './catalog.component';
import { CategoriesShowcaseComponent } from '../../components/categories-showcase/categories-showcase.component';
import { CatalogService } from '../../services/catalog.service';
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
 * QUI-1335 — «Ver todo» de la sección Categorías del inicio abre la página de
 * productos con TODAS las categorías arriba. Cualquier otra entrada a
 * productos se ve igual que siempre.
 */
describe('CatalogComponent — todas las categorías arriba («Ver todo»)', () => {
  let queryParams: BehaviorSubject<Params>;
  let navigate: jasmine.Spy;
  let fixture: ComponentFixture<CatalogComponent>;
  let host: HTMLElement;

  const VIEW: Params = { view: 'categories' };
  const makeCategories = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      name: `Categoría ${i + 1}`,
      slug: `categoria-${i + 1}`,
      description: null,
      image_url: null,
    }));

  const render = async (
    params: Params,
    options: { categories?: number; products?: number; menus?: boolean } = {},
  ) => {
    queryParams = new BehaviorSubject<Params>(params);
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    const products = Array.from({ length: options.products ?? 1 }, (_, i) => ({ id: i + 1 }));

    TestBed.configureTestingModule({
      imports: [CatalogComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ActivatedRoute, useValue: { queryParams, snapshot: { data: {} } } },
        { provide: Router, useValue: { navigate } },
        {
          provide: CatalogService,
          useValue: {
            getProducts: () =>
              of({
                success: true,
                data: products,
                meta: { total: products.length, total_pages: 1, page: 1 },
              }),
            getPublicConfig: () =>
              of({
                success: true,
                data: {
                  ecommerce: { home_sections: { menus: { enabled: options.menus === true } } },
                },
              }),
            getCategories: () =>
              of({ success: true, data: makeCategories(options.categories ?? 20) }),
            getBrands: () => EMPTY,
            getActivePromotions: () => EMPTY,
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
    // Plantilla real; solo se monta de verdad la vitrina de categorías.
    TestBed.overrideComponent(CatalogComponent, {
      set: { imports: [CategoriesShowcaseComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    fixture = TestBed.createComponent(CatalogComponent);
    host = fixture.nativeElement;
    await fixture.whenStable();
  };

  const goTo = async (params: Params) => {
    queryParams.next(params);
    await fixture.whenStable();
  };
  const cards = () => host.querySelectorAll<HTMLButtonElement>('.category-card');
  const showcase = () => host.querySelector('app-categories-showcase');
  const expandButton = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="categories-expand-btn"]');

  beforeEach(() => spyOn(window, 'scrollTo'));

  it('muestra todas las categorías, sin límite, y los productos debajo', async () => {
    await render(VIEW, { categories: 45 });

    expect(cards().length).toBe(45);
    const product = host.querySelector('app-product-card')!;
    expect(product).not.toBeNull();
    expect(
      showcase()!.compareDocumentPosition(product) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // El botón «Ver todo» es solo del inicio.
    expect(host.querySelector('[data-testid="see-all-btn"]')).toBeNull();
  });

  const unchanged: { name: string; params: Params }[] = [
    { name: 'por el menú', params: {} },
    { name: 'con una categoría', params: { ...VIEW, category: '3' } },
    { name: 'con una búsqueda', params: { ...VIEW, search: 'arroz' } },
    { name: 'con una marca', params: { ...VIEW, brand_ids: '2' } },
    { name: 'en la página 2', params: { ...VIEW, page: '2' } },
  ];
  for (const { name, params } of unchanged) {
    it(`${name}: productos sin categorías arriba`, async () => {
      await render(params);
      expect(showcase()).toBeNull();
      expect(host.querySelector('app-product-card')).not.toBeNull();
    });
  }

  it('tocar una categoría filtra; «atrás» vuelve a la vista con la lista como estaba', async () => {
    await render(VIEW);
    expandButton()!.click();
    await fixture.whenStable();

    cards()[2].click();
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledOnceWith(['/catalog'], { queryParams: { category: 3 } });
    expect(window.scrollTo).toHaveBeenCalled();

    await goTo({ category: '3' });
    expect(showcase()).toBeNull();
    expect(fixture.componentInstance.selected_category_ids()).toEqual([3]);

    await goTo(VIEW);
    expect(cards().length).toBe(20);
    expect(fixture.componentInstance.selected_category_ids()).toEqual([]);
    expect(expandButton()!.getAttribute('aria-expanded')).toBe('true');
  });

  it('con muchas categorías: fila deslizable que se abre completa y acceso a los productos', async () => {
    await render(VIEW, { categories: 20 });
    const section = host.querySelector('.categories-showcase')!;
    expect(section.classList).toContain('categories-showcase--row');
    expect(expandButton()!.textContent).toContain('Ver todas (20)');

    expandButton()!.click();
    await fixture.whenStable();
    expect(section.classList).not.toContain('categories-showcase--row');
    expect(expandButton()!.textContent).toContain('Ver menos');

    const header = host.querySelector<HTMLElement>('.catalog-header')!;
    const scroll = spyOn(header, 'scrollIntoView');
    host.querySelector<HTMLButtonElement>('[data-testid="go-to-products-btn"]')!.click();
    expect(scroll).toHaveBeenCalled();
  });

  it('con pocas categorías: cuadrícula simple, sin botones de más', async () => {
    await render(VIEW, { categories: 3 });
    expect(cards().length).toBe(3);
    expect(host.querySelector('.categories-showcase--row')).toBeNull();
    expect(expandButton()).toBeNull();
    expect(host.querySelector('[data-testid="go-to-products-btn"]')).toBeNull();
  });

  it('restaurante sin productos sueltos: ofrece la carta', async () => {
    await render(VIEW, { products: 0, menus: true });
    const button = host.querySelector<HTMLButtonElement>('.empty-state button')!;
    expect(button.textContent).toContain('Ver la carta');
    button.click();
    expect(navigate).toHaveBeenCalledOnceWith(['/cartas']);
  });

  it('sin productos ni carta: no ofrece limpiar filtros que no existen', async () => {
    await render(VIEW, { products: 0 });
    expect(host.querySelector('.empty-state')!.textContent).toContain(
      'Aún no hay productos disponibles',
    );
    expect(host.querySelector('.empty-state button')).toBeNull();
  });
});
