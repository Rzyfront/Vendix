import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { BehaviorSubject, of } from 'rxjs';
import { CartService } from './cart.service';
import { CatalogService } from './catalog.service';
import { TableContextService } from './table-context.service';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { PriceResolverService } from '../../../../shared/services/pricing';
import { StoreAvailabilityService } from '../../../../core/services/store-availability.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';

/**
 * QUI-795 — el carrito vencido debe vaciarse SIN recargar la página mientras
 * la pestaña sigue abierta y visible.
 */
describe('CartService — expiración con la pestaña abierta (QUI-795)', () => {
  const STORAGE_KEY = 'vendix_cart';
  const HOUR = 60 * 60 * 1000;
  const NOW = new Date('2026-12-01T10:00:00.000Z');

  let expirationHours: number | null;
  let authenticated$: BehaviorSubject<boolean>;
  let http: HttpTestingController;

  const product = {
    id: 1,
    name: 'Camiseta',
    slug: 'camiseta',
    sku: 'CAM-1',
    final_price: 1000,
    base_price: 1000,
    product_type: 'physical',
  };

  const storeGuestCart = (updatedAt: Date) =>
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        items: [{ product_id: 1, quantity: 2 }],
        updated_at: updatedAt.toISOString(),
      }),
    );

  const setup = (isAuthenticated = false): CartService => {
    authenticated$ = new BehaviorSubject<boolean>(isAuthenticated);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () => ({
              store_id: 7,
              customConfig: {
                ecommerce: {
                  cart: { cart_expiration_hours: expirationHours },
                },
              },
            }),
          },
        },
        {
          provide: CatalogService,
          useValue: { getProducts: () => of({ data: [product] }) },
        },
        {
          provide: AuthFacade,
          useValue: { isAuthenticated$: authenticated$.asObservable() },
        },
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
        { provide: PriceResolverService, useValue: {} },
        { provide: StoreAvailabilityService, useValue: {} },
        { provide: TableContextService, useValue: {} },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['warning', 'success', 'error']),
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    return TestBed.inject(CartService);
  };

  /** Responde (y descarta) las llamadas de promociones que no importan aquí. */
  const flushSummaries = () =>
    http
      .match((req) => req.url.endsWith('/ecommerce/cart/summary'))
      .forEach((req) => req.flush({ success: true, data: {} }));

  const cartGetRequests = () =>
    http.match((req) => req.method === 'GET' && /\/ecommerce\/cart$/.test(req.url));

  const backendCart = (items: number, updatedAt: Date) => ({
    success: true,
    data: {
      id: 3,
      currency: 'COP',
      subtotal: items * 1000,
      item_count: items,
      updated_at: updatedAt.toISOString(),
      items: Array.from({ length: items }, (_, i) => ({
        id: i + 1,
        product_id: 1,
        product_variant_id: null,
        quantity: 1,
        unit_price: 1000,
        total_price: 1000,
        product: { name: 'Camiseta', slug: 'camiseta', sku: 'CAM-1' },
      })),
    },
  });

  /**
   * Registra los plazos pedidos a `setTimeout` sin reemplazar el reloj falso
   * de jasmine (un `spyOn` choca con su instalación/desinstalación).
   */
  const captureTimeouts = <T>(run: () => T): { result: T; delays: number[] } => {
    const delays: number[] = [];
    const mocked = window.setTimeout;
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      delays.push(Number(timeout ?? 0));
      return mocked(handler, timeout, ...args);
    }) as typeof window.setTimeout;
    try {
      return { result: run(), delays };
    } finally {
      window.setTimeout = mocked;
    }
  };

  beforeEach(() => {
    localStorage.clear();
    expirationHours = 1;
    jasmine.clock().install();
    jasmine.clock().mockDate(NOW);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    localStorage.clear();
  });

  describe('invitado (localStorage)', () => {
    it('al vencer con la pestaña abierta, cart() queda vacío y localStorage sin el carrito', () => {
      storeGuestCart(NOW);
      const service = setup();
      flushSummaries();
      expect(service.cart()?.items.length).toBe(1);

      jasmine.clock().tick(HOUR - 1000);
      expect(service.cart()?.items.length).toBe(1);
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();

      jasmine.clock().tick(2000);
      expect(service.cart()?.items.length).toBe(0);
      expect(service.cart()?.item_count).toBe(0);
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    });

    it('reescribir el carrito reprograma el vencimiento desde el nuevo updated_at', () => {
      storeGuestCart(NOW);
      const service = setup();
      flushSummaries();

      // A los 30 min el cliente agrega otra unidad: el reloj vuelve a empezar.
      jasmine.clock().tick(30 * 60 * 1000);
      service.updateLocalCartItem(1, 3);
      flushSummaries();

      // Pasó la hora original, pero no la nueva: el carrito sigue.
      jasmine.clock().tick(31 * 60 * 1000);
      expect(service.cart()?.items.length).toBe(1);
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();

      // Se cumple la hora contada desde la última escritura.
      jasmine.clock().tick(30 * 60 * 1000);
      expect(service.cart()?.items.length).toBe(0);
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    });

    it('sin expiración configurada no programa ningún temporizador', () => {
      expirationHours = null;
      storeGuestCart(NOW);
      const { result: service, delays } = captureTimeouts(() => {
        const s = setup();
        flushSummaries();
        return s;
      });

      // Ningún temporizador de vencimiento (plazos de minutos u horas).
      expect(delays.filter((ms) => ms >= 60_000)).toEqual([]);
      jasmine.clock().tick(365 * 24 * HOUR);
      expect(service.cart()?.items.length).toBe(1);
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    });

    it('con una expiración enorme no desborda setTimeout (limita el plazo)', () => {
      expirationHours = 24 * 365; // un año
      storeGuestCart(NOW);
      const { result: service, delays } = captureTimeouts(() => {
        const s = setup();
        flushSummaries();
        return s;
      });

      expect(delays.filter((ms) => ms >= 60_000).length).toBeGreaterThan(0);
      delays.forEach((ms) => expect(ms).toBeLessThanOrEqual(2_147_483_647));

      // Pasado el primer plazo limitado no se vacía: aún no vence.
      jasmine.clock().tick(2_147_483_647);
      expect(service.cart()?.items.length).toBe(1);

      // Se reprograma solo y vacía al cumplirse el año.
      jasmine.clock().tick(365 * 24 * HOUR - 2_147_483_647 + 1000);
      expect(service.cart()?.items.length).toBe(0);
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    });

    it('el carrito legacy (array sin updated_at) no programa vencimiento', () => {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([{ product_id: 1, quantity: 2 }]),
      );
      const service = setup();
      flushSummaries();

      jasmine.clock().tick(48 * HOUR);
      expect(service.cart()?.items.length).toBe(1);
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    });
  });

  describe('con sesión', () => {
    it('al vencer vuelve a pedir el carrito una sola vez (sin sondeo) y la UI queda vacía', () => {
      const service = setup(true);
      cartGetRequests()[0].flush(backendCart(2, NOW));
      flushSummaries();
      expect(service.cart()?.items.length).toBe(2);

      jasmine.clock().tick(HOUR - 1000);
      expect(cartGetRequests().length).toBe(0);

      jasmine.clock().tick(2000);
      const refresh = cartGetRequests();
      expect(refresh.length).toBe(1);
      // El backend purga en la lectura y devuelve el carrito vacío.
      refresh[0].flush(backendCart(0, new Date(Date.now())));
      expect(service.cart()?.items.length).toBe(0);

      jasmine.clock().tick(10 * HOUR);
      expect(cartGetRequests().length).toBe(0);
      http.verify();
    });

    it('si el backend todavía no lo purga (reloj desfasado) no reintenta en bucle', () => {
      const service = setup(true);
      cartGetRequests()[0].flush(backendCart(2, NOW));
      flushSummaries();

      jasmine.clock().tick(HOUR + 1000);
      const refresh = cartGetRequests();
      expect(refresh.length).toBe(1);
      refresh[0].flush(backendCart(2, NOW));
      flushSummaries();
      expect(service.cart()?.items.length).toBe(2);

      jasmine.clock().tick(10 * HOUR);
      expect(cartGetRequests().length).toBe(0);
    });

    it('sin updated_at en la respuesta no programa nada', () => {
      const service = setup(true);
      const response = backendCart(2, NOW);
      delete (response.data as { updated_at?: string }).updated_at;
      cartGetRequests()[0].flush(response);
      flushSummaries();

      jasmine.clock().tick(10 * HOUR);
      expect(cartGetRequests().length).toBe(0);
      expect(service.cart()?.items.length).toBe(2);
    });
  });
});
