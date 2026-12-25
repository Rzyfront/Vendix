import { Location } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationError, Router, RouterOutlet, UrlHandlingStrategy, provideRouter, withRouterConfig } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { EMPTY, of } from 'rxjs';

import { AppUpdateService } from '../../../core/app-update/app-update.service';
import { mesaCartGuard } from '../../../core/guards/mesa-cart.guard';
import { MesaUrlStrategy } from '../../../core/routing/mesa-url.strategy';
import { AuthFacade, TenantFacade } from '../../../core/store';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { CartService } from '../../modules/ecommerce/services/cart.service';
import { TableContextService } from '../../modules/ecommerce/services/table-context.service';
import { WishlistService } from '../../modules/ecommerce/services/wishlist.service';
import { StoreEcommerceLayoutComponent } from './store-ecommerce-layout.component';

@Component({ standalone: true, template: '' })
class PageComponent {}

@Component({ standalone: true, imports: [RouterOutlet], template: '<router-outlet />' })
class RootComponent {}

/** Conexión en vivo de la mesa: solo se registra a dónde se conecta. */
class FakeEventSource {
  static opened: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    FakeEventSource.opened.push(url);
    FakeEventSource.last = this;
  }
  static last: FakeEventSource | null = null;
  close(): void {}
}

const TABLE_KEY = 'vendix_table_context';
const VISIT_KEY = 'vendix_table_visit';

describe('Tienda en línea — el modo mesa solo entra con el link de la mesa (R54)', () => {
  const realEventSource = window.EventSource;
  const clearAllCart = jasmine.createSpy('clearAllCart');

  /** La descarga de estas secciones falla, como con la conexión caída o una versión recién publicada. */
  const chunkError = () => new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js');
  let storeLoads = true;

  /** Abre la dirección como una carga completa del navegador. */
  const open = async (url: string) => {
    TestBed.resetTestingModule();
    FakeEventSource.opened = [];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          {
            path: '',
            loadComponent: () =>
              storeLoads ? Promise.resolve(StoreEcommerceLayoutComponent) : Promise.reject(chunkError()),
            children: [
              { path: 'nueva', loadComponent: () => Promise.reject(chunkError()) },
              { path: 'cart', canActivate: [mesaCartGuard], component: PageComponent },
              { path: 'checkout', canActivate: [mesaCartGuard], component: PageComponent },
              { path: '**', component: PageComponent },
            ],
          },
        ], withRouterConfig({ resolveNavigationPromiseOnError: true })),
        { provide: UrlHandlingStrategy, useExisting: MesaUrlStrategy },
        provideMockStore({ initialState: {} }),
        {
          provide: CartService,
          useValue: {
            cart$: of({ id: 1, currency: 'COP', subtotal: 10, item_count: 1, items: [{ product_id: 7, quantity: 1 }] }),
            itemAdded$: EMPTY,
            purgeExpiredLocalCart: () => undefined,
            discardOptions: () => undefined,
            getMaxQuantityPerItem: () => null,
            cart: signal({ items: [] }),
            hasBookableServices: () => false,
            hasPhysicalItems: () => true,
            clearAllCart,
          },
        },
        { provide: WishlistService, useValue: { wishlist$: of(null), itemAdded$: EMPTY } },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated$: of(false),
            isAuthenticated: () => false,
            user$: of(null),
            authError: signal(null),
            authLoading: signal(false),
            passwordResetEmailSent: signal(false),
            setAuthError: () => undefined,
            clearPasswordResetState: () => undefined,
          },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: of(null),
            getCurrentDomainConfig: () => null,
            getCurrentStore: () => null,
            getCurrentStoreId: () => null,
            getCurrentTenantConfig: () => null,
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    // El layout no se pinta aquí: se prueba la entrada, no la plantilla.
    TestBed.overrideComponent(StoreEcommerceLayoutComponent, {
      set: { template: '<router-outlet />', imports: [RouterOutlet] },
    });
    TestBed.inject(Location).replaceState(url);
    const fixture = TestBed.createComponent(RootComponent);
    TestBed.inject(Router).initialNavigation();
    await settle();
    return fixture;
  };

  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve));
      TestBed.tick();
    }
  };
  const address = () => TestBed.inject(Location).path() || '/';
  const table = () => TestBed.inject(TableContextService);
  const go = async (url: string) => {
    await TestBed.inject(Router).navigateByUrl(url);
    await settle();
  };
  const tableRequests = () =>
    TestBed.inject(HttpTestingController).match((r) => r.url.includes('/ecommerce/tables'));
  const answer = async (data: Record<string, unknown> = {}) => {
    const [request, ...others] = tableRequests();
    expect(others.length).toBe(0);
    expect(request.request.url).toContain('/resolve');
    request.flush({
      success: true,
      data: {
        store_id: 1,
        table: { id: 4, name: '4' },
        behavior: 'open_tab',
        auto_fire: false,
        allow_anonymous: true,
        anonymous_default: false,
        customer: null,
        session_id: 77,
        ...data,
      },
    });
    await settle();
    return request.request.params;
  };
  const expectNormalStore = async () => {
    expect(table().isActive()).toBeFalse();
    expect(tableRequests().length).toBe(0);
    expect(FakeEventSource.opened).toEqual([]);
    expect(address()).not.toContain('mesa');
    for (const path of ['/cart', '/checkout']) {
      await go(path);
      expect(address()).toBe(path);
    }
  };

  beforeEach(() => {
    localStorage.removeItem(TABLE_KEY);
    sessionStorage.removeItem(VISIT_KEY);
    clearAllCart.calls.reset();
    storeLoads = true;
    (window as { EventSource: unknown }).EventSource = FakeEventSource;
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    (window as { EventSource: unknown }).EventSource = realEventSource;
    localStorage.removeItem(TABLE_KEY);
    sessionStorage.removeItem(VISIT_KEY);
  });

  for (const behavior of ['menu_only', 'mark_occupied', 'open_tab', 'require_staff']) {
    it(`1 · con el link entra a la mesa (${behavior})`, async () => {
      await open('/?mesa=tok');
      const params = await answer({ behavior, session_id: behavior === 'open_tab' ? 77 : null });
      expect(params.has('resume')).toBeFalse();
      expect(table().isActive()).toBeTrue();
      expect(table().behavior()).toBe(behavior as never);
      expect(FakeEventSource.opened.length).toBe(1);
      await go('/cart');
      expect(address()).toMatch(/^\/cartas\?mesa=tok&/);
    });
  }

  it('1 · el link sobre el carrito o el pago lleva a la carta', async () => {
    await open('/checkout?mesa=tok');
    await answer();
    expect(address()).toMatch(/^\/cartas\?mesa=tok&/);
  });

  it('2 · la misma pestaña, sin el link, es tienda normal aunque la mesa siga abierta', async () => {
    await open('/?mesa=tok');
    await answer();
    await open('/');
    await expectNormalStore();
  });

  it('3 · un equipo con una mesa guardada de antes queda libre al abrir la tienda', async () => {
    localStorage.setItem(
      TABLE_KEY,
      JSON.stringify({ token: 'tok', name: '4', behavior: 'open_tab', sessionId: 5, storeId: 1 }),
    );
    await open('/');
    await expectNormalStore();
  });

  it('4 · la dirección conserva la mesa al navegar y las páginas no la ven', async () => {
    await open('/?mesa=tok');
    await answer();
    await go('/catalog?category=3');
    expect(address()).toMatch(/^\/catalog\?category=3&mesa=tok&/);
    expect(TestBed.inject(Router).url).toBe('/catalog?category=3');
    expect(TestBed.inject(MesaUrlStrategy).withVisit('/')).toMatch(/^\/\?mesa=tok&/);
  });

  it('4 y 5 · recargar sigue en la mesa, con su identidad, sin repetir el escaneo', async () => {
    await open('/?mesa=tok');
    await answer();
    table().markWelcomeSeen();
    await go('/cartas');
    tableRequests();

    const visit = address();
    await open(visit);
    const params = await answer();
    expect(params.get('resume')).toBe('1');
    expect(params.get('session_id')).toBe('77');
    expect(table().isActive()).toBeTrue();
    expect(table().identityChosen()).toBeTrue();
    expect(address()).toBe(visit);
  });

  it('4 · al recargar, la mesa está activa antes de que responda el servidor', async () => {
    await open('/?mesa=tok');
    await answer();
    await open(address().replace(/^\/?\?/, '/cart?'));
    expect(table().isActive()).toBeTrue();
    expect(table().isOpenTab()).toBeTrue();
    expect(table().sessionId()).toBe(77);
    expect(address()).toMatch(/^\/cartas\?mesa=tok&/);
    // Sin confirmar no se lee ni se escucha la cuenta: podría ser de otro grupo.
    expect(FakeEventSource.opened).toEqual([]);

    await answer();
    expect(FakeEventSource.opened.length).toBe(1);
    expect(tableRequests().map((r) => r.request.url.split('/').pop())).toEqual(['bill']);
  });

  it('4 · lo que se pide o paga mientras la recarga espera no se pierde', async () => {
    await open('/?mesa=tok');
    await answer();
    await open(address());
    const [resolve] = tableRequests();
    table().addOrder([{ product_id: 7, quantity: 1 }]).subscribe();
    tableRequests()[0].flush({ success: true, data: { session_id: 91, order_id: 5, added: 1, fired: false } });
    table().payTable('tok', { store_payment_method_id: 3 }).subscribe();
    tableRequests()[0].flush({ success: true, data: { payment_id: 12, state: 'pending' } });
    resolve.flush({ success: true, data: { store_id: 1, table: { id: 4, name: '4' }, behavior: 'open_tab', session_closed: true } });
    await settle();
    expect(table().sessionClosed()).toBeFalse();
    expect(table().sessionId()).toBe(91);
    expect(table().paymentPending()?.payment_id).toBe(12);
    expect(address()).toContain('mesa=tok');
  });

  it('6 · salir de la mesa mientras la recarga espera no la vuelve a activar', async () => {
    await open('/?mesa=tok');
    await answer();
    await open(address());
    table().leaveTable();
    await answer();
    await expectNormalStore();
  });

  describe('4 · una sección no carga y la tienda se recarga sola o con el botón', () => {
    /** Recarga de verdad de `AppUpdateService`, sin recargar el navegador de pruebas. */
    const reloadTarget = (url: string) => {
      const service = TestBed.inject(AppUpdateService) as unknown as {
        reload(url: string | null): void;
        navigate(url: string | null): void;
      };
      const navigate = spyOn(service, 'navigate');
      jasmine.clock().install(); // el «no se pudo recargar» de 15 s no debe quedar vivo
      try {
        service.reload(url);
      } finally {
        jasmine.clock().uninstall();
      }
      return navigate.calls.mostRecent().args[0] as string;
    };
    const failedUrl = async (action: () => Promise<unknown>) => {
      let url = '';
      const sub = TestBed.inject(Router).events.subscribe((e) => {
        if (e instanceof NavigationError) url = e.url;
      });
      await action();
      sub.unsubscribe();
      return url;
    };

    it('sigue en la mesa, en la sección pedida y sin repetir el escaneo', async () => {
      await open('/?mesa=tok');
      await answer();
      const url = await failedUrl(() => go('/nueva?category=3'));
      expect(url).toBe('/nueva?category=3');
      const target = reloadTarget(url);
      expect(target).toMatch(/^\/nueva\?category=3&mesa=tok&mesa_visita=/);

      await open(target.replace('/nueva', '/cartas'));
      expect((await answer()).get('resume')).toBe('1');
      expect(table().isActive()).toBeTrue();
      expect(table().sessionId()).toBe(77);
    });

    it('si falla en el primer ingreso, el link de la mesa no se pierde', async () => {
      storeLoads = false;
      await open('/?mesa=tok');
      expect(address()).toMatch(/^\/?\?mesa=tok$/);
      expect(reloadTarget('/')).toBe('/?mesa=tok');

      // «Reintentar» sin recargar también entra a la mesa.
      storeLoads = true;
      await go('/');
      expect((await answer()).has('resume')).toBeFalse();
      expect(table().isActive()).toBeTrue();
    });

    it('fuera de la mesa la dirección no cambia', async () => {
      await open('/?mesa=tok');
      await answer();
      table().leaveTable();
      const url = await failedUrl(() => go('/nueva?category=3'));
      expect(reloadTarget(url)).toBe('/nueva?category=3');
    });
  });

  it('4 · iniciar sesión recrea la tienda y sigue en la mesa sin otro escaneo', async () => {
    const fixture = await open('/?mesa=tok');
    await answer();
    const visit = address();
    tableRequests();
    fixture.destroy();
    TestBed.createComponent(RootComponent);
    await settle();
    expect(table().isActive()).toBeTrue();
    expect(address()).toBe(visit);
    expect(tableRequests().some((r) => r.request.url.includes('/resolve'))).toBeFalse();
  });

  it('4 · volver de un pago en línea pendiente (recarga) sigue en la mesa con su cuenta', async () => {
    await open('/?mesa=tok');
    await answer();
    tableRequests();
    table().payTable('tok', { store_payment_method_id: 3 }).subscribe();
    tableRequests()[0].flush({
      success: true,
      data: { payment_id: 12, state: 'pending', next: 'wompi_widget' },
    });
    await open(address());
    const params = await answer();
    expect(params.get('resume')).toBe('1');
    expect(table().isActive()).toBeTrue();
    const [bill] = tableRequests();
    expect(bill.request.url).toContain('/tok/bill');
    bill.flush({ success: true, data: { session_id: 77, order_id: 5, items: [], grand_total: 100, balance_due: 0 } });
    expect(table().bill()?.balance_due).toBe(0);
  });

  it('5 · la dirección de una visita, abierta en otro equipo, es tienda normal', async () => {
    await open('/?mesa=tok');
    await answer();
    const visit = address();
    localStorage.removeItem(TABLE_KEY);
    sessionStorage.removeItem(VISIT_KEY);
    await open(visit);
    await expectNormalStore();
  });

  it('5 · en otra pestaña del mismo equipo retoma la visita sin repetir el escaneo', async () => {
    await open('/?mesa=tok');
    await answer();
    const visit = address();
    sessionStorage.removeItem(VISIT_KEY);
    await open(visit);
    expect((await answer()).get('resume')).toBe('1');
    expect(table().isActive()).toBeTrue();
    // Y recargar esa pestaña también.
    await open(visit);
    expect((await answer()).get('resume')).toBe('1');
  });

  it('5 · con otra mesa recordada, la dirección de una visita ajena es tienda normal', async () => {
    await open('/?mesa=tok');
    await answer();
    await open('/?mesa=ajena&mesa_visita=zzz');
    await expectNormalStore();
  });

  it('6 · reabrir el link de la mesa anterior avisa que la cuenta se movió', async () => {
    await open('/?mesa=tok');
    await answer();
    await open('/?mesa=tok');
    await answer({ session_id: undefined, session_moved: true });
    expect(table().sessionMoved()).toBeTrue();
    expect(table().sessionId()).toBeNull();
    expect(FakeEventSource.opened).toEqual([]);
    expect(address()).toBe('/');
    // Aceptado el aviso, el siguiente escaneo es una visita normal.
    table().leaveTable();
    await open('/?mesa=tok');
    expect((await answer({ session_id: 90 })).has('session_id')).toBeFalse();
    expect(table().sessionId()).toBe(90);
  });

  it('4 · recargar sin red mantiene la mesa', async () => {
    await open('/?mesa=tok');
    await answer();
    await open(address());
    tableRequests()[0].error(new ProgressEvent('error'));
    await settle();
    expect(table().isActive()).toBeTrue();
    expect(address()).toContain('mesa=tok');
  });

  it('5 · volver a escanear el QR es una visita nueva; la identidad de otra cuenta no se usa', async () => {
    await open('/?mesa=tok');
    await answer();
    table().markWelcomeSeen();

    await open('/?mesa=tok');
    const params = await answer({ session_id: 90 });
    expect(params.has('resume')).toBeFalse();
    expect(table().sessionId()).toBe(90);
    expect(table().sessionMoved()).toBeFalse();
    expect(table().identityChosen()).toBeFalse();
  });

  for (const [ending, notice] of [
    ['session_closed', 'sessionClosed'],
    ['session_moved', 'sessionMoved'],
  ] as const) {
    it(`5 y 6 · recargar con ${ending}: avisa, no escucha la mesa y queda en tienda normal`, async () => {
      await open('/?mesa=tok');
      await answer();
      const visit = address();
      await open(visit);
      await answer({ session_id: undefined, [ending]: true });
      expect(table()[notice]()).toBeTrue();
      expect(FakeEventSource.opened).toEqual([]);
      expect(tableRequests().length).toBe(0);
      expect(address()).toBe('/');
      await open(address());
      await expectNormalStore();
      // «Atrás» hasta la dirección vieja tampoco devuelve a la mesa.
      await open(visit);
      await expectNormalStore();
    });

    it(`6 · ${ending} en vivo: al recargar es tienda normal`, async () => {
      await open('/?mesa=tok');
      await answer();
      FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ type: ending }) });
      await settle();
      expect(table()[notice]()).toBeTrue();
      expect(address()).toBe('/');
      tableRequests(); // lo que se pidió mientras estaba en la mesa
      FakeEventSource.opened = [];
      table().leaveTable();
      await settle();
      await expectNormalStore();
    });
  }

  it('6 · «Salir de la mesa» deja la tienda normal, también al recargar o ir atrás', async () => {
    await open('/?mesa=tok');
    await answer();
    const visit = address();
    tableRequests();
    table().leaveTable();
    await settle();
    expect(address()).toBe('/');
    FakeEventSource.opened = [];
    await expectNormalStore();
    await open(visit);
    await expectNormalStore();
  });

  it('un link de mesa que no existe deja la tienda normal', async () => {
    await open('/?mesa=nada');
    tableRequests()[0].flush({}, { status: 404, statusText: 'Not Found' });
    await settle();
    await expectNormalStore();
  });

  it('7 · entrar, salir y volver sin el link no toca el carrito normal', async () => {
    await open('/?mesa=tok');
    await answer();
    table().leaveTable();
    await open('/cart');
    expect(clearAllCart).not.toHaveBeenCalled();
    expect(address()).toBe('/cart');
  });
});
