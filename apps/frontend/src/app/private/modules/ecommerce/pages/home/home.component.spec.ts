import { NO_ERRORS_SCHEMA } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import {
  DeferBlockBehavior,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Observable, Subject, of } from 'rxjs';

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

/**
 * QUI-1291 · la plantilla del inicio respeta el escalonado: los bloques
 * diferidos se ven como marcador hasta completar su `@defer` y luego aparecen
 * una sola vez. Los hijos se sustituyen por elementos sin comportamiento
 * (NO_ERRORS_SCHEMA) para probar solo la plantilla del inicio.
 */
describe('HomeComponent · plantilla con bloques diferidos (QUI-1291)', () => {
  async function renderHome() {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: CatalogService,
          useValue: {
            getProducts: () => of({ data: [] }),
            getPublicConfig: () => of({ data: {} }),
          },
        },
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
      deferBlockBehavior: DeferBlockBehavior.Manual,
    });
    TestBed.overrideComponent(HomeComponent, {
      set: { imports: [NgTemplateOutlet], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(HomeComponent);
    fixture.detectChanges();

    const home = fixture.componentInstance;
    const current = home.home_sections();
    home.home_sections.set({
      ...current,
      slider: { ...current.slider, enabled: false },
      welcome: { ...current.welcome, enabled: false },
      categories: { ...current.categories, enabled: true },
      brands: { ...current.brands, enabled: true },
      featured_products: { ...current.featured_products, enabled: true },
      promotions: { ...current.promotions, enabled: true },
      menus: { ...current.menus, enabled: true },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture;
  }

  const count = (host: HTMLElement, selector: string) =>
    host.querySelectorAll(selector).length;

  it('pinta 2 bloques reales y 3 marcadores; al completar, los 5 sin duplicarse', async () => {
    const fixture = await renderHome();
    const host = fixture.nativeElement as HTMLElement;

    expect(count(host, 'app-categories-showcase')).toBe(1);
    expect(count(host, 'app-brands-showcase')).toBe(1);
    expect(count(host, '.products-section')).toBe(0);
    expect(count(host, 'app-promotions-showcase')).toBe(0);
    expect(count(host, 'app-menus-showcase')).toBe(0);
    expect(count(host, '.home-section-placeholder')).toBe(3);
    // Solo «Destacados» reserva altura; promociones y cartas pueden quedar vacías.
    expect(count(host, '.home-section-placeholder--reserved')).toBe(1);

    const blocks = await fixture.getDeferBlocks();
    expect(blocks.length).toBe(3);
    for (const block of blocks) {
      await block.render(DeferBlockState.Complete);
    }
    fixture.detectChanges();

    expect(count(host, '.home-section-placeholder')).toBe(0);
    expect(count(host, 'app-categories-showcase')).toBe(1);
    expect(count(host, 'app-brands-showcase')).toBe(1);
    expect(count(host, '.products-section')).toBe(1);
    expect(count(host, 'app-promotions-showcase')).toBe(1);
    expect(count(host, 'app-menus-showcase')).toBe(1);
  });

  // «Descubre más productos» es un botón SÓLIDO con el
  // color de la tienda (variante primary de app-button), nunca outline.
  it('«Descubre más productos» usa la variante sólida (primary) del botón', async () => {
    const fixture = await renderHome();
    const home = fixture.componentInstance;
    home.featured_products.set([{ id: 1, name: 'Pan', slug: 'pan' } as never]);
    home.is_loading_featured.set(false);
    fixture.detectChanges();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    fixture.detectChanges();
    const btn = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="view-more-btn"]',
    );
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('variant')).toBe('primary');
    expect(btn!.textContent).toContain('Descubre más productos');
    // La flecha va por la propiedad del botón (slot de icono, a la derecha).
    expect(btn!.getAttribute('iconPosition')).toBe('right');
    // Misma altura que «Ver todas»: tamaño sm, texto y flecha en una línea.
    expect(btn!.getAttribute('size')).toBe('sm');
    expect(btn!.querySelector('app-icon[slot="icon"]')).not.toBeNull();
  });
});

/**
 * QUI-1310 · el inicio arma el logo del slider con la configuración de la
 * tienda en línea (`slider.profile_logo`) y el logo de la tienda.
 */
describe('HomeComponent · logo del slider (QUI-1310)', () => {
  function create(domainConfig: unknown, tenantBranding: unknown = null): HomeComponent {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: CatalogService, useValue: { getProducts: () => of({ data: [] }) } },
        { provide: CartService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: StoreUiService, useValue: {} },
        { provide: TableContextService, useValue: {} },
        {
          provide: StoreSeoService,
          useValue: { listingPage: () => null, apply: () => {}, release: () => {} },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: of(domainConfig),
            getCurrentTenantConfig: () => ({ branding: tenantBranding }),
            getCurrentStore: () => ({ name: 'Pizzería Sol' }),
          },
        },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(false) } },
        { provide: ToastService, useValue: {} },
      ],
    });
    TestBed.overrideTemplate(HomeComponent, '');
    const home = TestBed.createComponent(HomeComponent).componentInstance;
    home.loadPublicConfig();
    return home;
  }

  const withSlider = (profile_logo: unknown) => ({
    store_logo_url: 'https://cdn.test/logo.png',
    customConfig: {
      ecommerce: {
        slider: { enable: true, photos: [{ url: 'https://cdn.test/1.jpg' }], profile_logo },
      },
    },
  });

  it('apagado por defecto: sin profile_logo no hay logo', () => {
    expect(create(withSlider(undefined)).slider_profile_logo()).toBeNull();
  });

  it('activo: usa el logo de la tienda con la forma y posición configuradas', () => {
    const home = create(withSlider({ enabled: true, shape: 'rounded', position: 'right' }));
    expect(home.slider_profile_logo()).toEqual({
      url: 'https://cdn.test/logo.png',
      shape: 'rounded',
      position: 'right',
    });
    expect(home.store_name()).toBe('Pizzería Sol');
  });

  it('activo pero la tienda no tiene logo: no pinta nada (nunca el de Vendix)', () => {
    const config = withSlider({ enabled: true });
    config.store_logo_url = '';
    expect(create(config).slider_profile_logo()).toBeNull();
  });
});

/** Velocidad: los destacados se piden una vez, con el límite de la tienda. */
describe('HomeComponent · destacados sin consultas repetidas', () => {
  function open(config$: Observable<unknown>) {
    const getProducts = jasmine.createSpy('getProducts').and.returnValue(of({ data: [] }));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: CatalogService, useValue: { getProducts, getPublicConfig: () => of({ data: {} }) } },
        { provide: CartService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: StoreUiService, useValue: {} },
        { provide: TableContextService, useValue: {} },
        {
          provide: StoreSeoService,
          useValue: { listingPage: () => null, apply: () => {}, release: () => {} },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: config$,
            getCurrentTenantConfig: () => null,
            getCurrentStore: () => null,
          },
        },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(false) } },
        { provide: ToastService, useValue: {} },
      ],
    });
    TestBed.overrideTemplate(HomeComponent, '');
    TestBed.createComponent(HomeComponent).componentInstance.ngOnInit();
    return getProducts;
  }

  const config = (limit: number) => ({
    customConfig: {
      ecommerce: { home_sections: { featured_products: { enabled: true, limit } } },
    },
  });

  it('con la configuración ya disponible hace una sola consulta', () => {
    const getProducts = open(of(config(8)));
    expect(getProducts).toHaveBeenCalledTimes(1);
    expect(getProducts.calls.mostRecent().args[0].limit).toBe(8);
  });

  it('si la configuración llega después, solo repite cuando cambia lo que se pide', () => {
    const late$ = new Subject<unknown>();
    const getProducts = open(late$);
    expect(getProducts).toHaveBeenCalledTimes(1);

    late$.next(config(16));
    expect(getProducts).toHaveBeenCalledTimes(1);
    late$.next(config(4));
    expect(getProducts).toHaveBeenCalledTimes(2);
  });
});
