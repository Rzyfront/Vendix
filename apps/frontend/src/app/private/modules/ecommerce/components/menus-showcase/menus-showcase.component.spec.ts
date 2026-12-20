import { Pipe, PipeTransform, signal } from '@angular/core';
import {
  ComponentFixture,
  DeferBlockBehavior,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter, RouterLink } from '@angular/router';
import { Observable, of, Subject, throwError } from 'rxjs';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import {
  EAGER_DISHES,
  EAGER_SECTIONS,
  LOADING_SKELETON_CARDS,
  MenusShowcaseComponent,
} from './menus-showcase.component';
import {
  CatalogService,
  MenuItem,
  MenuSection,
  PublicMenu,
  PublicMenusResponse,
} from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { WishlistService } from '../../services/wishlist.service';
import { TableContextService } from '../../services/table-context.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';

/** Sustituto del CurrencyPipe real (que depende del store de tenant). */
@Pipe({ name: 'currency', standalone: true })
class StubCurrencyPipe implements PipeTransform {
  transform(value: unknown): string {
    return String(value ?? '');
  }
}

/** Carta disponible con `sectionCount` secciones de `perSection` platos. */
function makeBigMenu(
  id: number,
  sectionCount: number,
  perSection: number,
): PublicMenu {
  const sections: MenuSection[] = [];
  for (let s = 1; s <= sectionCount; s++) {
    const items: MenuItem[] = [];
    for (let i = 1; i <= perSection; i++) {
      items.push(makeItem(id * 1000 + s * 100 + i, { is_available_now: true }));
    }
    sections.push({
      id: id * 100 + s,
      name: `Sección ${s}`,
      sort_order: s,
      is_available_now: true,
      next_available: null,
      availability_windows: [],
      items,
    });
  }
  return {
    id,
    name: `Carta ${id}`,
    is_active: true,
    is_available_now: true,
    next_available: null,
    availability_windows: [],
    sections,
  };
}

/** Minimal product shape attached to each item (only fields the showcase reads). */
function makeItem(
  id: number,
  opts: Partial<Pick<MenuItem, 'is_available_now' | 'next_available'>> = {},
): MenuItem {
  return {
    id,
    product_id: id * 10,
    sort_order: 0,
    is_available_now: opts.is_available_now ?? true,
    next_available: opts.next_available ?? null,
    product: {
      id: id * 10,
      name: `Plato ${id}`,
      slug: `plato-${id}`,
      base_price: 10000,
      sale_price: null,
      is_on_sale: false,
      is_combo: false,
      has_variants: false,
      variant_count: 0,
      image_url: null,
    },
  };
}

function makeMenu(
  id: number,
  opts: {
    is_active?: boolean;
    is_available_now?: boolean;
    next_available?: MenuItem['next_available'];
    items?: MenuItem[];
  } = {},
): PublicMenu {
  const items = opts.items ?? [];
  return {
    id,
    name: `Carta ${id}`,
    is_active: opts.is_active ?? true,
    is_available_now: opts.is_available_now ?? false,
    next_available: opts.next_available ?? null,
    availability_windows: [],
    sections: items.length
      ? [
          {
            id: id * 100,
            name: 'Sección 1',
            sort_order: 0,
            is_available_now: opts.is_available_now ?? false,
            next_available: null,
            availability_windows: [],
            items,
          },
        ]
      : [],
  };
}

function makeResponse(
  now: { day_of_week: number; minutes: number },
  menus: PublicMenu[],
): { success: boolean; data: PublicMenusResponse } {
  return {
    success: true,
    data: { store_timezone: 'America/Bogota', now, menus },
  };
}

describe('MenusShowcaseComponent', () => {
  let fixture: ComponentFixture<MenusShowcaseComponent>;
  let component: MenusShowcaseComponent;
  let getMenus$: { success: boolean; data: PublicMenusResponse };

  function configureWith(menus: PublicMenu[], now: { day_of_week: number; minutes: number }): void {
    getMenus$ = makeResponse(now, menus);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CatalogService,
          useValue: { getMenus: () => of(getMenus$) },
        },
        { provide: CartService, useValue: {} },
        { provide: EcommerceProductOptionsService, useValue: { hasOptions: () => false } },
        { provide: ToastService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: TableContextService, useValue: { isOpenTab: signal(false), isActive: signal(false), hideDineInPurchase: signal(false) } },
      ],
    });
    fixture = TestBed.createComponent(MenusShowcaseComponent);
    component = fixture.componentInstance;
    // Lógica-only: disparar ngOnInit a mano evita renderizar el template (que
    // usa CurrencyPipe → CurrencyFormatService → HttpClient) y aisla el spec a
    // los computed signals. `of(...)` es síncrono, así los signals quedan listos.
    component.ngOnInit();
  }

  it('(a) renderiza un bloque por carta disponible', () => {
    const now = { day_of_week: 2, minutes: 600 };
    const m1 = makeMenu(1, {
      is_available_now: true,
      items: [makeItem(11, { is_available_now: true }), makeItem(12, { is_available_now: true })],
    });
    const m2 = makeMenu(2, {
      is_available_now: true,
      items: [makeItem(21, { is_available_now: true })],
    });
    // Carta 3 cerrada → no debe aparecer en renderCartas
    const m3 = makeMenu(3, {
      is_available_now: false,
      next_available: { day_of_week: 3, start_time: '08:00' },
      items: [makeItem(31, { is_available_now: false })],
    });
    configureWith([m1, m2, m3], now);

    expect(component.renderCartas().length).toBe(2);
    expect(component.renderCartas()[0].menu.id).toBe(1);
    expect(component.renderCartas()[0].sections[0].dishes.length).toBe(2);
    expect(component.renderCartas()[1].menu.id).toBe(2);
    expect(component.showFallback()).toBeFalse();
  });

  it('(b) fallback elige la carta con menor delta incluyendo wrap semanal', () => {
    // Lunes mediodía: day_of_week=1, minutes=720
    const now = { day_of_week: 1, minutes: 720 };
    // Carta A: cierra ahora, reapertura hoy Lunes 18:00 → delta 360
    const a = makeMenu(10, {
      is_available_now: false,
      next_available: { day_of_week: 1, start_time: '18:00' },
      items: [makeItem(101, { is_available_now: false })],
    });
    // Carta B: reapertura Domingo (day 0) 12:00 → dayDiff=6 → delta 8640
    // (un día "anterior" en la semana ⇒ delta MAYOR por wrap, no menor)
    const b = makeMenu(20, {
      is_available_now: false,
      next_available: { day_of_week: 0, start_time: '12:00' },
      items: [makeItem(201, { is_available_now: false })],
    });
    // Carta C: reapertura Martes (day 2) 08:00 → dayDiff=1 → delta 1200
    const c = makeMenu(30, {
      is_available_now: false,
      next_available: { day_of_week: 2, start_time: '08:00' },
      items: [makeItem(301, { is_available_now: false })],
    });
    configureWith([a, b, c], now);

    expect(component.renderCartas().length).toBe(0);
    expect(component.showFallback()).toBeTrue();
    // Menor delta = A (360) < C (1200) < B (8640)
    expect(component.fallbackMenu()?.menu.id).toBe(10);
  });

  it('(c) sin cartas → sin fallback y sección vacía', () => {
    configureWith([], { day_of_week: 1, minutes: 0 });

    expect(component.renderCartas().length).toBe(0);
    expect(component.fallbackMenu()).toBeNull();
    expect(component.showFallback()).toBeFalse();
  });

  it('(d) QUI-1291: carta de 3 secciones y 21 platos se muestra completa, sin tope de 8', () => {
    configureWith([makeBigMenu(1, 3, 7)], { day_of_week: 2, minutes: 600 });

    const [carta] = component.renderCartas();
    expect(carta.sections.map((s) => s.name)).toEqual([
      'Sección 1',
      'Sección 2',
      'Sección 3',
    ]);
    const total = carta.sections.reduce((n, s) => n + s.dishes.length, 0);
    expect(total).toBe(21);
    // Carta pequeña (≤ 4 secciones): todo se pinta de una vez.
    expect(carta.sections.every((s) => s.eager)).toBeTrue();
  });

  it('(e) QUI-1291: carta de 9 secciones → 4 inmediatas y 5 diferidas', () => {
    configureWith([makeBigMenu(1, 9, 3)], { day_of_week: 2, minutes: 600 });

    const sections = component.renderCartas()[0].sections;
    expect(sections.length).toBe(9);
    expect(sections.filter((s) => s.eager).length).toBe(EAGER_SECTIONS);
    expect(sections.slice(0, 4).every((s) => s.eager)).toBeTrue();
    expect(sections.slice(4).some((s) => s.eager)).toBeFalse();
  });

  it('(f) QUI-1291: el tope de 4 secciones inmediatas cuenta a lo largo de las cartas', () => {
    configureWith(
      [makeBigMenu(1, 3, 2), makeBigMenu(2, 3, 2)],
      { day_of_week: 2, minutes: 600 },
    );

    const eager = component
      .renderCartas()
      .flatMap((c) => c.sections)
      .map((s) => s.eager);
    expect(eager).toEqual([true, true, true, true, false, false]);
  });

  it('(h) QUI-1291: 4 secciones de 25 platos → solo la primera inmediata (tope de platos)', () => {
    configureWith([makeBigMenu(1, 4, 25)], { day_of_week: 2, minutes: 600 });

    const eager = component.renderCartas()[0].sections.map((s) => s.eager);
    expect(eager).toEqual([true, false, false, false]);
  });

  it('(i) QUI-1291: desde la primera sección diferida, las siguientes también (orden)', () => {
    const menu = makeBigMenu(1, 3, 2);
    menu.sections[0].items = makeBigMenu(9, 1, 10).sections[0].items;
    menu.sections[1].items = makeBigMenu(8, 1, EAGER_DISHES).sections[0].items;
    configureWith([menu], { day_of_week: 2, minutes: 600 });

    // 10 + 24 > 24 → la 2.ª se difiere; la 3.ª (2 platos) también, para no
    // pintarse antes que la 2.ª.
    const eager = component.renderCartas()[0].sections.map((s) => s.eager);
    expect(eager).toEqual([true, false, false]);
  });

  it('(g) QUI-1291: el fallback (sin carta disponible) conserva el tope `limit`', () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      makeItem(500 + i, { is_available_now: false }),
    );
    const closed = makeMenu(5, {
      is_available_now: false,
      next_available: { day_of_week: 3, start_time: '08:00' },
      items,
    });
    configureWith([closed], { day_of_week: 2, minutes: 600 });

    expect(component.renderCartas().length).toBe(0);
    expect(component.fallbackMenu()?.dishes.length).toBe(8);
  });
});

describe('MenusShowcaseComponent · render con carga diferida (QUI-1291)', () => {
  let fixture: ComponentFixture<MenusShowcaseComponent>;

  async function render(
    menus: PublicMenu[],
    response$?: Observable<{ success: boolean; data: PublicMenusResponse }>,
    table = { isOpenTab: signal(false), isAddingOrder: signal(false) },
  ): Promise<void> {
    TestBed.configureTestingModule({
      imports: [MenusShowcaseComponent],
      providers: [
        provideRouter([]),
        {
          provide: CatalogService,
          useValue: {
            getMenus: () =>
              response$ ??
              of(makeResponse({ day_of_week: 2, minutes: 600 }, menus)),
          },
        },
        { provide: CartService, useValue: {} },
        { provide: EcommerceProductOptionsService, useValue: { hasOptions: () => false } },
        { provide: ToastService, useValue: {} },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        {
          provide: TableContextService,
          useValue: {
            hideDineInPurchase: signal(false),
            isActive: signal(false),
            ...table,
          },
        },
      ],
      deferBlockBehavior: DeferBlockBehavior.Manual,
    });
    TestBed.overrideComponent(MenusShowcaseComponent, {
      remove: { imports: [CurrencyPipe] },
      add: { imports: [StubCurrencyPipe] },
    });
    fixture = TestBed.createComponent(MenusShowcaseComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const realSections = () =>
    fixture.nativeElement.querySelectorAll(
      '.carta-section:not(.carta-section--placeholder)',
    ).length;
  const placeholders = () =>
    fixture.nativeElement.querySelectorAll('.carta-section--placeholder').length;
  const dishCards = () =>
    fixture.nativeElement.querySelectorAll('.dish-card').length;

  it('carta de 9 secciones: 4 secciones reales + 5 placeholders; al cargar, las 9', async () => {
    await render([makeBigMenu(1, 9, 5)]);

    expect(realSections()).toBe(4);
    expect(placeholders()).toBe(5);
    expect(dishCards()).toBe(20);
    // El placeholder conserva el nombre y una tarjeta-esqueleto por plato
    // (misma grilla) para reservar la altura.
    expect(
      fixture.nativeElement.querySelectorAll('.dish-skeleton').length,
    ).toBe(25);

    const blocks = await fixture.getDeferBlocks();
    expect(blocks.length).toBe(5);
    for (const block of blocks) {
      await block.render(DeferBlockState.Complete);
    }
    fixture.detectChanges();

    expect(realSections()).toBe(9);
    expect(placeholders()).toBe(0);
    expect(dishCards()).toBe(45);
  });

  it('carta de 3 secciones y 20 platos: todo de una vez, sin bloques diferidos', async () => {
    const menu = makeBigMenu(1, 3, 7);
    menu.sections[2].items = menu.sections[2].items.slice(0, 6);
    await render([menu]);

    expect(realSections()).toBe(3);
    expect(placeholders()).toBe(0);
    expect(dishCards()).toBe(20);
    expect((await fixture.getDeferBlocks()).length).toBe(0);
    const names = Array.from(
      fixture.nativeElement.querySelectorAll('.carta-section__name'),
    ).map((el) => (el as HTMLElement).textContent?.trim());
    expect(names).toEqual(['Sección 1', 'Sección 2', 'Sección 3']);
  });

  it('medición: 4 secciones de 25 platos → 25 tarjetas iniciales (no 100); al cargar, 100', async () => {
    await render([makeBigMenu(1, 4, 25)]);

    // Tarjetas reales en el primer render: solo la 1.ª sección (25 ≤ tope
    // efectivo); sin el tope de platos serían 100.
    expect(dishCards()).toBe(25);
    expect(realSections()).toBe(1);
    expect(placeholders()).toBe(3);

    const blocks = await fixture.getDeferBlocks();
    for (const block of blocks) {
      await block.render(DeferBlockState.Complete);
    }
    fixture.detectChanges();
    expect(dishCards()).toBe(100);
  });

  it('mientras carga /menus pinta su esqueleto (altura estable) y luego la carta', async () => {
    const response$ = new Subject<{
      success: boolean;
      data: PublicMenusResponse;
    }>();
    await render([], response$);

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.menus-section--loading')).not.toBeNull();
    expect(host.querySelectorAll('.dish-skeleton').length).toBe(
      LOADING_SKELETON_CARDS,
    );

    response$.next(
      makeResponse({ day_of_week: 2, minutes: 600 }, [makeBigMenu(1, 2, 3)]),
    );
    fixture.detectChanges();

    expect(host.querySelector('.menus-section--loading')).toBeNull();
    expect(dishCards()).toBe(6);
  });

  it('si /menus no trae cartas, el esqueleto desaparece y no queda nada', async () => {
    const response$ = new Subject<{
      success: boolean;
      data: PublicMenusResponse;
    }>();
    await render([], response$);
    response$.next(makeResponse({ day_of_week: 2, minutes: 600 }, []));
    fixture.detectChanges();

    expect(
      (fixture.nativeElement as HTMLElement).querySelector('section'),
    ).toBeNull();
  });

  it('mesa: los botones rápidos se marcan desactivados mientras se envía un plato', async () => {
    const table = { isOpenTab: signal(true), isAddingOrder: signal(false) };
    await render([makeBigMenu(1, 1, 2)], undefined, table);
    const disabled = () =>
      fixture.nativeElement.querySelectorAll(
        '.dish-quick-btn[aria-disabled="true"]',
      ).length;
    expect(disabled()).toBe(0);
    table.isAddingOrder.set(true);
    fixture.detectChanges();
    expect(disabled()).toBe(2);
    table.isAddingOrder.set(false);
    fixture.detectChanges();
    expect(disabled()).toBe(0);
  });

  it('QUI-1309: la tarjeta del plato es un botón (no un enlace al detalle) y el ojo abre el detalle', async () => {
    await render([makeBigMenu(1, 1, 2)]);
    const el = fixture.nativeElement as HTMLElement;

    const cards = Array.from(el.querySelectorAll('.dish-card'));
    expect(cards.length).toBe(2);
    cards.forEach((card) => {
      expect(card.tagName).toBe('ARTICLE');
      expect(card.hasAttribute('href')).toBeFalse();
    });
    const hits = Array.from(el.querySelectorAll<HTMLButtonElement>('[data-testid="dish-card-hit"]'));
    expect(hits.length).toBe(2);
    expect(hits[0].type).toBe('button');
    expect(hits[0].getAttribute('aria-label')).toBe('Agregar a la orden: Plato 1101');
    expect(hits[0].children.length).toBe(0);

    const eyes = Array.from(el.querySelectorAll('[data-testid="dish-view-detail-btn"]'));
    expect(eyes.length).toBe(2);
    expect(eyes[0].getAttribute('aria-label')).toBe('Ver detalle de Plato 1101');
    // El ojo es un enlace real (otra pestaña, pulsación larga, rastreable).
    expect(eyes[0].tagName).toBe('A');
    expect(eyes[0].getAttribute('href')).toBe('/products/plato-1101');
  });

  it('QUI-1309: en la cuenta de mesa, la tarjeta es «Ver detalle» y el botón sigue siendo «Agregar a mi cuenta»', async () => {
    const table = { isOpenTab: signal(true), isAddingOrder: signal(false) };
    await render([makeBigMenu(1, 1, 2)], undefined, table);
    const el = fixture.nativeElement as HTMLElement;
    const hit = el.querySelector<HTMLButtonElement>('[data-testid="dish-card-hit"]')!;
    expect(hit.getAttribute('aria-label')).toBe('Ver detalle de Plato 1101');
    expect(hit.getAttribute('aria-haspopup')).toBeNull();
    expect(el.querySelector('.dish-quick-btn')!.getAttribute('aria-label')).toBe(
      'Agregar a mi cuenta',
    );
    // La tarjeta no agrega: no se marca ocupada mientras se envía un plato.
    table.isAddingOrder.set(true);
    fixture.detectChanges();
    expect(
      el.querySelectorAll('[data-testid="dish-card-hit"][aria-disabled="true"]').length,
    ).toBe(0);
  });

  it('«Ver nuestras cartas» lleva a /cartas', async () => {
    await render([makeBigMenu(1, 2, 2)]);

    const cta = fixture.debugElement
      .queryAll(By.directive(RouterLink))
      .find((de) =>
        (de.nativeElement as HTMLElement).textContent?.includes(
          'Ver nuestras cartas',
        ),
      );
    expect(cta).withContext('botón Ver nuestras cartas').toBeTruthy();
    expect(cta!.injector.get(RouterLink).urlTree?.toString()).toBe('/cartas');
  });
});

describe('MenusShowcaseComponent — botón «Agregar» de los platos (QUI-1290)', () => {
  let component: MenusShowcaseComponent;
  let router: Router;
  let addProduct: jasmine.Spy;
  let hasOptions: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let toastError: jasmine.Spy;
  const isActive = signal(false);
  const isOpenTab = signal(false);
  const isAddingOrder = signal(false);
  const hideDineInPurchase = signal(false);

  beforeEach(() => {
    isActive.set(false);
    isOpenTab.set(false);
    isAddingOrder.set(false);
    hideDineInPurchase.set(false);
    toastError = jasmine.createSpy('error');
    addProduct = jasmine.createSpy('addProduct').and.returnValue(of({ success: true }));
    hasOptions = jasmine.createSpy('hasOptions').and.returnValue(false);
    toastSuccess = jasmine.createSpy('success');
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CatalogService, useValue: { getMenus: () => of(makeResponse({ day_of_week: 1, minutes: 0 }, [])) } },
        { provide: CartService, useValue: { addProduct } },
        { provide: EcommerceProductOptionsService, useValue: { hasOptions } },
        { provide: ToastService, useValue: { success: toastSuccess, error: toastError } },
        { provide: WishlistService, useValue: { wishlist$: of(null) } },
        { provide: TableContextService, useValue: { isOpenTab, isActive, isAddingOrder, hideDineInPurchase } },
      ],
    });
    router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    component = TestBed.createComponent(MenusShowcaseComponent).componentInstance;
  });

  it('el texto es siempre «Agregar a la orden»', () => {
    expect(component.quickLabel()).toBe('Agregar a la orden');
  });

  it('plato simple: agrega y confirma sin abrir el detalle', () => {
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledWith('Plato agregado a la orden');
  });

  it('mesa activa sin cuenta abierta (addProduct no agrega): no confirma', () => {
    isActive.set(true);
    addProduct.and.returnValue(undefined);
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('mesa con cuenta abierta: envía el pedido una vez y deja el aviso a addProduct', () => {
    isOpenTab.set(true);
    isActive.set(true);
    let sent = 0;
    addProduct.and.returnValue(
      new Observable((observer) => {
        sent++;
        observer.next({ success: true });
        observer.complete();
      }),
    );
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(sent).toBe(1);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('mesa: mientras se envía un plato, los demás botones esperan; fuera de la mesa no', () => {
    isAddingOrder.set(true);
    expect(component.quickAddBusy()).toBeFalse();
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(1);

    isOpenTab.set(true);
    isActive.set(true);
    expect(component.quickAddBusy()).toBeTrue();
    const click = new Event('click', { cancelable: true });
    component.onQuickAdd(click, makeItem(2));
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(click.defaultPrevented).toBeTrue(); // tampoco abre el detalle

    isAddingOrder.set(false);
    component.onQuickAdd(new Event('click'), makeItem(2));
    expect(addProduct).toHaveBeenCalledTimes(2);
  });

  it('si el servidor rechaza, avisa el error y no confirma', () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    component.onQuickAdd(new Event('click'), makeItem(1));
    expect(toastError).toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('plato con variantes: abre el selector, no agrega ni navega', () => {
    const item = makeItem(2);
    item.product!.has_variants = true;
    component.onQuickAdd(new Event('click'), item);
    expect(component.selectorSlug()).toBe('plato-2');
    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('plato con adiciones obligatorias: abre el selector para elegirlas', () => {
    hasOptions.and.returnValue(true);
    component.onQuickAdd(new Event('click'), makeItem(3));
    expect(component.selectorSlug()).toBe('plato-3');
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('plato agotado: no se agrega', () => {
    const item = { ...makeItem(4), is_sold_out: true } as MenuItem;
    component.onQuickAdd(new Event('click'), item);
    expect(addProduct).not.toHaveBeenCalled();
    expect(component.selectorSlug()).toBeNull();
  });

  it('QUI-1309: tocar la tarjeta de un plato simple agrega y confirma sin abrir el detalle', () => {
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
    expect(toastSuccess).toHaveBeenCalledWith('Plato agregado a la orden');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: tocar la tarjeta de un plato con variantes abre el selector en la lista', () => {
    const item = makeItem(2);
    item.product!.has_variants = true;
    component.onCardClick(new Event('click'), item);
    expect(component.selectorSlug()).toBe('plato-2');
    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('QUI-1309: un doble toque mientras se agrega no agrega dos veces', () => {
    const pending = new Subject<{ success: boolean }>();
    addProduct.and.returnValue(pending.asObservable());

    component.onCardClick(new Event('click'), makeItem(1));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(component.quickAddBusy()).toBeTrue();

    pending.next({ success: true });
    pending.complete();
    expect(component.quickAddBusy()).toBeFalse();
    expect(toastSuccess).toHaveBeenCalledTimes(1);

    addProduct.and.returnValue(of({ success: true }));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(addProduct).toHaveBeenCalledTimes(2);
  });

  it('QUI-1309: si el agregado falla, el plato vuelve a quedar disponible', () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    component.onCardClick(new Event('click'), makeItem(1));
    expect(toastError).toHaveBeenCalled();
    expect(component.quickAddBusy()).toBeFalse();
  });

  it('QUI-1309: abrir el detalle (respaldo de la tarjeta) no agrega', () => {
    component.onViewDetail(new Event('click'), makeItem(5));
    expect(router.navigate).toHaveBeenCalledOnceWith(['/products', 'plato-5']);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: plato fuera de horario o mesa sin compra: la tarjeta abre el detalle, no agrega', () => {
    const offSchedule = makeItem(6, { is_available_now: false });
    expect(component.dishCardLabel(offSchedule)).toBe('Ver detalle de Plato 6');
    component.onCardClick(new Event('click'), offSchedule);
    expect(router.navigate).toHaveBeenCalledWith(['/products', 'plato-6']);

    hideDineInPurchase.set(true);
    component.onCardClick(new Event('click'), makeItem(7));
    expect(router.navigate).toHaveBeenCalledWith(['/products', 'plato-7']);
    expect(addProduct).not.toHaveBeenCalled();
  });

  it('QUI-1309: cuenta de mesa por QR: la tarjeta abre el detalle y no envía el plato; el botón sí lo agrega', () => {
    isOpenTab.set(true);
    isActive.set(true);
    const simple = makeItem(1);
    expect(component.canQuickAdd(simple)).toBeFalse();
    expect(component.dishCardLabel(simple)).toBe('Ver detalle de Plato 1');

    component.onCardClick(new Event('click'), simple);
    expect(router.navigate).toHaveBeenCalledOnceWith(['/products', 'plato-1']);
    expect(addProduct).not.toHaveBeenCalled();

    // Con algo por elegir, la tarjeta tampoco abre el selector: va al detalle.
    const withVariants = makeItem(2);
    withVariants.product!.has_variants = true;
    component.onCardClick(new Event('click'), withVariants);
    expect(component.selectorSlug()).toBeNull();
    expect(router.navigate).toHaveBeenCalledWith(['/products', 'plato-2']);
    expect(addProduct).not.toHaveBeenCalled();

    // Agregar sigue siendo explícito con «Agregar a mi cuenta».
    component.onQuickAdd(new Event('click'), simple);
    expect(addProduct).toHaveBeenCalledOnceWith(10, 1);
  });

  it('QUI-1309: plato agotado: la tarjeta no agrega ni abre el detalle (como antes)', () => {
    const item = { ...makeItem(8), is_sold_out: true } as MenuItem;
    expect(component.canQuickAdd(item)).toBeFalse();
    expect(component.canViewDetail(item)).toBeFalse();
    component.onCardClick(new Event('click'), item);
    expect(addProduct).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });
});
