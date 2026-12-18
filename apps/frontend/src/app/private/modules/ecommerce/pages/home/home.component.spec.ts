import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { HomeComponent } from './home.component';
import { CatalogService } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { WishlistService } from '../../services/wishlist.service';
import { StoreUiService } from '../../services/store-ui.service';
import { TableContextService } from '../../services/table-context.service';
import { StoreSeoService } from '../../services/store-seo';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/**
 * QUI-1291 · lógica del escalonado del inicio: con 4 o más bloques de catálogo
 * activos, los 2 primeros se pintan de inmediato y el resto se difiere. Se
 * prueba el computed sin renderizar la plantilla (sus hijos tienen sus propias
 * dependencias), por eso se sobrescribe con una vacía.
 */
describe('HomeComponent · bloques diferidos (QUI-1291)', () => {
  function create(): HomeComponent {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: CatalogService, useValue: {} },
        { provide: CartService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: StoreUiService, useValue: {} },
        { provide: TableContextService, useValue: {} },
        {
          provide: StoreSeoService,
          useValue: { listingPage: () => null, apply: () => {}, release: () => {} },
        },
        { provide: TenantFacade, useValue: { domainConfig$: of(null) } },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(false) } },
        { provide: ToastService, useValue: {} },
      ],
    });
    TestBed.overrideTemplate(HomeComponent, '');
    return TestBed.createComponent(HomeComponent).componentInstance;
  }

  type Sections = ReturnType<HomeComponent['home_sections']>;

  function withEnabled(
    home: HomeComponent,
    enabled: Partial<Record<keyof Sections, boolean>>,
  ): void {
    const current = home.home_sections();
    const next = { ...current } as Sections;
    for (const key of Object.keys(current) as (keyof Sections)[]) {
      next[key] = { ...current[key], enabled: enabled[key] ?? false };
    }
    home.home_sections.set(next);
  }

  it('con 4 bloques de catálogo activos difiere los 2 últimos (por orden)', () => {
    const home = create();
    withEnabled(home, {
      slider: true,
      categories: true,
      brands: true,
      featured_products: true,
      menus: true,
    });

    expect([...home.deferred_home_sections()].sort()).toEqual([
      'featured_products',
      'menus',
    ]);
    // El slider (cabecera) nunca se difiere.
    expect(home.deferred_home_sections().has('slider')).toBeFalse();
  });

  it('respeta el orden del editor: los 2 primeros por sort_order quedan inmediatos', () => {
    const home = create();
    withEnabled(home, {
      categories: true,
      brands: true,
      featured_products: true,
      promotions: true,
      menus: true,
    });
    const s = home.home_sections();
    home.home_sections.set({
      ...s,
      menus: { ...s.menus, sort_order: 1 },
      promotions: { ...s.promotions, sort_order: 2 },
    });

    expect([...home.deferred_home_sections()].sort()).toEqual([
      'brands',
      'categories',
      'featured_products',
    ]);
  });

  it('con menos de 4 bloques de catálogo no difiere nada', () => {
    const home = create();
    withEnabled(home, {
      slider: true,
      welcome: true,
      categories: true,
      brands: true,
      featured_products: true,
    });

    expect(home.deferred_home_sections().size).toBe(0);
  });
});
