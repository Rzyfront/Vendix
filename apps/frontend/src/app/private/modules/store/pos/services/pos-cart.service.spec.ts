import { HttpErrorResponse } from '@angular/common/http';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Observable, Subject, firstValueFrom, of, throwError } from 'rxjs';
import { switchMap } from 'rxjs/operators';

import {
  OPTIONS_ON_SAVED_ORDER_MESSAGE,
  POS_CART_ISOLATED,
  PosCartService,
  keepStationOfBookings,
} from './pos-cart.service';
import { PosProductService } from './pos-product.service';
import { PosApiService } from './pos-api.service';
import { PosSaleUnitService } from './pos-sale-unit.service';
import {
  countSaleUnitsToStock,
  formatSaleQuantity,
  isCountSaleUnitLine,
  isMeasurableLine,
  resolveSaleQuantity,
  resolveSaleUnitSnapshot,
} from '../utils/line-units.util';
import { grossBeforeDiscount } from '../utils/pos-discount-tax.util';
import { PROMOTION_LINE_CASES } from '@money-kernel/promotion-line-cases.fixture';
import { PriceResolverService } from '../../../../../shared/services/pricing';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { PosRewardHoldService } from './pos-reward-hold.service';
import { PosStationBookingService } from './pos-station-booking.service';
import { PLAN_PAX_LOCKED_MESSAGE, PLAN_PAX_MIN_MESSAGE, planLinePax } from '../utils/plan-pax.util';
import { PosPreCuentaPrintService } from './pos-pre-cuenta-print.service';
import { PosTicketService } from './pos-ticket.service';
import { DocumentPrintService } from '../../../../../shared/services/print';

/**
 * PosCartService injects PosStationBookingService (HttpClient-backed). These
 * specs do not exercise HTTP: rescheduling a saved booking is its only call.
 */
const stationBookingsStub = () => ({
  rescheduleBooking: jasmine.createSpy('rescheduleBooking').and.returnValue(of({ id: 41 })),
  quotePlan: jasmine.createSpy('quotePlan'),
  // QUI-1193: a new station schedule asks the station deposit quote (none by default).
  stationCharge: jasmine.createSpy('stationCharge').and.returnValue(of(null)),
});

/**
 * CP-POS-CREAR-EDITAR-COBRAR-001 — G.1 / D.1
 *
 * `loadFromOrder` es el único camino de hidratación del editor POS. Sus
 * invariantes:
 *
 *  1. El snapshot embebido (`order_items[].products`) manda. Un GET por línea
 *     sería N+1 y puede vaciar el carrito si una petición falla.
 *  2. Sólo el producto genuinamente ausente dispara un fetch de respaldo.
 *  3. Si el respaldo tampoco lo resuelve, el error es TIPADO
 *     (`POS_PRODUCT_HYDRATION_FAILED`) — nunca un item stub silencioso que el
 *     cajero terminaría cobrando con precio/impuesto inventado.
 *  4. `linkedOrderId` / `linkedOrderNumber` sobreviven la carga: sin ellos el
 *     POS pierde contra qué orden está editando.
 */
describe('PosCartService — loadFromOrder (editor hydration)', () => {
  let service: PosCartService;
  let inventorySettings = signal<any>(null);
  // Cast del spy a `any`: jasmine.SpyObj<T> genera intersección con Spy<>
  // para CADA propiedad de T (incluidos signals WritableSignal que no son
  // funciones), y ng build --prod strict template checking rechaza la
  // intersección porque Spy<WritableSignal<T>> no existe. Mantenemos
  // tipado fuerte en los métodos usados abajo con `.and.returnValue(...)`.
  let productService: any;

  const embeddedProduct = (id: number) => ({
    id: String(id),
    name: `Producto ${id}`,
    sku: `SKU-${id}`,
    price: 1000,
    final_price: 1190,
  });

  const buildOrder = (items: any[]) => ({
    id: 500,
    order_number: 'ORD202608200001',
    notes: 'nota del cliente',
    users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
    order_promotions: [],
    coupon_uses: [],
    order_items: items,
  });

  const buildItem = (productId: number, embedded: any | null) => ({
    product_id: productId,
    product_name: `Producto ${productId}`,
    quantity: 2,
    unit_price: 1000,
    final_unit_price: 1000,
    total_price: 2000,
    tax_amount_item: 190,
    ...(embedded ? { products: embedded } : {}),
  });

  beforeEach(() => {
    inventorySettings = signal<any>({ inventory: { allow_negative_stock: false } });
    productService = jasmine.createSpyObj<PosProductService>(
      'PosProductService',
      ['getProductById'],
    ) as unknown as jasmine.SpyObj<PosProductService>;

    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: productService as unknown as PosProductService },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        // `PosCartService` inyecta `AuthFacade` (pos-cart.service.ts:89), que
        // a su vez inyecta el `Store` de NgRx. Sin este doble, el TestBed
        // instancia el facade real y muere con NG0201 antes de llegar a la
        // aserción. Mismo doble que ya usan los demás describes del archivo.
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: inventorySettings } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });

    service = TestBed.inject(PosCartService);
  });

  describe('productos cancelados (QUI-1501)', () => {
    const line = (id: number, price: number, extra: any = {}) => ({
      ...buildItem(id, embeddedProduct(id)),
      id,
      quantity: 1,
      unit_price: price,
      final_unit_price: price,
      total_price: price,
      tax_amount_item: 0,
      ...extra,
    });
    const cancelled = { cancelled_at: '2026-12-01T10:00:00Z', cancellation_reason: 'Se arrepintió' };

    it('orden de $50.000 con $20.000 cancelados: abre en $30.000 y el cancelado queda aparte', async () => {
      await firstValueFrom(service.loadFromOrder(buildOrder([line(1, 30000), line(2, 20000, cancelled)])));
      const state = service.cartState();
      expect(state.items.map((item) => item.product.id)).toEqual(['1']);
      expect(state.summary.total).toBe(30000);
      expect(state.cancelledItems).toEqual([
        { id: 2, name: 'Producto 2', quantity: '1', total: 20000, reason: 'Se arrepintió' },
      ]);
    });

    it('el cancelado vendido por medida se muestra en su unidad de venta', async () => {
      const measured = line(2, 20000, {
        ...cancelled, quantity: 3000, sale_unit_code_snapshot: 'm', sale_quantity_snapshot: '3',
      });
      await firstValueFrom(service.loadFromOrder(buildOrder([line(1, 30000), measured])));
      expect(service.cartState().cancelledItems?.[0].quantity).toBe('3 m');
    });

    for (const prefix of ['cart', 'oi']) {
      it(`con dos citas del mismo servicio, la línea vigente conserva la suya (${prefix}-)`, async () => {
        const booking = (id: number, lineId: number, date: string) => ({
          id, cart_item_id: `${prefix}-${lineId}`, product_id: 7, product_variant_id: null,
          status: 'confirmed', date, start_time: '09:00', end_time: '10:00',
        });
        const service7 = (id: number, extra: any = {}) => ({ ...line(7, 20000), id, ...extra });
        await firstValueFrom(service.loadFromOrder({
          ...buildOrder([service7(21, cancelled), service7(22)]),
          bookings: [booking(31, 21, '2030-01-07'), booking(32, 22, '2030-01-08')],
        }));
        expect(service.cartState().items.map((item) => item.booking?.booking_id)).toEqual([32]);
      });
    }

    it('la línea vigente sin cita no toma la de la cancelada', async () => {
      const service7 = (id: number, extra: any = {}) => ({ ...line(7, 20000), id, ...extra });
      await firstValueFrom(service.loadFromOrder({
        ...buildOrder([service7(21, cancelled), service7(22)]),
        bookings: [{ id: 31, cart_item_id: 'cart-21', product_id: 7, product_variant_id: null,
          status: 'confirmed', date: '2030-01-07', start_time: '09:00', end_time: '10:00' }],
      }));
      expect(service.cartState().items.map((item) => item.booking)).toEqual([undefined]);
      expect(service.cartState().pendingBookings).toEqual([]);
    });

    it('con todo cancelado abre vacía, sin pedir los productos cancelados', async () => {
      await firstValueFrom(service.loadFromOrder(buildOrder([{ ...line(2, 20000, cancelled), products: undefined }])));
      expect(service.cartState().items).toEqual([]);
      expect(service.cartState().linkedOrderId).toBe(500);
      expect(service.cartState().cancelledItems?.length).toBe(1);
      expect(productService.getProductById).not.toHaveBeenCalled();
    });
  });

  describe('recarga por versión nueva (QUI-1332)', () => {
    const work = () => TestBed.inject(UnsavedWorkService);
    const edited = async () => {
      await firstValueFrom(service.loadFromOrder(buildOrder([buildItem(11, embeddedProduct(11))])));
      const state = service.getCurrentState();
      service.cartState.set({
        ...state,
        notes: 'cambio sin guardar',
        items: [{ ...state.items[0], quantity: 7 }],
        hasUnsavedChanges: true,
      });
    };
    // Karma toma cualquier `beforeunload` como una recarga de la página de pruebas.
    const karmaUnload = window.onbeforeunload;
    beforeEach(() => (window.onbeforeunload = null));
    afterEach(() => {
      window.onbeforeunload = karmaUnload;
      localStorage.removeItem('vendix_pos_cart_1');
      sessionStorage.removeItem('vendix_pos_edit_before_update');
    });

    it('un carrito vacío no cuenta como trabajo pendiente', () => {
      expect(work().hasWork()).toBeFalse();
      expect(work().preserve()).toEqual([]);
    });

    it('guarda la venta de inmediato, sin esperar los 250 ms', async () => {
      await edited();
      expect(work().hasWork()).toBeTrue();
      expect(work().preserve()).toEqual([]);
      expect(JSON.parse(localStorage.getItem('vendix_pos_cart_1')!).state.items[0].quantity).toBe(7);
    });

    it('repone una sola vez los cambios sin guardar de la orden en edición', async () => {
      await edited();
      work().preserve();
      await firstValueFrom(service.loadFromOrder(buildOrder([buildItem(11, embeddedProduct(11))])));
      expect(service.getCurrentState().items[0].quantity).toBe(2);
      expect(service.restoreEditAfterUpdate(500)).toBeTrue();
      const state = service.getCurrentState();
      expect([state.items[0].quantity, state.notes, state.hasUnsavedChanges]).toEqual([7, 'cambio sin guardar', true]);
      expect(state.updatedAt instanceof Date).toBeTrue();
      expect(service.restoreEditAfterUpdate(500)).toBeFalse();
    });

    it('si la recarga no ocurrió, una orden ya guardada no vuelve a las cantidades viejas', async () => {
      await edited();
      work().preserve();
      work().discardPreserved();
      expect(service.restoreEditAfterUpdate(500)).toBeFalse();
      expect(service.getCurrentState().items[0].quantity).toBe(7);
    });

    it('guardar la orden borra la copia', async () => {
      await edited();
      work().preserve();
      service.markSaved();
      expect(service.restoreEditAfterUpdate(500)).toBeFalse();
    });

    it('la base de la propina es la guardada en la orden, no la de los cambios locales', async () => {
      const open = (tax: string) =>
        firstValueFrom(service.loadFromOrder({
          ...buildOrder([buildItem(11, embeddedProduct(11))]), subtotal_amount: '30000.00', tax_amount: tax,
        }));
      await open('5130.00');
      expect(service.getCurrentState().savedTipBase).toBe(35130);

      service.cartState.set({ ...service.getCurrentState(), notes: 'sin guardar', hasUnsavedChanges: true });
      expect(work().preserve()).toEqual([]);
      // Al volver, el servidor ya tiene otro monto: manda ese.
      await open('5700.00');
      expect(service.restoreEditAfterUpdate(500)).toBeTrue();
      expect(service.getCurrentState().notes).toBe('sin guardar');
      expect(service.getCurrentState().savedTipBase).toBe(35700);

      service.markSaved({ subtotal_amount: '20000.00', tax_amount: '3420.00' });
      expect(service.getCurrentState().savedTipBase).toBe(23420);
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalse();
    });

    it('no mezcla los cambios con otra orden', async () => {
      await edited();
      work().preserve();
      expect(service.restoreEditAfterUpdate(501)).toBeFalse();
    });

    it('si el navegador no deja guardar, lo dice antes de recargar', async () => {
      await edited();
      spyOn(Storage.prototype, 'setItem').and.throwError('quota');
      expect(work().preserve()).toEqual(['la venta en curso']);
    });
  });

  it('blocks a named shortage with the switch OFF, but allows and warns with ON', () => {
    const product = { id: '11', name: 'Gaseosa', sku: 'GAS', price: 1000, stock: 0, track_inventory: true } as any;
    const request = { product, quantity: 1 } as any;
    expect((service as any).validateAddToCartRequest(request)[0].message).toContain('Gaseosa');

    inventorySettings.set({ inventory: { allow_negative_stock: true } });
    expect((service as any).validateAddToCartRequest(request)).toEqual([]);
    const item = { id: 'line-1', itemType: 'product', product, quantity: 1 } as any;
    service.cartState.set({ ...service.cartState(), items: [item] });
    expect(service.getOversellWarningForItem(item)).toContain('Sobreventa de Gaseosa');
  });

  it('QUI-1355: el tooltip de «Sobreventa» dice lo justo y sigue la misma regla', () => {
    inventorySettings.set({ inventory: { allow_negative_stock: true } });
    const detail = (stock: number, quantity: number) => {
      const product = { id: '11', name: 'Gaseosa', sku: 'GAS', price: 1000, stock, track_inventory: true } as any;
      const item = { id: 'line-1', itemType: 'product', product, quantity } as any;
      service.cartState.set({ ...service.cartState(), items: [item] });
      return service.getOversellDetailForItem(item);
    };
    expect(detail(0, 1)).toBe('Pides 1 y hay 0 disponibles. Actualiza el inventario.');
    expect(detail(1, 3)).toBe('Pides 3 y hay 1 disponible. Actualiza el inventario.');
    expect(detail(-4, 1)).toBe('Pides 1 y hay 0 disponibles. Actualiza el inventario.');
    expect(detail(3, 3)).toBeNull();
    inventorySettings.set({ inventory: { allow_negative_stock: false } });
    expect(detail(0, 1)).toBeNull();
  });

  it('treats absent or null policy as strict OFF', () => {
    const product = { id: '12', name: 'Agua', sku: 'AGU', price: 1000, stock: 0, track_inventory: true } as any;
    for (const value of [null, undefined]) {
      inventorySettings.set({ inventory: { allow_negative_stock: value } });
      expect((service as any).validateAddToCartRequest({ product, quantity: 1 }).length).toBe(1);
    }
  });

  it('respects effective variant tracking when evaluating a shortfall', () => {
    const product = { id: '13', name: 'Camiseta', sku: 'CAM', price: 1000, stock: 0, track_inventory: true } as any;
    const untrackedVariant = { id: 7, stock: 0, track_inventory_override: false } as any;
    expect((service as any).validateAddToCartRequest({ product, variant: untrackedVariant, quantity: 1 })).toEqual([]);

    const trackedVariant = { id: 8, stock: 0, track_inventory_override: true } as any;
    expect((service as any).validateAddToCartRequest({ product, variant: trackedVariant, quantity: 1 }).length).toBe(1);
    inventorySettings.set({ inventory: { allow_negative_stock: true } });
    expect((service as any).validateAddToCartRequest({ product, variant: trackedVariant, quantity: 1 })).toEqual([]);
  });

  it('QUI-1160: un servicio «Sin costo» ($0) entra al carrito; un producto de $0 sigue bloqueado', () => {
    const freeTour = { id: '14', name: 'Tour gratuito', sku: 'TOUR', price: 0, product_type: 'service', track_inventory: false } as any;
    expect((service as any).validateAddToCartRequest({ product: freeTour, quantity: 1 })).toEqual([]);

    const physical = { id: '15', name: 'Llavero', sku: 'LLA', price: 0, product_type: 'physical', track_inventory: false } as any;
    expect((service as any).validateAddToCartRequest({ product: physical, quantity: 1 })).toEqual([
      { field: 'price', message: 'El producto debe tener un precio mayor a 0' },
    ]);

    const negativeService = { ...freeTour, id: '16', price: -1 } as any;
    expect((service as any).validateAddToCartRequest({ product: negativeService, quantity: 1 }).length).toBe(1);
  });

  it('usa los productos embebidos y no dispara ningún GET por línea', (done) => {
    const order = buildOrder([
      buildItem(1, embeddedProduct(1)),
      buildItem(2, embeddedProduct(2)),
      buildItem(3, embeddedProduct(3)),
    ]);

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.items.length).toBe(3);
      // La invariante que importa: cero peticiones. Un N+1 aquí es el bug que
      // D.1 vino a matar.
      expect(productService.getProductById).not.toHaveBeenCalled();
      expect(state.items[0].product.name).toBe('Producto 1');
      done();
    });
  });

  it('normaliza stock_quantity e imagen del producto embebido al reabrir borrador', (done) => {
    inventorySettings.set({ inventory: { allow_negative_stock: true } });
    const order = buildOrder([buildItem(302, {
      ...embeddedProduct(302),
      stock_quantity: 11,
      track_inventory: true,
      image_url: 'https://images.example.test/coca-cola.jpg',
    })]);
    service.loadFromOrder(order).subscribe((state) => {
      expect(state.items[0].product.stock).toBe(11);
      expect(state.items[0].product.image_url).toBe('https://images.example.test/coca-cola.jpg');
      expect(service.getOversellWarningForItem(state.items[0])).toBeNull();
      expect(productService.getProductById).not.toHaveBeenCalled();
      done();
    });
  });

  it('sólo pide los productos genuinamente ausentes', (done) => {
    productService.getProductById.and.returnValue(
      of(embeddedProduct(2) as any),
    );

    const order = buildOrder([
      buildItem(1, embeddedProduct(1)),
      buildItem(2, null), // ← sin snapshot embebido
      buildItem(3, embeddedProduct(3)),
    ]);

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.items.length).toBe(3);
      expect(productService.getProductById).toHaveBeenCalledTimes(1);
      expect(productService.getProductById).toHaveBeenCalledWith('2');
      done();
    });
  });

  it('propaga un error tipado cuando el producto faltante tampoco se puede traer', (done) => {
    productService.getProductById.and.returnValue(
      throwError(() => new Error('network down')),
    );

    const order = buildOrder([buildItem(7, null)]);

    service.loadFromOrder(order).subscribe({
      next: () => done.fail('no debe emitir un carrito con un item stub'),
      error: (err: any) => {
        // Error tipado, no un stub silencioso con precio inventado.
        expect(err.errorCode).toBe('POS_PRODUCT_HYDRATION_FAILED');
        expect(err.details.missing_product_ids).toContain('7');
        expect(typeof err.message).toBe('string');
        expect(err.message.length).toBeGreaterThan(0);
        done();
      },
    });
  });

  it('restaura linkedOrderId, linkedOrderNumber, cliente y notas', (done) => {
    const order = buildOrder([buildItem(1, embeddedProduct(1))]);

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.linkedOrderId).toBe(500);
      expect(state.linkedOrderNumber).toBe('ORD202608200001');
      expect(state.notes).toBe('nota del cliente');
      // El cliente sale de `order.users`, nunca del default del carrito.
      expect(state.customer).toBeTruthy();
      expect(String(state.customer!.id)).toBe('99');
      done();
    });
  });

  it('cargar una orden no cuenta como cliente elegido por el cajero; setCustomer sí (S6)', (done) => {
    const order = buildOrder([buildItem(1, embeddedProduct(1))]);

    service.loadFromOrder(order).subscribe(() => {
      expect(service.customerSelectionCount()).toBe(0);
      service
        .setCustomer({ id: 7, name: 'Ana' } as any)
        .subscribe((state) => {
          expect(service.customerSelectionCount()).toBe(1);
          expect(String(state.customer!.id)).toBe('7');
          done();
        });
    });
  });

  it('conserva el contexto de la orden incluso cuando la orden llega sin items', (done) => {
    service.loadFromOrder(buildOrder([])).subscribe((state) => {
      expect(state.items.length).toBe(0);
      expect(state.linkedOrderId).toBe(500);
      expect(state.linkedOrderNumber).toBe('ORD202608200001');
      expect(productService.getProductById).not.toHaveBeenCalled();
      done();
    });
  });
});

/**
 * `removeFromCart` en modo adoptado: el servidor es la fuente de verdad
 * (doctrina QUI-649, paridad con `addToCart`). El mutar-solo-local mostraba
 * toast de éxito pero la línea sobrevivía en el backend y reaparecía al
 * resincronizar — el "no me deja eliminar" del POS.
 */
describe('PosCartService — removeFromCart (modo adoptado)', () => {
  let service: PosCartService;
  let stationBookings: ReturnType<typeof stationBookingsStub>;
  let posApi: { updateOrderItems: jasmine.Spy; getOrderById: jasmine.Spy; cancelOrder: jasmine.Spy };

  const embeddedProduct = (id: number) => ({
    id: String(id),
    name: `Producto ${id}`,
    sku: `SKU-${id}`,
    price: 1000,
    final_price: 1000,
  });

  const cartLine = (id: string, productId: number) =>
    ({
      id,
      product: { id: String(productId), name: `Producto ${productId}` },
      quantity: 1,
      unitPrice: 1000,
      finalPrice: 1000,
      totalPrice: 1000,
      taxAmount: 0,
      itemType: 'product',
      addedAt: new Date(),
    }) as any;

  const seedCart = (linkedOrderId: number | null) => {
    service.cartState.set({
      ...service.cartState(),
      linkedOrderId,
      linkedOrderNumber: linkedOrderId != null ? 'ORD1' : null,
      items: [cartLine('a', 1), cartLine('b', 2)],
    });
  };

  beforeEach(() => {
    stationBookings = stationBookingsStub();
    posApi = {
      updateOrderItems: jasmine.createSpy('updateOrderItems'),
      getOrderById: jasmine.createSpy('getOrderById'),
      cancelOrder: jasmine.createSpy('cancelOrder').and.returnValue(of({ success: true })),
    };

    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: posApi },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolve: (product: any) => ({ unitPrice: Number(product?.base_price ?? 0) }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        // `PosCartService` inyecta `AuthFacade` (pos-cart.service.ts:89), que
        // a su vez inyecta el `Store` de NgRx. Sin este doble, el TestBed
        // instancia el facade real y muere con NG0201 antes de llegar a la
        // aserción. Mismo doble que ya usan los demás describes del archivo.
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookings },
      ],
    });

    service = TestBed.inject(PosCartService);
  });

  it('clears a completed adopted sale locally without cancelling its paid order', (done) => {
    seedCart(500);
    service.clearCartAfterCompletedSale().subscribe((state) => {
      expect(posApi.cancelOrder).not.toHaveBeenCalled();
      expect(state.linkedOrderId).toBeNull();
      expect(state.items).toEqual([]);
      expect(service.cartState().linkedOrderId).toBeNull();
      done();
    });
  });

  it('still cancels an abandoned adopted cart when the cashier uses Vaciar', (done) => {
    seedCart(500);
    service.clearCart().subscribe((state) => {
      expect(posApi.cancelOrder).toHaveBeenCalledTimes(1);
      expect(state.linkedOrderId).toBeNull();
      done();
    });
  });

  // QUI-1089 r2 P2-4
  it('Vaciar: avisa al cajero de la reserva con anticipo que la cancelación conservó', (done) => {
    const toast = TestBed.inject(ToastService);
    spyOn(toast, 'warning');
    posApi.cancelOrder.and.returnValue(
      of({
        success: true,
        data: {
          id: 500,
          kept_booking_ids: [31],
          warnings: ['La reserva BKG-20261202-0001 tiene anticipo; cancélala desde Reservas.'],
        },
      }),
    );
    seedCart(500);
    service.clearCart().subscribe((state) => {
      expect(toast.warning).toHaveBeenCalledOnceWith(
        'La reserva BKG-20261202-0001 tiene anticipo; cancélala desde Reservas.',
        undefined,
        6000,
      );
      expect(state.linkedOrderId).toBeNull();
      done();
    });
  });

  it('Vaciar: si la orden ya tiene un producto entregado, dice que la cancela un encargado', (done) => {
    const toast = TestBed.inject(ToastService);
    spyOn(toast, 'warning');
    posApi.cancelOrder.and.returnValue(
      throwError(() => ({ status: 403, error: { error_code: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001' } })),
    );
    seedCart(500);
    service.clearCart().subscribe((state) => {
      expect(toast.warning).toHaveBeenCalledOnceWith(
        'Este producto ya se había entregado: lo cancela un encargado.',
        jasmine.stringContaining('sigue abierta'),
        6000,
      );
      expect(state.linkedOrderId).toBeNull();
      done();
    });
  });

  it('Vaciar sin reservas retenidas no muestra avisos', (done) => {
    const toast = TestBed.inject(ToastService);
    spyOn(toast, 'warning');
    seedCart(500);
    service.clearCart().subscribe(() => {
      expect(toast.warning).not.toHaveBeenCalled();
      done();
    });
  });

  it('en modo adoptado envía la lista restante por PUT y resincroniza', (done) => {
    seedCart(500);
    posApi.updateOrderItems.and.returnValue(
      of({
        id: 500,
        order_number: 'ORD1',
        users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
        order_promotions: [],
        coupon_uses: [],
        order_items: [
          {
            product_id: 2,
            product_name: 'Producto 2',
            quantity: 1,
            unit_price: 1000,
            final_unit_price: 1000,
            total_price: 1000,
            tax_amount_item: 0,
            products: embeddedProduct(2),
          },
        ],
      }),
    );
    posApi.getOrderById.and.returnValue(of({
      id: 500,
      order_number: 'ORD1',
      users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
      order_promotions: [],
      coupon_uses: [],
      order_items: [{
        product_id: 2,
        product_name: 'Producto 2',
        quantity: 1,
        unit_price: 1000,
        final_unit_price: 1000,
        total_price: 1000,
        tax_amount_item: 0,
        products: embeddedProduct(2),
      }],
    }));

    service.removeFromCart('a').subscribe((state) => {
      expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
      expect(posApi.getOrderById).toHaveBeenCalledOnceWith('500');
      const [orderId, payload] =
        posApi.updateOrderItems.calls.mostRecent().args;
      expect(orderId).toBe(500);
      expect(payload.length).toBe(1);
      expect(payload[0].product_id).toBe(2);
      expect(state.items.length).toBe(1);
      expect(state.linkedOrderId).toBe(500);
      done();
    });
  });

  it('relee la orden firmada después de agregar un item y conserva imágenes anteriores', (done) => {
    seedCart(500);
    const oldImage = 'https://signed.example/old-product.jpg';
    // PUT /items deliberately has no signed image URLs. GET /:id does.
    posApi.updateOrderItems.and.returnValue(of({ id: 500, order_items: [] }));
    posApi.getOrderById.and.returnValue(of({
      id: 500,
      order_number: 'ORD1',
      users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
      order_promotions: [],
      coupon_uses: [],
      order_items: [
        {
          product_id: 1, product_name: 'Producto 1', quantity: 1,
          unit_price: 1000, final_unit_price: 1000, total_price: 1000,
          tax_amount_item: 0,
          products: { ...embeddedProduct(1), image_url: oldImage },
        },
        {
          product_id: 2, product_name: 'Producto 2', quantity: 1,
          unit_price: 1000, final_unit_price: 1000, total_price: 1000,
          tax_amount_item: 0, products: embeddedProduct(2),
        },
      ],
    }));
    spyOn<any>(service, 'processAddToCart').and.returnValue({
      ...service.cartState(),
      items: [cartLine('a', 1), cartLine('b', 2)],
    });

    (service as any).addItemToAdoptedOrder({} as any, 500).subscribe((state: any) => {
      expect(posApi.getOrderById).toHaveBeenCalledOnceWith('500');
      expect(state.items[0].product.image_url).toBe(oldImage);
      expect(state.linkedOrderId).toBe(500);
      expect(posApi.cancelOrder).not.toHaveBeenCalled();
      done();
    });
  });

  it('N2: con pedido guardado rechaza una línea con adiciones sin tocar el backend', (done) => {
    seedCart(500);

    service
      .addToCart({ product: embeddedProduct(3), quantity: 1, option_ids: [77] } as any)
      .subscribe({
        next: () => fail('no debía agregar la línea'),
        error: (err: Error) => {
          expect(err.message).toBe(OPTIONS_ON_SAVED_ORDER_MESSAGE);
          expect(posApi.updateOrderItems).not.toHaveBeenCalled();
          expect(service.cartState().items.map((i) => i.id)).toEqual(['a', 'b']);
          done();
        },
      });
  });

  it('en modo local no toca el backend', (done) => {
    seedCart(null);

    service.removeFromCart('a').subscribe((state) => {
      expect(posApi.updateOrderItems).not.toHaveBeenCalled();
      expect(state.items.length).toBe(1);
      expect(state.items[0].id).toBe('b');
      done();
    });
  });

  // QUI-1089 — scheduling only stores the schedule on the cart line; the
  // reservation is created by the backend together with the order.
  describe('agendar servicio (QUI-1089)', () => {
    const stationProduct = { ...embeddedProduct(968), requires_station: true };
    // Real contract: GET /store/orders/:id carries no booking id per line.
    const stationLine = (id: number) => ({
      id,
      product_id: 968,
      product_name: 'Cambio de aceite',
      quantity: 1,
      unit_price: 50000,
      final_unit_price: 50000,
      total_price: 50000,
      tax_amount_item: 0,
      products: stationProduct,
    });
    const productLine = (id: number, productId: number, price = 1000) => ({
      id,
      product_id: productId,
      product_name: `Producto ${productId}`,
      quantity: 1,
      unit_price: price,
      final_unit_price: price,
      total_price: price,
      tax_amount_item: 0,
      products: embeddedProduct(productId),
    });
    const booking = (id: number) => ({
      id,
      product_id: 968,
      product_variant_id: null,
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '09:30',
    });
    const order = (id: number, items: any[], bookings: any[]) => ({
      id,
      order_number: `ORD${id}`,
      users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
      order_promotions: [],
      coupon_uses: [],
      bookings,
      order_items: items,
    });
    const block = {
      product_id: 968,
      station_id: 3,
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '09:30',
    };
    const plainBlock = {
      product_id: 970,
      date: '2026-12-03',
      start_time: '10:00',
      end_time: '10:45',
    };
    const lineRequest = (productId: number, requiresStation: boolean) =>
      ({
        product: {
          id: String(productId),
          name: 'Servicio',
          requires_station: requiresStation,
          product_type: 'service',
          track_inventory: false,
        },
        quantity: 1,
      }) as any;
    const serviceLine = (id: string, productId: number, requiresStation: boolean, bookingData?: any) =>
      ({
        ...cartLine(id, productId),
        product: {
          id: String(productId),
          name: 'Servicio',
          requires_station: requiresStation,
          product_type: 'service',
        },
        ...(bookingData ? { booking: bookingData } : {}),
      }) as any;
    const freeCart = (items: any[], extra: Record<string, any> = {}) =>
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: null,
        linkedOrderNumber: null,
        items,
        ...extra,
      });
    const adoptedCart = (items: any[]) =>
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: 500,
        linkedOrderNumber: 'ORD500',
        items,
      });
    const expectNoBackendCalls = () => {
      expect(posApi.updateOrderItems).not.toHaveBeenCalled();
      expect(posApi.getOrderById).not.toHaveBeenCalled();
      expect(posApi.cancelOrder).not.toHaveBeenCalled();
      expect(stationBookings.rescheduleBooking).not.toHaveBeenCalled();
    };

    // P1-2
    it('asigna cada reserva de la orden a una sola línea: dos servicios iguales con estación', (done) => {
      service
        .loadFromOrder(
          order(700, [stationLine(1), stationLine(2)], [booking(41), booking(42)]),
        )
        .subscribe((state) => {
          expect(state.items.map((i) => i.booking?.booking_id)).toEqual([41, 42]);
          posApi.updateOrderItems.and.returnValue(of({ id: 700 }));
          posApi.getOrderById.and.returnValue(
            of(order(700, [stationLine(1), stationLine(2), productLine(3, 1)], [booking(41), booking(42)])),
          );
          service
            .addToCart({ product: { id: '1', name: 'Producto 1', track_inventory: false } as any, quantity: 1 })
            .subscribe(() => {
              const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
              expect(payload.filter((l: any) => l.product_id === 968).map((l: any) => l.booking_id)).toEqual([41, 42]);
              done();
            });
        });
    });

    // QUI-1089 r2 P3-2
    it('un horario legado [BOOKING:{…}] sin id no se hidrata como agenda nueva; con id sí', (done) => {
      const legacyBlock = '{"date":"2026-12-02","start_time":"09:00","end_time":"09:30"}';
      service
        .loadFromOrder(
          order(700, [
            { ...stationLine(1), notes: `[BOOKING:${legacyBlock}]` },
            { ...stationLine(2), notes: '[BOOKING:{"id":77,"date":"2026-12-02","start_time":"10:00","end_time":"10:30"}]' },
          ], []),
        )
        .subscribe((state) => {
          expect(state.items[0].booking).toBeUndefined();
          expect(state.items[1].booking?.booking_id).toBe(77);
          expect(state.pendingBookings.map((b) => b.id)).toEqual([77]);
          done();
        });
    });

    // r2 P3-1
    it('ignora las reservas canceladas de la orden: la línea toma la viva y el PUT no envía la cancelada', (done) => {
      service
        .loadFromOrder(
          order(700, [stationLine(1)], [
            { ...booking(41), status: 'cancelled' },
            { ...booking(42), start_time: '11:00', end_time: '11:30', status: 'confirmed' },
          ]),
        )
        .subscribe((state) => {
          expect(state.items[0].booking?.booking_id).toBe(42);
          expect(state.items[0].booking?.start_time).toBe('11:00');
          expect(state.pendingBookings.map((b) => b.id)).toEqual([42]);
          posApi.updateOrderItems.and.returnValue(of({ id: 700 }));
          posApi.getOrderById.and.returnValue(
            of(order(700, [stationLine(1), productLine(2, 1)], [{ ...booking(42), status: 'pending' }])),
          );
          service
            .addToCart({ product: { id: '1', name: 'Producto 1', track_inventory: false } as any, quantity: 1 })
            .subscribe(() => {
              const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
              expect(payload.find((l: any) => l.product_id === 968).booking_id).toBe(42);
              done();
            });
        });
    });

    describe('carrito libre: agendar no llama al backend', () => {
      it('estación + línea nueva: la línea queda con su agenda y su estación, sin llamadas', (done) => {
        freeCart([cartLine('a', 1)]);
        service
          .scheduleServiceLine({ block, line: lineRequest(968, true) })
          .subscribe(({ state, bookingId }) => {
            expect(bookingId).toBe(0);
            const line = state.items.find((i) => i.product.id === '968');
            expect(line?.booking?.station_id).toBe(3);
            expect(line?.booking?.date).toBe('2026-12-02');
            expect(line?.booking?.start_time).toBe('09:00');
            expect(line?.booking?.booking_id).toBeUndefined();
            expect(state.linkedOrderId).toBeNull();
            expectNoBackendCalls();
            done();
          });
      });

      // QUI-1193: the station deposit quote is stored on the line (never as a sale line).
      it('estación con anticipo: la línea guarda lo que la estación pide para reservar', (done) => {
        freeCart([cartLine('a', 1)]);
        stationBookings.stationCharge.and.returnValue(of({ mode: 'consumable', min_amount: 20000 }));
        service
          .scheduleServiceLine({ block, line: lineRequest(968, true) })
          .subscribe(({ state }) => {
            const line = state.items.find((i) => i.product.id === '968');
            expect(line?.booking?.station_charge).toEqual({ mode: 'consumable', min_amount: 20000 });
            expect(stationBookings.stationCharge).toHaveBeenCalledWith(
              jasmine.objectContaining({ stationId: 3, productId: 968, date: '2026-12-02', startTime: '09:00' }),
            );
            expect(state.items.length).toBe(2);
            done();
          });
      });

      it('estación sin anticipo: la línea queda sin cargo de estación', (done) => {
        freeCart([cartLine('a', 1)]);
        service
          .scheduleServiceLine({ block, line: lineRequest(968, true) })
          .subscribe(({ state }) => {
            const line = state.items.find((i) => i.product.id === '968');
            expect(line?.booking?.station_charge).toBeUndefined();
            done();
          });
      });

      // P3-4: the deposit rule depends on the line amount, so the quote follows quantity and price.
      describe('re-cotización del anticipo al cambiar cantidad o precio', () => {
        const noStock = (line: any) => ({ ...line, product: { ...line.product, track_inventory: false } });
        const stationLine = (charge?: any) =>
          noStock(
            serviceLine('s1', 968, true, {
              station_id: 3,
              date: '2026-12-02',
              start_time: '09:00',
              ...(charge ? { station_charge: charge } : {}),
            }),
          );
        const stationOf = () => service.cartState().items.find((i) => i.id === 's1')?.booking?.station_charge;

        it('cambiar la cantidad vuelve a cotizar con el nuevo monto de la línea y actualiza station_charge', (done) => {
          freeCart([stationLine({ mode: 'rental', min_amount: 500 })]);
          stationBookings.stationCharge.calls.reset();
          stationBookings.stationCharge.and.returnValue(of({ mode: 'rental', min_amount: 1500 }));
          service.updateCartItem({ itemId: 's1', quantity: 3 }).subscribe(() => {
            expect(stationBookings.stationCharge).toHaveBeenCalledWith(
              jasmine.objectContaining({ stationId: 3, productId: 968, lineAmount: 3000 }),
            );
            expect(stationOf()).toEqual({ mode: 'rental', min_amount: 1500 });
            done();
          });
        });

        it('cambiar el precio vuelve a cotizar con el precio nuevo', (done) => {
          freeCart([stationLine({ mode: 'rental', min_amount: 500 })]);
          stationBookings.stationCharge.calls.reset();
          stationBookings.stationCharge.and.returnValue(of({ mode: 'rental', min_amount: 900 }));
          service.updateCartItemPrice({ itemId: 's1', finalPrice: 2000 }).subscribe(() => {
            expect(stationBookings.stationCharge).toHaveBeenCalledWith(
              jasmine.objectContaining({ lineAmount: 2000 }),
            );
            expect(stationOf()).toEqual({ mode: 'rental', min_amount: 900 });
            done();
          });
        });

        it('una respuesta vieja no pisa la más reciente', (done) => {
          freeCart([stationLine({ mode: 'rental', min_amount: 500 })]);
          const first = new Subject<any>();
          const second = new Subject<any>();
          stationBookings.stationCharge.calls.reset();
          stationBookings.stationCharge.and.returnValues(first, second);
          service.updateCartItem({ itemId: 's1', quantity: 2 }).subscribe(() => {
            service.updateCartItem({ itemId: 's1', quantity: 3 }).subscribe(() => {
              second.next({ mode: 'rental', min_amount: 1500 });
              first.next({ mode: 'rental', min_amount: 1000 });
              expect(stationOf()).toEqual({ mode: 'rental', min_amount: 1500 });
              done();
            });
          });
        });

        it('una línea sin estación no cotiza', (done) => {
          freeCart([noStock(serviceLine('s1', 970, false, { date: '2026-12-03', start_time: '10:00' }))]);
          stationBookings.stationCharge.calls.reset();
          service.updateCartItem({ itemId: 's1', quantity: 2 }).subscribe(() => {
            expect(stationBookings.stationCharge).not.toHaveBeenCalled();
            done();
          });
        });
      });

      it('paquete con personas: la línea cuesta el total cotizado, cantidad 1 y nombre con las personas', (done) => {
        freeCart([]);
        const planBlock = {
          ...plainBlock,
          pax_adults: 3,
          pax_children: 1,
          plan_price_mode: 'per_group',
          quoted_price: 850000,
          quoted_unit_price: 850000,
          quoted_total_pax: 4,
        };
        service
          .scheduleServiceLine({ block: planBlock, line: lineRequest(970, false) })
          .subscribe(({ state }) => {
            const line = state.items[0];
            expect(line.quantity).toBe(1);
            expect(line.finalPrice).toBe(850000);
            expect(line.totalPrice).toBe(850000);
            expect(line.product.name).toContain('(paquete para 4 personas)');
            expect(line.booking?.pax_adults).toBe(3);
            expect(line.booking?.pax_children).toBe(1);
            expectNoBackendCalls();
            done();
          });
      });

      it('QUI-1153: tour por persona para 4, el cajero edita el valor: la línea queda con el valor editado y el precio por persona del nombre lo sigue', (done) => {
        freeCart([]);
        // The per-person name prints a price: the currency double needs `format`.
        (TestBed.inject(CurrencyFormatService) as { format?: (value: number) => string }).format =
          (value: number) => `$${value}`;
        const tourBlock = {
          ...plainBlock,
          pax_adults: 4,
          pax_children: 0,
          plan_price_mode: 'per_person',
          quoted_price: 3400000,
          quoted_unit_price: 850000,
          quoted_total_pax: 4,
        };
        service
          .scheduleServiceLine({ block: tourBlock, line: lineRequest(972, false) })
          .pipe(
            switchMap(({ state }) =>
              service.updateCartItemPrice({
                itemId: state.items[0].id,
                finalPrice: 3000000,
                reason: 'Precio acordado con el grupo',
              }),
            ),
          )
          .subscribe((state) => {
            const line = state.items[0];
            expect(line.quantity).toBe(1);
            expect(line.finalPrice).toBe(3000000);
            expect(line.totalPrice).toBe(3000000);
            expect(line.isPriceOverridden).toBeTrue();
            expect(line.product.name).toContain('4 personas ×');
            expect(line.product.name).toContain('750');
            expect(line.product.name).not.toContain('850');
            expect(state.summary.total).toBe(3000000);
            done();
          });
      });

      it('QUI-1158 pulido: el diálogo de precio de un paquete por persona pide el total del grupo y anticipa el precio por persona que queda en el nombre', (done) => {
        freeCart([]);
        (TestBed.inject(CurrencyFormatService) as { format?: (value: number) => string }).format =
          (value: number) => `$${value}`;
        const tourBlock = {
          ...plainBlock,
          pax_adults: 4,
          pax_children: 0,
          plan_price_mode: 'per_person',
          quoted_price: 3400000,
          quoted_unit_price: 850000,
          quoted_total_pax: 4,
        };
        service
          .scheduleServiceLine({ block: tourBlock, line: lineRequest(972, false) })
          .pipe(
            switchMap(({ state }) => {
              const hints = service.planPriceEditHints(state.items[0]);
              expect(hints?.label).toBe('Precio total del grupo (4 personas)');
              expect(hints?.helperFor('3000000')).toBe('Quedan 4 personas × $750000 por persona.');
              expect(hints?.helperFor('')).toBe('Escribe el total del grupo de 4 personas.');
              return service.updateCartItemPrice({ itemId: state.items[0].id, finalPrice: 3000000 });
            }),
          )
          .subscribe((state) => {
            // What the dialog previewed is what the line name shows.
            expect(state.items[0].product.name).toContain('4 personas × $750000');
            done();
          });
      });

      it('QUI-1158 pulido: paquete por grupo y servicio simple conservan el diálogo de siempre (sin pistas)', (done) => {
        freeCart([]);
        const planBlock = {
          ...plainBlock,
          pax_adults: 3,
          pax_children: 1,
          plan_price_mode: 'per_group',
          quoted_price: 850000,
          quoted_unit_price: 850000,
          quoted_total_pax: 4,
        };
        service
          .scheduleServiceLine({ block: planBlock, line: lineRequest(970, false) })
          .subscribe(({ state }) => {
            expect(service.planPriceEditHints(state.items[0])).toBeNull();
            expect(
              service.planPriceEditHints({ ...state.items[0], booking: undefined }),
            ).toBeNull();
            done();
          });
      });

      it('PR #1510 r5 P3-1: paquete por horas común (sin mín/máx ni eventos) conserva su nombre', (done) => {
        freeCart([]);
        const planBlock = {
          ...plainBlock,
          pax_adults: 1,
          pax_children: 0,
          plan_price_mode: 'per_group',
          quoted_price: 120000,
          quoted_unit_price: 120000,
          quoted_total_pax: 1,
          plan_group_sized: false,
        };
        service
          .scheduleServiceLine({ block: planBlock, line: lineRequest(971, false) })
          .subscribe(({ state }) => {
            const line = state.items[0];
            expect(line.product.name).not.toContain('paquete para');
            expect(line.booking?.plan_group_sized).toBeFalse();
            done();
          });
      });

      // PR #1510 r3 P1-1: the quote is the plan price before added taxes. The
      // server adds IVA on top of it (payments.service.ts `planQuote` →
      // `calculateProductTaxes`), so the cart must show that same gross total.
      const taxedPlanLine = (rate: string, isInclusive: boolean) => {
        const req = lineRequest(971, false);
        return {
          ...req,
          product: {
            ...req.product,
            price: 700000,
            final_price: isInclusive ? 700000 : 833000,
            tax_assignments: [
              { is_inclusive: isInclusive, tax_categories: { tax_rates: [{ rate }] } },
            ],
          },
        };
      };
      const planWithPax = {
        ...plainBlock,
        pax_adults: 4,
        pax_children: 0,
        plan_price_mode: 'per_group',
        quoted_price: 850000,
        quoted_unit_price: 850000,
        quoted_total_pax: 4,
      };

      it('paquete con IVA 19 % adicional: el carrito cobra la cotización + IVA, igual que el pedido del servidor', (done) => {
        freeCart([]);
        service
          .scheduleServiceLine({ block: planWithPax, line: taxedPlanLine('0.19', false) })
          .subscribe(({ state }) => {
            const line = state.items[0];
            expect(line.unitPrice).toBe(850000);
            expect(line.finalPrice).toBe(1011500);
            expect(line.totalPrice).toBe(1011500);
            expect(line.taxAmount).toBe(161500);
            expect(state.summary.total).toBe(1011500);
            done();
          });
      });

      it('paquete con impuesto incluido: el total sigue siendo la cotización', (done) => {
        freeCart([]);
        service
          .scheduleServiceLine({ block: planWithPax, line: taxedPlanLine('0.08', true) })
          .subscribe(({ state }) => {
            const line = state.items[0];
            expect(line.finalPrice).toBe(850000);
            expect(line.totalPrice).toBe(850000);
            expect(line.unitPrice).toBeCloseTo(787037.04, 2);
            expect(state.summary.total).toBe(850000);
            done();
          });
      });

      it('sin estación + línea nueva: la línea queda con su agenda, sin llamadas', (done) => {
        freeCart([]);
        service
          .scheduleServiceLine({ block: plainBlock, line: lineRequest(970, false) })
          .subscribe(({ state }) => {
            expect(state.items.length).toBe(1);
            expect(state.items[0].booking?.date).toBe('2026-12-03');
            expect(state.items[0].booking?.station_id).toBeNull();
            expectNoBackendCalls();
            done();
          });
      });

      it('línea existente (replacesItemId): se agenda sin mutar el objeto anterior', (done) => {
        const original = serviceLine('svc', 968, true);
        freeCart([cartLine('a', 1), original]);
        service
          .scheduleServiceLine({ block, replacesItemId: 'svc' })
          .subscribe(({ state }) => {
            const line = state.items.find((i) => i.id === 'svc');
            expect(line?.booking?.station_id).toBe(3);
            expect(original.booking).toBeUndefined();
            expect(state.items.find((i) => i.id === 'a')?.booking).toBeUndefined();
            expectNoBackendCalls();
            done();
          });
      });

      it('una línea que ya no está en el carrito falla sin tocar nada', (done) => {
        freeCart([cartLine('a', 1)]);
        service.scheduleServiceLine({ block, replacesItemId: 'gone' }).subscribe({
          next: () => fail('debía fallar'),
          error: (err) => {
            expect(err.message).toContain('ya no está en el carrito');
            expect(service.cartState().items.length).toBe(1);
            expectNoBackendCalls();
            done();
          },
        });
      });
    });

    // Hotfix G — la cocina (KDS, comanda, producción) lee `order_items.notes`:
    // PUT /items manda la nota del producto en `notes`; sin nota no envía la
    // clave y el servidor conserva la que la línea ya tenía.
    it('hotfix G: PUT /items envía siempre la nota del producto en `notes` (con saltos; vacía si no hay)', () => {
      const line = (id: string, notes?: string) =>
        ({
          id,
          itemType: 'product',
          product: { id: 5, name: 'Limonada' },
          quantity: 1,
          unitPrice: 1000,
          finalPrice: 1000,
          ...(notes !== undefined ? { notes } : {}),
        }) as any;
      const payload = (service as any).serializeItemsForAdoptedOrder([
        line('a', '  Sin hielo\nTodo junto  '),
        line('b'),
        line('c', '   '),
      ]);
      expect(payload[0].notes).toBe('Sin hielo\nTodo junto');
      // The note is not duplicated into `description` (it went stale on edit).
      expect(payload[0].description).toBeNull();
      // Always sent: '' means "no note" so a removed note stays removed.
      expect(payload[1].notes).toBe('');
      expect(payload[2].notes).toBe('');
    });

    it('hotfix G: al cargar una orden, cada línea trae su nota (sin el marcador de reserva) para editarla o quitarla', () => {
      const cartItem = (service as any).mapOrderItemToCartItem(
        {
          product_id: 5,
          product_name: 'Limonada',
          quantity: 1,
          unit_price: 1000,
          notes: 'Sin hielo\nTodo junto [BOOKING:{"booking_id":7}]',
        },
        null,
      );
      expect(cartItem.notes).toBe('Sin hielo\nTodo junto');
      const empty = (service as any).mapOrderItemToCartItem(
        { product_id: 5, product_name: 'Limonada', quantity: 1, unit_price: 1000, notes: null },
        null,
      );
      expect(empty.notes).toBeUndefined();
    });

    describe('orden en curso: el booking viaja en PUT /items', () => {
      it('un servicio nuevo lleva `booking` (sin booking_id) y el ya reservado solo `booking_id`', (done) => {
        adoptedCart([serviceLine('old', 968, true, { ...block, booking_id: 41 })]);
        posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
        posApi.getOrderById.and.returnValue(
          of(order(500, [stationLine(1), stationLine(2)], [booking(41), booking(42)])),
        );

        service
          .scheduleServiceLine({ block, line: lineRequest(968, true) })
          .subscribe(() => {
            const [orderId, payload] = posApi.updateOrderItems.calls.mostRecent().args;
            expect(orderId).toBe(500);
            expect(payload.length).toBe(2);
            const saved = payload.find((l: any) => l.booking_id === 41);
            const added = payload.find((l: any) => l.booking_id === undefined);
            expect(saved.booking).toBeUndefined();
            expect(added.booking).toEqual({
              station_id: 3,
              date: '2026-12-02',
              start_time: '09:00',
              end_time: '09:30',
            });
            expect(stationBookings.rescheduleBooking).not.toHaveBeenCalled();
            expect(service.cartState().items.map((i) => i.booking?.booking_id).sort()).toEqual([41, 42]);
            done();
          });
      });

      it('agendar una línea existente de la orden envía su bloque en el PUT', (done) => {
        adoptedCart([serviceLine('svc', 970, false)]);
        posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
        posApi.getOrderById.and.returnValue(
          of(order(500, [{ ...productLine(1, 970), products: embeddedProduct(970) }], [])),
        );

        service
          .scheduleServiceLine({ block: plainBlock, replacesItemId: 'svc' })
          .subscribe(() => {
            const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
            expect(payload[0].booking).toEqual({
              date: '2026-12-03',
              start_time: '10:00',
              end_time: '10:45',
            });
            done();
          });
      });

      it('si el servidor rechaza (409) el carrito no cambia y el error se propaga', (done) => {
        adoptedCart([cartLine('a', 1)]);
        const before = service.cartState();
        const conflict = { status: 409, error: { error_code: 'STATION_008', message: 'Ese horario se cruza' } };
        posApi.updateOrderItems.and.returnValue(throwError(() => conflict));

        service.scheduleServiceLine({ block, line: lineRequest(968, true) }).subscribe({
          next: () => fail('debía fallar'),
          error: (err) => {
            expect(err).toBe(conflict);
            expect(service.cartState()).toBe(before);
            expect(service.loading()).toBeFalse();
            expect(posApi.getOrderById).not.toHaveBeenCalled();
            expect(posApi.cancelOrder).not.toHaveBeenCalled();
            done();
          },
        });
      });
    });

    describe('reagendar una reserva guardada', () => {
      it('sin estación: mueve la reserva con reschedule y la línea conserva la nueva fecha', (done) => {
        const saved = { ...plainBlock, booking_id: 55 };
        freeCart([serviceLine('svc', 970, false, { date: '2026-12-01', start_time: '08:00', end_time: '08:45', booking_id: 55 })]);

        service
          .scheduleServiceLine({ block: saved, replacesItemId: 'svc' })
          .subscribe(({ state, bookingId }) => {
            expect(stationBookings.rescheduleBooking).toHaveBeenCalledOnceWith(saved);
            expect(bookingId).toBe(55);
            expect(state.items[0].booking?.date).toBe('2026-12-03');
            expect(state.items[0].booking?.booking_id).toBe(55);
            expect(posApi.updateOrderItems).not.toHaveBeenCalled();
            done();
          });
      });

      it('si el reagendado falla, la línea conserva su agenda anterior', (done) => {
        const old = { date: '2026-12-01', start_time: '08:00', end_time: '08:45', booking_id: 55 };
        freeCart([serviceLine('svc', 970, false, old)]);
        const taken = { status: 409, error: { message: 'Horario ocupado' } };
        stationBookings.rescheduleBooking.and.returnValue(throwError(() => taken));

        service
          .scheduleServiceLine({ block: { ...plainBlock, booking_id: 55 }, replacesItemId: 'svc' })
          .subscribe({
            next: () => fail('debía fallar'),
            error: (err) => {
              expect(err).toBe(taken);
              expect(service.cartState().items[0].booking).toEqual(old);
              done();
            },
          });
      });

      it('grilla: una reserva ya guardada en carrito libre agrega su línea con su id', (done) => {
        freeCart([]);
        service
          .scheduleServiceLine({ block: { ...block, booking_id: 55 }, line: lineRequest(968, true) })
          .subscribe(({ state }) => {
            expect(state.items.map((i) => i.booking?.booking_id)).toEqual([55]);
            expect(posApi.getOrderById).not.toHaveBeenCalled();
            done();
          });
      });
    });

    // QUI-1164 — the cart shows the people of a per-person package as the line
    // quantity; + / − add or remove one adult and the server quote re-prices it.
    describe('personas del paquete por persona (QUI-1164)', () => {
      const tourBlock = {
        ...plainBlock,
        product_id: 972,
        pax_adults: 3,
        pax_children: 1,
        plan_price_mode: 'per_person',
        quoted_price: 3400000,
        quoted_unit_price: 850000,
        quoted_total_pax: 4,
      };
      const tourQuote = (adults: number, children: number) => ({
        price: 850000 * (adults + children),
        final_price: 850000 * (adults + children),
        unit_price: 850000,
        price_mode: 'per_person',
        total_pax: adults + children,
        group_sized: true,
        return_date: null,
        label: 'Tour',
      });
      const scheduleTour = (blockData: Record<string, any> = tourBlock) =>
        service.scheduleServiceLine({ block: blockData, line: lineRequest(972, false) });

      beforeEach(() => {
        (TestBed.inject(CurrencyFormatService) as { format?: (value: number) => string }).format =
          (value: number) => `$${value}`;
        stationBookings.quotePlan.and.callFake((_id: number, body: any) =>
          of(tourQuote(body.pax_adults, body.pax_children)),
        );
      });

      it('+ suma un adulto: cotiza 4 adultos + 1 niño, la línea cuesta 5 personas y sigue siendo 1 unidad', (done) => {
        freeCart([]);
        scheduleTour()
          .pipe(switchMap(({ state }) => service.updatePlanLinePax(state.items[0].id, 5)))
          .subscribe((state) => {
            expect(stationBookings.quotePlan).toHaveBeenCalledOnceWith(972, {
              date: '2026-12-03',
              pax_adults: 4,
              pax_children: 1,
            });
            const line = state.items[0];
            expect(line.quantity).toBe(1);
            expect(planLinePax(line)).toBe(5);
            expect(line.booking?.pax_adults).toBe(4);
            expect(line.booking?.pax_children).toBe(1);
            expect(line.booking?.quoted_price).toBe(4250000);
            expect(line.booking?.quoted_total_pax).toBe(5);
            expect(line.finalPrice).toBe(4250000);
            expect(line.totalPrice).toBe(4250000);
            expect(line.product.name).toContain('5 personas ×');
            expect(state.summary.total).toBe(4250000);
            expect(service.cartState()).toBe(state);
            expect(service.planPaxPending().size).toBe(0);
            done();
          });
      });

      it('− resta un adulto: 2 adultos + 1 niño = 3 personas', (done) => {
        freeCart([]);
        scheduleTour()
          .pipe(switchMap(({ state }) => service.updatePlanLinePax(state.items[0].id, 3)))
          .subscribe((state) => {
            const line = state.items[0];
            expect(line.booking?.pax_adults).toBe(2);
            expect(line.booking?.pax_children).toBe(1);
            expect(line.finalPrice).toBe(2550000);
            expect(line.product.name).toContain('3 personas ×');
            done();
          });
      });

      it('− no deja el grupo sin adultos: 1 adulto + 2 niños no baja de 3 y no llama al servidor', (done) => {
        freeCart([]);
        scheduleTour({ ...tourBlock, pax_adults: 1, pax_children: 2, quoted_total_pax: 3, quoted_price: 2550000 })
          .pipe(switchMap(({ state }) => service.updatePlanLinePax(state.items[0].id, 2)))
          .subscribe({
            next: () => fail('debía rechazar'),
            error: (err: Error) => {
              expect(err.message).toBe(PLAN_PAX_MIN_MESSAGE);
              expect(stationBookings.quotePlan).not.toHaveBeenCalled();
              expect(service.cartState().items[0].booking?.pax_adults).toBe(1);
              done();
            },
          });
      });

      it('el servidor rechaza (sin cupos): la línea queda igual y se libera el + / −', (done) => {
        freeCart([]);
        const full = { status: 400, error: { message: 'No quedan cupos suficientes en este evento: queda 1 cupo.' } };
        stationBookings.quotePlan.and.returnValue(throwError(() => full));
        scheduleTour({ ...tourBlock, departure_id: 9 }).subscribe(({ state }) => {
          const before = state.items[0];
          service.updatePlanLinePax(before.id, 5).subscribe({
            next: () => fail('debía fallar'),
            error: (err) => {
              expect(err).toBe(full);
              expect(stationBookings.quotePlan.calls.mostRecent().args[1]).toEqual({
                date: '2026-12-03',
                departure_id: 9,
                pax_adults: 4,
                pax_children: 1,
              });
              expect(service.cartState().items[0]).toEqual(before);
              expect(service.planPaxPending().size).toBe(0);
              done();
            },
          });
        });
      });

      it('mientras cotiza, la línea marca las personas pedidas como pendientes', (done) => {
        freeCart([]);
        const answer = new Subject<any>();
        stationBookings.quotePlan.and.returnValue(answer);
        scheduleTour().subscribe(({ state }) => {
          const id = state.items[0].id;
          service.updatePlanLinePax(id, 5).subscribe(() => {
            expect(service.planPaxPending().has(id)).toBeFalse();
            done();
          });
          expect(service.planPaxPending().get(id)).toBe(5);
          answer.next(tourQuote(4, 1));
          answer.complete();
        });
      });

      it('precio editado (QUI-1153/QUI-1158): al sumar una persona se conserva el precio por persona acordado', (done) => {
        freeCart([]);
        scheduleTour({ ...tourBlock, pax_adults: 4, pax_children: 0 })
          .pipe(
            switchMap(({ state }) =>
              service.updateCartItemPrice({
                itemId: state.items[0].id,
                finalPrice: 3000000,
                reason: 'Precio acordado con el grupo',
              }),
            ),
            switchMap((state) => service.updatePlanLinePax(state.items[0].id, 5)),
          )
          .subscribe((state) => {
            const line = state.items[0];
            expect(line.booking?.pax_adults).toBe(5);
            expect(line.finalPrice).toBe(3750000);
            expect(line.totalPrice).toBe(3750000);
            expect(line.originalFinalPrice).toBe(4250000);
            expect(line.isPriceOverridden).toBeTrue();
            expect(line.priceOverrideReason).toBe('Precio acordado con el grupo');
            expect(line.product.name).toContain('5 personas ×');
            expect(line.product.name).toContain('750');
            expect(state.summary.total).toBe(3750000);
            done();
          });
      });

      it('sin edición de precio la línea queda al precio cotizado, sin marca de precio editado', (done) => {
        freeCart([]);
        scheduleTour()
          .pipe(switchMap(({ state }) => service.updatePlanLinePax(state.items[0].id, 5)))
          .subscribe((state) => {
            expect(state.items[0].isPriceOverridden).toBeFalsy();
            expect(state.items[0].originalFinalPrice).toBe(4250000);
            done();
          });
      });

      it('paquete por grupo: las personas no cambian desde el carrito', (done) => {
        freeCart([]);
        scheduleTour({ ...tourBlock, plan_price_mode: 'per_group', quoted_unit_price: 3400000 })
          .pipe(switchMap(({ state }) => service.updatePlanLinePax(state.items[0].id, 5)))
          .subscribe({
            next: () => fail('debía rechazar'),
            error: (err: Error) => {
              expect(err.message).toBe(PLAN_PAX_LOCKED_MESSAGE);
              expect(stationBookings.quotePlan).not.toHaveBeenCalled();
              done();
            },
          });
      });

      it('reserva ya guardada: conserva sus personas (se cambian cancelando y agendando de nuevo)', (done) => {
        freeCart([serviceLine('svc', 972, false, { ...tourBlock, booking_id: 55 })]);
        service.updatePlanLinePax('svc', 5).subscribe({
          next: () => fail('debía rechazar'),
          error: (err: Error) => {
            expect(err.message).toBe(PLAN_PAX_LOCKED_MESSAGE);
            expect(stationBookings.quotePlan).not.toHaveBeenCalled();
            done();
          },
        });
      });

      it('orden en curso: las personas no cambian desde el carrito', (done) => {
        adoptedCart([serviceLine('svc', 972, false, tourBlock)]);
        service.updatePlanLinePax('svc', 5).subscribe({
          next: () => fail('debía rechazar'),
          error: (err: Error) => {
            expect(err.message).toBe(PLAN_PAX_LOCKED_MESSAGE);
            expectNoBackendCalls();
            expect(stationBookings.quotePlan).not.toHaveBeenCalled();
            done();
          },
        });
      });
    });
  });

  describe('stationBookingOrderBlocker (QUI-649)', () => {
    it('bloquea agendar en carrito libre con líneas con adiciones (el pedido guardado no las admite)', () => {
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: null,
        items: [{ ...cartLine('a', 1), option_ids: [77] }, cartLine('b', 2)],
      });
      expect(service.stationBookingOrderBlocker()).toContain('adiciones');
      expect(service.stationBookingOrderBlocker('a')).toBeNull();
    });

    it('no bloquea con carrito libre sin adiciones ni con pedido ya adoptado', () => {
      seedCart(null);
      expect(service.stationBookingOrderBlocker()).toBeNull();
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: 500,
        items: [{ ...cartLine('a', 1), option_ids: [77] }],
      });
      expect(service.stationBookingOrderBlocker()).toBeNull();
    });
  });
});

/**
 * QUI-806 — el último producto del carrito no se vacía al eliminarlo.
 *
 * Síntoma reportado: en /admin/pos, al agregar 1 producto y pulsar
 * "Eliminar", el toast decía "Producto eliminado" pero la línea seguía
 * visible con su cantidad.
 *
 * Causa raíz (race condition): el effect de hidratación de carrito
 * (`initPersistence`) leía `cartState().items.length` DENTRO de su cuerpo
 * para hacer el guard "no pisar un carrito activo". Angular registraba
 * esa lectura como dependencia del effect, así que se re-evaluaba con
 * cada add/remove. La secuencia problemática era:
 *   1. Usuario elimina el último producto.
 *   2. `cartState.set({items: []})` re-evalúa el effect SINCRONAMENTE.
 *   3. `items.length === 0` → entra a la rama de hidratación.
 *   4. `loadFromStorage()` lee el valor PREVIO de localStorage
 *      (el debounce de 250ms del save aún no disparó).
 *   5. `cartState.set(saved)` restaura el item eliminado.
 *   6. 250ms después, `saveToStorage` persiste el item restaurado.
 *
 * Fix: el guard interno se mantiene (sigue siendo importante no pisar un
 * carrito activo al cambiar de tienda), pero la lectura se envuelve en
 * `untracked()` para que NO sea dependencia del effect. El effect
 * ahora solo re-dispara cuando cambia la tienda activa.
 */
describe('PosCartService — removeFromCart (modo libre, QUI-806)', () => {
  let service: PosCartService;
  let stationBookings: ReturnType<typeof stationBookingsStub>;

  const cartLine = (id: string) =>
    ({
      id,
      product: { id: id, name: `Item ${id}` },
      quantity: 1,
      unitPrice: 1000,
      finalPrice: 1000,
      totalPrice: 1000,
      taxAmount: 0,
      itemType: 'product',
      addedAt: new Date(),
    }) as any;

  const seedCartWithOneItem = () => {
    service.cartState.set({
      ...service.cartState(),
      linkedOrderId: null,
      linkedOrderNumber: null,
      items: [cartLine('only-item')],
    });
  };

  beforeEach(() => {
    stationBookings = stationBookingsStub();
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookings },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('vacía el carrito al eliminar el único producto (modo libre)', (done) => {
    seedCartWithOneItem();
    expect(service.cartState().items.length).toBe(1);

    service.removeFromCart('only-item').subscribe((state) => {
      // El cart DEBE quedar vacío tras eliminar el único item.
      expect(state.items.length).toBe(0);
      expect(service.cartIsEmpty()).toBe(true);
      done();
    });
  });
  it('repesar anota la unidad elegida y, sin ella, la limpia (PR #1062 ronda 4, punto 2)', () => {
    service.cartState.set({
      ...service.cartState(),
      linkedOrderId: null,
      linkedOrderNumber: null,
      items: [
        {
          ...cartLine('weigh'),
          is_weight_product: true,
          weight: 0.3,
          weight_unit: 'kg',
          weighed_as: { code: 'g', amount: 300 },
        },
      ],
    });

    service
      .updateCartItemWeight('weigh', 0.5, 'kg', { code: 'lb', amount: 1 })
      .subscribe();
    let line = service.cartState().items[0];
    expect(line.weight).toBe(0.5);
    expect(line.totalPrice).toBe(500);
    expect(line.weighed_as).toEqual({ code: 'lb', amount: 1 });

    // Báscula: llega en la principal, el tiquete usa el peso.
    service.updateCartItemWeight('weigh', 0.7, 'kg').subscribe();
    line = service.cartState().items[0];
    expect(line.weighed_as).toBeNull();
  });

  it('repesar cambiando de unidad recalcula el factor a stock para la nueva unidad (no lo deja en null)', async () => {
    const stockUnitsPerUnit = jasmine
      .createSpy('stockUnitsPerUnit')
      .and.callFake(async (_product: unknown, code: string) => (code === 'g' ? 1 : 1000));
    (service as any).saleUnitService = { stockUnitsPerUnit };
    service.cartState.set({
      ...service.cartState(),
      linkedOrderId: null,
      linkedOrderNumber: null,
      items: [
        {
          ...cartLine('weigh'),
          is_weight_product: true,
          weight: 0.18,
          weight_unit: 'kg',
          stock_units_per_weight_unit: 1000,
        },
      ],
    });

    service.updateCartItemWeight('weigh', 250, 'g').subscribe();
    // Sincrónico: el factor de kg ya no vale para g.
    expect(service.cartState().items[0].stock_units_per_weight_unit).toBeNull();

    await Promise.resolve();
    await Promise.resolve();
    const line = service.cartState().items[0];
    expect(stockUnitsPerUnit).toHaveBeenCalledWith(line.product, 'g');
    expect(line.weight_unit).toBe('g');
    expect(line.stock_units_per_weight_unit).toBe(1);
  });
});


/**
 * C.6 CP-pos-exclusive-tax-double-charge — el subtotal del resumen compone
 * la base NETA recibida (`unitPrice` neto × `lineUnits`), nunca
 * `grossTotal − taxAmount` (celda 4 de la matriz: con truncado DIAN la
 * resta no es exacta y deja un residuo huérfano entre Subtotal e IVA).
 *
 * PENDIENTE DE CORRER: `ng test` exige ChromeHeadless y esta máquina no
 * tiene binario de Chrome (`which chrome` vacío). Comando para Rafael, desde
 * `apps/frontend`: `npx ng test --watch=false
 * --browsers=ChromeHeadlessNoSandbox --include` apuntando a este spec.
 * (El glob no se escribe aquí: la secuencia de cierre de comentario que
 * lleva dentro termina el bloque y el resto se compila como código.)
 */
describe('PosCartService — calculateSummary base neta (C.6)', () => {
  let service: PosCartService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: {} },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  const orderWith = (items: any[]) => ({
    id: 502,
    order_number: 'ORD-C6-001',
    notes: '',
    users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
    order_promotions: [],
    coupon_uses: [],
    order_items: items,
  });

  const adopted = {
    id: '1',
    name: 'Producto 1',
    sku: 'SKU-1',
    price: 1000,
    final_price: 1000,
  };

  it('el subtotal es la base neta (unit × qty), no el bruto menos impuesto', (done) => {
    // Base 1000 × 2 = 2000. La resta vieja daba 2000 − 380 = 1620 por el
    // mapeo `tax_amount_item × quantity` (doble conteo ajeno a C.6).
    const order = orderWith([
      {
        product_id: 1,
        product_name: 'Producto 1',
        quantity: 2,
        unit_price: 1000,
        final_unit_price: 1000,
        total_price: 2000,
        tax_amount_item: 190,
        products: adopted,
      },
    ]);

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.summary.subtotal).toBe(2000);
      done();
    });
  });

  it('con impuesto en cero el subtotal coincide con el bruto', (done) => {
    const order = orderWith([
      {
        product_id: 2,
        product_name: 'Producto 2',
        quantity: 1,
        unit_price: 5000,
        final_unit_price: 5000,
        total_price: 5000,
        tax_amount_item: 0,
        products: { ...adopted, id: '2', name: 'Producto 2' },
      },
    ]);

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.summary.subtotal).toBe(5000);
      done();
    });
  });
});

/**
 * Impuesto INCLUIDO en el precio publicado — el carrito no puede volver a
 * sumarlo (caso de producción: store 105 "Pollo Arabe", producto 4258
 * "1/4 de Pollo", 14-sep-2026).
 *
 * SÍNTOMA: el cajero tocaba dos veces la tarjeta del mismo producto y el
 * cobro respondía HTTP 400 `POS_PRICE_OVERRIDE_NOT_ALLOWED_001` — "El
 * producto no permite editar el precio en POS" — sin que nadie hubiera
 * editado un precio.
 *
 * CAUSA: `processAddToCart` tiene dos ramas y sólo una tomaba el precio del
 * servidor. La de ALTA sin variante usaba `product.final_price` (ya resuelto
 * por el backend con `is_inclusive`), pero la de MERGE —y la de alta CON
 * variante— recalculaban con `calculateItemFinalPriceWithBase`, que multiplica
 * por `1 + calculateRateSum(product)`. `calculateRateSum` suma las tasas sin
 * mirar `is_inclusive` ni una vez, así que con INC 8 % incluido la línea
 * pasaba de 18.500 a 19.980: el impuesto que ya venía DENTRO del precio se
 * sumaba una segunda vez, en el cliente.
 *
 * POR QUÉ TERMINABA EN UN 400: el POS manda ese número como
 * `final_unit_price`. `payments.service.ts` (`buildPosOrderItem`) reconstruye
 * el precio de catálogo (18.500), ve una diferencia de 1.480 ≥ 0,01, lo
 * clasifica como override manual y, con `allow_pos_price_override = false`,
 * rechaza el cobro. El guard del backend estaba bien; el dato que llegaba
 * estaba mal.
 *
 * ALCANCE REAL EN PROD: desde que nació la asignación INC (12-sep-2026) no
 * existía UNA SOLA línea `POS-xxxx` con `quantity >= 2` en esa tienda. El
 * defecto bloqueaba el 100 % de las ventas POS con producto repetido.
 *
 * POR QUÉ LA SUITE PASABA EN VERDE: ningún test agregaba dos veces el mismo
 * producto con `is_inclusive = true`. De ahí este bloque.
 *
 * PENDIENTE DE CORRER: `ng test` exige ChromeHeadless y esta máquina no tiene
 * binario de Chrome. Estos casos los verifica CI.
 */
describe('PosCartService — precio con impuesto incluido al repetir producto', () => {
  let service: PosCartService;

  /**
   * Espejo del producto real: precio publicado 18.500 con INC 8 % INCLUIDO.
   * `final_price` es lo que devuelve el backend (`resolveLineTotals`): con
   * impuesto incluido NO crece, por eso vale lo mismo que `price`.
   */
  const inclusiveProduct = () =>
    ({
      id: '4258',
      name: '1/4 de Pollo',
      sku: 'PA54',
      price: 18500,
      final_price: 18500,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [
        {
          product_id: 4258,
          tax_category_id: 96,
          is_inclusive: true,
          tax_categories: {
            id: 96,
            name: 'INC',
            tax_type: 'inc',
            is_inclusive: true,
            // La fila de la TASA dice lo contrario que la asignación; la
            // precedencia canónica (asignación > categoría > tasa) hace ganar
            // a la asignación, igual que en `final-price.util.ts` del backend.
            tax_rates: [{ id: 68, rate: '0.08', is_inclusive: false }],
          },
        },
      ],
    }) as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            // Producto por pieza: toda la aritmética colapsa a la histórica.
            configFor: () => ({
              priceUnitQuantity: 1,
              unitsPerCapture: 1,
              captureUnit: null,
            }),
          },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolve: (product: any, variant?: any) => ({
              unitPrice: Number(
                variant?.price_override ?? product?.base_price ?? 0,
              ),
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('repetir la tarjeta del producto no le suma el impuesto ya incluido', (done) => {
    const product = inclusiveProduct();

    service.addToCart({ product, quantity: 1 }).subscribe((first) => {
      // Alta: el precio sale del servidor, intacto.
      expect(first.items.length).toBe(1);
      expect(first.items[0].finalPrice).toBe(18500);

      // Segunda pulsación de la MISMA tarjeta: la línea se fusiona.
      service.addToCart({ product, quantity: 1 }).subscribe((merged) => {
        expect(merged.items.length).toBe(1);
        expect(merged.items[0].quantity).toBe(2);
        // La invariante: el precio unitario NO cambia por fusionar. 19.980
        // era el defecto (18.500 × 1,08) y es lo que disparaba el 400.
        expect(merged.items[0].finalPrice).toBe(18500);
        expect(merged.items[0].totalPrice).toBe(37000);
        done();
      });
    });
  });

  /** Como cajera, si acordé un precio y leo otra unidad, quiero que siga el que escribí. */
  it('QUI-1224 T37.2: repetir un producto con precio escrito a mano conserva ese precio', (done) => {
    const product = inclusiveProduct();
    service.addToCart({ product, quantity: 1 }).subscribe((first) => {
      service
        .updateCartItemPrice({ itemId: first.items[0].id, finalPrice: 10800, reason: 'Acuerdo' })
        .subscribe(() => {
          service.addToCart({ product, quantity: 2 }).subscribe((merged) => {
            expect(merged.items.length).toBe(1);
            const [line] = merged.items;
            expect(line.quantity).toBe(3);
            expect(line.finalPrice).toBe(10800);
            expect(line.unitPrice).toBe(10000);
            expect(line.totalPrice).toBe(32400);
            expect(line.taxAmount).toBe(2400);
            expect(line.isPriceOverridden).toBeTrue();
            expect(line.priceOverrideReason).toBe('Acuerdo');
            expect(line.originalFinalPrice).toBe(18500);
            expect(merged.summary.total).toBe(32400);
            done();
          });
        });
    });
  });

  it('QUI-1224 T37.2: con una adición por línea el precio escrito tampoco cambia al repetir', (done) => {
    const request = {
      product: inclusiveProduct(),
      quantity: 1,
      option_ids: [12],
      option_delta: 3000,
      option_delta_parts: { per_unit: 0, per_line: 3000 },
    } as any;
    service.addToCart(request).subscribe((first) => {
      service
        .updateCartItemPrice({ itemId: first.items[0].id, finalPrice: 1000 })
        .subscribe(() => {
          service.addToCart(request).subscribe(({ items: [line] }) => {
            expect(line.quantity).toBe(2);
            expect(line.finalPrice).toBe(1000);
            expect(line.totalPrice).toBe(2000);
            expect(line.option_delta).toBe(1500);
            expect(line.originalFinalPrice).toBe(20000);
            done();
          });
        });
    });
  });

  it('QUI-1162: un servicio no agendable se repite como ítem normal: suma cantidad en la misma línea', (done) => {
    const product = { ...inclusiveProduct(), product_type: 'service', requires_booking: false };

    service.addToCart({ product, quantity: 1 }).subscribe(() => {
      service.addToCart({ product, quantity: 1 }).subscribe((merged) => {
        expect(merged.items.length).toBe(1);
        expect(merged.items[0].quantity).toBe(2);
        expect(merged.items[0].booking).toBeFalsy();
        done();
      });
    });
  });

  it('QUI-1162: repetir un servicio no agendable con precio editado abre otra línea y conserva lo editado', (done) => {
    const product = { ...inclusiveProduct(), product_type: 'service', requires_booking: false };

    service.addToCart({ product, quantity: 1 }).subscribe((first) => {
      service
        .updateCartItemPrice({ itemId: first.items[0].id, finalPrice: 80000 })
        .subscribe(() => {
          service.addToCart({ product, quantity: 1 }).subscribe((state) => {
            expect(state.items.length).toBe(2);
            const edited = state.items.find((item) => item.isPriceOverridden);
            expect(edited?.quantity).toBe(1);
            expect(edited?.finalPrice).toBe(80000);
            expect(edited?.totalPrice).toBe(80000);
            const fresh = state.items.find((item) => !item.isPriceOverridden);
            expect(fresh?.quantity).toBe(1);
            expect(fresh?.finalPrice).toBe(18500);
            done();
          });
        });
    });
  });

  it('QUI-1162: repetir un servicio no agendable con nota abre otra línea y conserva la nota de cada trabajo', (done) => {
    const product = { ...inclusiveProduct(), product_type: 'service', requires_booking: false };

    service.addToCart({ product, quantity: 1 }).subscribe((first) => {
      service
        .updateCartItem({ itemId: first.items[0].id, quantity: 1, notes: 'Placa ABC123' })
        .subscribe(() => {
          service.addToCart({ product, quantity: 1 }).subscribe((state) => {
            expect(state.items.length).toBe(2);
            const noted = state.items.find((item) => item.notes === 'Placa ABC123');
            expect(noted?.quantity).toBe(1);
            const fresh = state.items.find((item) => item.notes !== 'Placa ABC123');
            expect(fresh?.quantity).toBe(1);
            expect(fresh?.notes).toBeFalsy();
            done();
          });
        });
    });
  });

  it('QUI-1162: un servicio agendable sigue en líneas separadas, una por reserva', (done) => {
    const product = { ...inclusiveProduct(), product_type: 'service', requires_booking: true };

    service.addToCart({ product, quantity: 1 }).subscribe(() => {
      service.addToCart({ product, quantity: 1 }).subscribe((state) => {
        expect(state.items.length).toBe(2);
        expect(state.items.map((item) => item.quantity)).toEqual([1, 1]);
        done();
      });
    });
  });

  it('la variante toma su propio final_price desde el primer agregado', (done) => {
    // La rama de alta CON variante usaba la misma función defectuosa, así que
    // un producto con variantes e impuesto incluido rompía sin repetir nada.
    const product = { ...inclusiveProduct(), has_variants: true };
    const variant = {
      id: 991,
      sku: 'PA54-G',
      price_override: 18500,
      final_price: 18500,
      stock: 0,
      track_inventory_override: false,
    } as any;

    service.addToCart({ product, quantity: 1, variant }).subscribe((state) => {
      expect(state.items.length).toBe(1);
      expect(state.items[0].finalPrice).toBe(18500);
      done();
    });
  });

  it('sin final_price del servidor sigue valiendo la aritmética local para tasa agregada', (done) => {
    // Respaldo, no camino feliz: si el payload no trae `final_price`, la tasa
    // EXCLUSIVA debe seguir sumándose o la línea se cobraría de menos.
    const product = {
      ...inclusiveProduct(),
      id: '9001',
      name: 'Producto con IVA agregado',
      price: 10000,
      final_price: null,
      tax_assignments: [
        {
          product_id: 9001,
          tax_category_id: 1,
          is_inclusive: false,
          tax_categories: {
            id: 1,
            name: 'IVA',
            tax_type: 'iva',
            is_inclusive: false,
            tax_rates: [{ id: 1, rate: '0.19', is_inclusive: false }],
          },
        },
      ],
    } as any;

    service.addToCart({ product, quantity: 1 }).subscribe((state) => {
      expect(state.items[0].finalPrice).toBe(11900);
      done();
    });
  });

  // PR #1062 ronda 2 (bajo) — principal = unidad de stock (g, sin conversión
  // automática): pesar en lb debe dejar "1 lb" en el tiquete, no "453,59 g".
  it('guarda la unidad elegida por el cajero aunque la automática no convierta', (done) => {
    const product = inclusiveProduct();
    service
      .addToCart({
        product,
        quantity: 453.59237,
        sale_unit_override: {
          code: 'lb',
          stock_units_per_sale_unit: 453.59237,
          price_unit_code: 'g',
        },
      })
      .subscribe((state) => {
        expect(state.items[0].sale_unit_code).toBe('lb');
        expect(state.items[0].stock_units_per_sale_unit).toBe(453.59237);
        expect(state.items[0].price_unit_code).toBe('g');
        done();
      });
  });

  it('pesar en la misma unidad de stock no anota conversión', (done) => {
    const product = inclusiveProduct();
    service
      .addToCart({
        product,
        quantity: 500,
        sale_unit_override: {
          code: 'g',
          stock_units_per_sale_unit: 1,
          price_unit_code: 'g',
        },
      })
      .subscribe((state) => {
        expect(state.items[0].sale_unit_code).toBeNull();
        expect(state.items[0].stock_units_per_sale_unit).toBeNull();
        expect(state.items[0].price_unit_code).toBeNull();
        done();
      });
  });

  // QUI-1080 ronda 2 (15A) — la línea anota la DIMENSIÓN de su unidad: solo
  // las medibles (peso, longitud, volumen) usan el botón de unidad.
  const withStockDimension = (dimension: string) => {
    (service as any).saleUnitService = {
      configFor: () => ({
        priceUnitQuantity: 1,
        unitsPerCapture: 1,
        captureUnit: null,
        stockUnit: { id: 1, code: 'x', name: 'x', dimension, factorToBase: 1 },
      }),
    };
  };

  it('15A: 300 g pesados anotan dimensión mass y la línea es medible (botón)', (done) => {
    withStockDimension('mass');
    service
      .addToCart({
        product: inclusiveProduct(),
        quantity: 300,
        sale_unit_override: {
          code: 'kg',
          stock_units_per_sale_unit: 1000,
          price_unit_code: 'kg',
        },
      })
      .subscribe((state) => {
        expect(state.items[0].sale_unit_dimension).toBe('mass');
        expect(isMeasurableLine(state.items[0])).toBe(true);
        done();
      });
  });

  it('P2: reeditar a «und» un producto con unidad adicional conserva los +/-', (done) => {
    withStockDimension('count');
    service
      .addToCart({
        product: inclusiveProduct(),
        quantity: 12,
        sale_unit_override: {
          code: 'caja',
          stock_units_per_sale_unit: 12,
          price_unit_code: 'und',
        },
      })
      .subscribe((added) => {
        const itemId = added.items[0].id;
        expect(isMeasurableLine(added.items[0])).toBe(false);
        service
          .updateCartItem({
            itemId,
            quantity: 5,
            sale_unit_code: 'und',
            stock_units_per_sale_unit: 1,
            price_unit_code: 'und',
          })
          .subscribe((state) => {
            const line = state.items[0];
            expect(line.sale_unit_code).toBe('und');
            expect(line.sale_unit_dimension).toBe('count');
            expect(isMeasurableLine(line)).toBe(false);
            // Totales sin cambio: 5 unidades al precio de siempre.
            expect(line.totalPrice).toBe(line.finalPrice * 5);
            done();
          });
      });
  });

  // QUI-1080 ronda 3 (28A) — caja/docena se edita SIEMPRE en su unidad de
  // venta: el +/- del carrito suma UNA docena (12 piezas), nunca una pieza.
  it('28A: 2 docenas con +1 = 3 docenas (36 und), mismo total por pieza', (done) => {
    withStockDimension('count');
    service
      .addToCart({
        product: inclusiveProduct(),
        quantity: 24,
        sale_unit_override: {
          code: 'docena',
          stock_units_per_sale_unit: 12,
          price_unit_code: 'und',
        },
      })
      .subscribe((added) => {
        const dozens = added.items[0];
        expect(isCountSaleUnitLine(dozens)).toBe(true);
        expect(formatSaleQuantity(dozens)).toBe('2 docena');
        // Lo que hace el stepper del carrito al tocar "+".
        const next = countSaleUnitsToStock(dozens, resolveSaleQuantity(dozens) + 1);
        service
          .updateCartItem({ itemId: dozens.id, quantity: next })
          .subscribe((state) => {
            const line = state.items[0];
            // Al servidor sigue yendo la unidad mínima (und) y la docena anotada.
            expect(line.quantity).toBe(36);
            expect(line.sale_unit_code).toBe('docena');
            expect(line.stock_units_per_sale_unit).toBe(12);
            expect(formatSaleQuantity(line)).toBe('3 docena');
            expect(resolveSaleUnitSnapshot(line)).toEqual({
              sale_unit_code: 'docena',
              sale_quantity: 3,
              // QUI-1096 — la unidad del precio viaja para la reimpresión.
              price_unit_code: 'und',
            });
            // Totales sin cambio de regla: 36 piezas al precio de siempre.
            expect(line.totalPrice).toBe(line.finalPrice * 36);
            done();
          });
      });
  });
});

/**
 * CP-pos-exclusive-tax-double-charge — C.8, tercera boca (2026-09-14).
 *
 * `processApplyTierToCartItem` pasaba `calculateRateSum(product)` (ciego a
 * `is_inclusive`) como `taxRate` a `PriceResolverService.resolveWithTier`,
 * que suma `unitPrice*(1+taxRate)` sin mirar si la tasa ya vive dentro del
 * precio. Con una tarifa de cliente fijando 15.000 sobre un producto con IVA/
 * INC INCLUIDO del 8 %, el resultado era `unitPrice` 15.000 (mal: la base
 * neta real es 13.888,89) y `unitPriceWithTax` 16.200 (mal: el bruto ya es
 * 15.000, no crece). El caso EXCLUSIVO (19 %) ya funcionaba bien y sirve de
 * regresión negativa.
 *
 * Se usa el `PriceResolverService` REAL (no un stub) porque no tiene
 * dependencias propias y es exactamente la pieza cuyo contrato con el nuevo
 * reparto neto/bruto hay que validar de punta a punta.
 */
describe('PosCartService — tarifa de cliente con impuesto incluido (C.8, tercera boca)', () => {
  let service: PosCartService;

  const buildTieredProduct = (
    taxAssignments: any[],
    productOverrides: Record<string, unknown> = {},
  ) =>
    ({
      id: 7001,
      name: 'Producto con tarifa Mayorista',
      sku: 'MAY-01',
      price: 20000, // base_price sin tarifa — irrelevante, la tarifa fija 15.000
      final_price: 20000,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      has_multiple_price_tiers: true,
      enabled_price_tier_ids: [501],
      product_variants: [],
      tax_assignments: taxAssignments,
      ...productOverrides,
    }) as any;

  const mayoristaTier = { id: 501, name: 'Mayorista', discount_percentage: 0 } as any;
  const overrideAt15000 = [
    { variant_id: null, price_tier_id: 501, override_price: 15000, override_units_per_package: null },
  ] as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService, // real: sin dependencias, es la pieza bajo prueba
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({
              priceUnitQuantity: 1,
              unitsPerCapture: 1,
              captureUnit: null,
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('IVA/INC INCLUIDO del 8%: la tarifa de 15.000 es el bruto — no crece, y la base neta despeja a 13.888,89', (done) => {
    const product = buildTieredProduct([
      {
        product_id: 7001,
        tax_category_id: 96,
        is_inclusive: true,
        tax_categories: {
          id: 96,
          name: 'INC',
          is_inclusive: true,
          tax_rates: [{ id: 68, rate: '0.08', is_inclusive: false }],
        },
      },
    ]);

    service.addToCart({ product, quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;
      service
        .applyTierToCartItem(itemId, mayoristaTier, overrideAt15000)
        .subscribe((state) => {
          const item = state.items[0];
          expect(item.finalPrice).toBe(15000);
          expect(item.unitPrice).toBe(13888.89);
          done();
        });
    });
  });

  it('IVA EXCLUSIVO del 19% (regresión): la tarifa de 15.000 sigue siendo la base neta y el bruto sube a 17.850', (done) => {
    const product = buildTieredProduct([
      {
        product_id: 7001,
        tax_category_id: 1,
        is_inclusive: false,
        tax_categories: {
          id: 1,
          name: 'IVA',
          is_inclusive: false,
          tax_rates: [{ id: 1, rate: '0.19', is_inclusive: false }],
        },
      },
    ]);

    service.addToCart({ product, quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;
      service
        .applyTierToCartItem(itemId, mayoristaTier, overrideAt15000)
        .subscribe((state) => {
          const item = state.items[0];
          expect(item.unitPrice).toBe(15000);
          expect(item.finalPrice).toBe(17850);
          done();
        });
    });
  });

  it('mixto — INC 8% incluido + IVA 19% adicional: el bruto de tarifa no se pierde y la base neta despeja sólo lo inclusivo', (done) => {
    // Sin casos reales hoy (QUI-832: 0 filas cruzan tarifa aplicada + impuesto
    // inclusivo en toda la base), pero la fórmula debe sostenerse si aparece.
    const product = buildTieredProduct([
      {
        product_id: 7001,
        tax_category_id: 96,
        is_inclusive: true,
        tax_categories: {
          id: 96,
          name: 'INC',
          is_inclusive: true,
          tax_rates: [{ id: 68, rate: '0.08', is_inclusive: false }],
        },
      },
      {
        product_id: 7001,
        tax_category_id: 1,
        is_inclusive: false,
        tax_categories: {
          id: 1,
          name: 'IVA',
          is_inclusive: false,
          tax_rates: [{ id: 1, rate: '0.19', is_inclusive: false }],
        },
      },
    ]);

    service.addToCart({ product, quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;
      service
        .applyTierToCartItem(itemId, mayoristaTier, overrideAt15000)
        .subscribe((state) => {
          const item = state.items[0];
          // netBase = 15.000 / 1.08 = 13.888,888... → 13.888,89
          expect(item.unitPrice).toBe(13888.89);
          // bruto = 15.000 (INC ya adentro) + 13.888,89 × 0,19 = 17.638,89
          expect(item.finalPrice).toBe(17638.89);
          done();
        });
    });
  });
});

/**
 * QUI-1277 — código de una presentación escaneado con adiciones: la línea
 * cobra la presentación MÁS la adición, igual que el servidor (tarifa +
 * adición). Antes el precio de la tarifa pisaba la adición.
 */
describe('PosCartService — presentación escaneada con adiciones (QUI-1277)', () => {
  let service: PosCartService;

  const sixPackTier = {
    id: 5,
    name: 'Six-pack',
    discount_percentage: 0,
    is_package_unit: true,
    units_per_package: 6,
  } as any;
  const product = {
    id: 8001,
    name: 'Cerveza',
    sku: 'CER-01',
    price: 6000,
    final_price: 6000,
    stock: 0,
    track_inventory: false,
    isActive: true,
    has_variants: false,
    has_multiple_price_tiers: true,
    enabled_price_tier_ids: [5],
    product_variants: [],
    tax_assignments: [],
  } as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        {
          provide: PriceTierCacheService,
          useValue: {
            getActiveTiers: () => of([sixPackTier]),
            readProductOverrides: () =>
              of([{ variant_id: null, price_tier_id: 5, override_price: 30000, override_units_per_package: null }]),
            invalidate: () => undefined,
          },
        },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('el total de la línea suma la adición por unidad al precio de la presentación', (done) => {
    service
      .addToCart({
        product,
        quantity: 1,
        option_ids: [11],
        option_delta: 2000,
        option_delta_parts: { per_unit: 2000, per_line: 0 },
        scannedPriceTierId: 5,
      } as any)
      .subscribe((state) => {
        const item = state.items[0];
        expect(item.applied_price_tier_id).toBe(5);
        expect(item.finalPrice).toBe(32000);
        expect(item.totalPrice).toBe(32000);
        expect(item.option_delta).toBe(2000);
        // El cobro manda `unit_price` sin la adición: queda el de la tarifa.
        expect(item.unitPrice - (item.option_delta ?? 0)).toBe(30000);
        expect(state.summary.total).toBe(32000);
        done();
      });
  });

  it('la adición por línea se reparte entre los paquetes de la línea', (done) => {
    service
      .addToCart({
        product,
        quantity: 2,
        option_ids: [12],
        option_delta: 1500,
        option_delta_parts: { per_unit: 0, per_line: 3000 },
        scannedPriceTierId: 5,
      } as any)
      .subscribe((state) => {
        const item = state.items[0];
        expect(item.finalPrice).toBe(31500);
        expect(item.totalPrice).toBe(63000);
        done();
      });
  });

  it('QUI-1224 T37.2: leer otra vez la presentación con precio escrito suma sin cambiarlo', async () => {
    const pack = { product, quantity: 1, scannedPriceTierId: 5 } as any;
    const { items } = await firstValueFrom(service.addToCart(pack));
    await firstValueFrom(service.updateCartItemPrice({ itemId: items[0].id, finalPrice: 28000 }));
    const state = await firstValueFrom(service.addToCart(pack));
    expect(state.items.length).toBe(1);
    expect(state.items[0].quantity).toBe(2);
    expect(state.items[0].finalPrice).toBe(28000);
    expect(state.items[0].applied_price_tier_id).toBe(5);
    expect(state.summary.total).toBe(56000);
  });

  it('QUI-1224 T37.2: la presentación no se mezcla con la unidad suelta de precio escrito', async () => {
    const { items } = await firstValueFrom(service.addToCart({ product, quantity: 1 }));
    await firstValueFrom(service.updateCartItemPrice({ itemId: items[0].id, finalPrice: 5000 }));
    const state = await firstValueFrom(
      service.addToCart({ product, quantity: 1, scannedPriceTierId: 5 } as any),
    );
    expect(state.items.map((item) => [item.quantity, item.finalPrice])).toEqual([[1, 30000], [1, 5000]]);
  });

  it('QUI-1224 T37.2: si la presentación responde tarde no pisa el precio recién escrito', async () => {
    const late = new Subject<any>();
    TestBed.inject(PriceTierCacheService).readProductOverrides = () => late;
    service.addToCart({ product, quantity: 1, scannedPriceTierId: 5 } as any).subscribe();
    const itemId = service.getCurrentState().items[0].id;
    await firstValueFrom(service.updateCartItemPrice({ itemId, finalPrice: 5000 }));
    late.next([]);
    late.complete();
    const [line] = service.getCurrentState().items;
    expect(line.finalPrice).toBe(5000);
    expect(line.isPriceOverridden).toBeTrue();
  });

  describe('cajas y unidades sueltas del mismo producto', () => {
    const pack = { product, quantity: 1, scannedPriceTierId: 5 } as any;
    const loose = { product, quantity: 1 } as any;
    const add = (request: any) => firstValueFrom(service.addToCart(request));
    const lines = (state: any) => state.items.map((item: any) => [item.quantity, item.finalPrice]);

    it('caja con precio escrito + unidad suelta: dos líneas, $34.000', async () => {
      const { items } = await add(pack);
      await firstValueFrom(service.updateCartItemPrice({ itemId: items[0].id, finalPrice: 28000 }));
      const state = await add(loose);
      expect(lines(state)).toEqual([[1, 6000], [1, 28000]]);
      expect(state.summary.total).toBe(34000);
      // La siguiente suelta suma a la suelta y la siguiente caja a la caja.
      await add(loose);
      const last = await add(pack);
      expect(lines(last)).toEqual([[2, 6000], [2, 28000]]);
      expect(last.summary.total).toBe(68000);
    });

    it('caja + caja sin precio escrito: 2 cajas, $60.000', async () => {
      await add(pack);
      const state = await add(pack);
      expect(lines(state)).toEqual([[2, 30000]]);
      expect(state.items[0].applied_price_tier_id).toBe(5);
      expect(state.items[0].isPriceOverridden).toBeFalse();
      expect(state.summary.total).toBe(60000);
    });

    it('caja + suelta y suelta + caja dan lo mismo: $36.000', async () => {
      await add(pack);
      expect((await add(loose)).summary.total).toBe(36000);
      await firstValueFrom(service.clearCart());
      await add(loose);
      const state = await add(pack);
      expect(lines(state)).toEqual([[1, 30000], [1, 6000]]);
      expect(state.summary.total).toBe(36000);
    });

    it('repetir la caja con una adición por línea la reparte otra vez', async () => {
      const withOption = {
        ...pack,
        option_ids: [12],
        option_delta: 3000,
        option_delta_parts: { per_unit: 0, per_line: 3000 },
      };
      await add(withOption);
      const state = await add(withOption);
      expect(lines(state)).toEqual([[2, 31500]]);
      expect(state.items[0].option_delta).toBe(1500);
      expect(state.summary.total).toBe(63000);
    });

    it('una lista de cliente no es una caja: el mismo producto suma ahí, con o sin precio escrito', async () => {
      const wholesale = { id: 6, name: 'Mayorista', discount_percentage: 10, is_package_unit: false } as any;
      const listed = { ...product, enabled_price_tier_ids: [5, 6] };
      const { items } = await add({ ...loose, product: listed });
      await firstValueFrom(service.applyTierToCartItem(items[0].id, wholesale));
      expect(lines(await add({ ...loose, product: listed }))).toEqual([[2, 5400]]);
      await firstValueFrom(service.updateCartItemPrice({ itemId: items[0].id, finalPrice: 5000 }));
      const state = await add({ ...loose, product: listed });
      expect(lines(state)).toEqual([[3, 5000]]);
      expect(state.summary.total).toBe(15000);
    });

    it('mientras carga el precio de la caja, «Cobrar» espera y la suelta no se le suma', async () => {
      const late = new Subject<any>();
      const cache = TestBed.inject(PriceTierCacheService);
      const overrides = await firstValueFrom(cache.readProductOverrides(8001));
      cache.readProductOverrides = () => late;
      service.addToCart(pack).subscribe();
      expect(service.applyingTier()).toBeTrue();
      service.addToCart(pack).subscribe();
      service.addToCart(loose).subscribe();
      // La lista del encabezado tampoco le gana a la presentación leída.
      const boxId = service.getCurrentState().items[1].id;
      service.applyTierToCartItems([boxId], null).subscribe();
      late.next(overrides);
      late.complete();
      expect(service.applyingTier()).toBeFalse();
      const state = service.getCurrentState();
      expect(lines(state)).toEqual([[1, 6000], [2, 30000]]);
      expect(state.summary.total).toBe(66000);
    });

    it('el inventario suma la caja y las sueltas: con 7 unidades cabe una de cada una', async () => {
      const tracked = { ...product, track_inventory: true, stock: 7 };
      await add({ ...pack, product: tracked });
      const state = await add({ ...loose, product: tracked });
      expect(state.summary.total).toBe(36000);
      await expectAsync(add({ ...loose, product: tracked })).toBeRejectedWithError(/solo hay 7 unidades/);
    });

    it('con 5 unidades, leer una caja de 6 la rechaza y no deja una unidad suelta', async () => {
      const tracked = { ...product, track_inventory: true, stock: 5 };
      const rejected = service.rejectedSaveCount();
      await expectAsync(add({ ...pack, product: tracked })).toBeRejectedWithError(/solo hay 5 unidades/);
      expect(service.getCurrentState().items).toEqual([]);
      expect(service.getCurrentState().summary.total).toBe(0);
      // «Cobrar», si esperaba el precio, no sigue solo.
      expect(service.rejectedSaveCount()).toBe(rejected + 1);
    });

    it('con 6 unidades la caja de 6 sí cabe: $30.000', async () => {
      const tracked = { ...product, track_inventory: true, stock: 6 };
      expect(lines(await add({ ...pack, product: tracked }))).toEqual([[1, 30000]]);
    });

    it('servidor sin la caja en la lectura: si no se lee su precio, no entra como unidad ni a $36.000', async () => {
      const cache = TestBed.inject(PriceTierCacheService);
      await add(loose);
      const rejected = service.rejectedSaveCount();
      cache.readProductOverrides = () => throwError(() => 'Error del servidor');
      await expectAsync(add(pack)).toBeRejectedWithError(/No se pudo leer el precio/);
      cache.getActiveTiers = () => of([]);
      cache.readProductOverrides = () => of([]);
      await expectAsync(add(pack)).toBeRejectedWithError(/No se pudo leer el precio/);
      expect(lines(service.getCurrentState())).toEqual([[1, 6000]]);
      expect(service.rejectedSaveCount()).toBe(rejected + 2);
      expect(service.applyingTier()).toBeFalse();
    });

    it('leer dos cajas de una vez con existencias para una no vende una sola callada', async () => {
      const tracked = { ...product, track_inventory: true, stock: 7 };
      await expectAsync(add({ ...pack, quantity: 2, product: tracked })).toBeRejectedWithError(/solo hay 7 unidades/);
      expect(service.getCurrentState().items).toEqual([]);
    });

    it('las sueltas que ya están en el carrito cuentan: 3 sueltas + caja de 6 no caben en 7', async () => {
      const tracked = { ...product, track_inventory: true, stock: 7 };
      await add({ ...loose, quantity: 3, product: tracked });
      await expectAsync(add({ ...pack, product: tracked })).toBeRejectedWithError(/solo hay 7 unidades/);
      expect(lines(service.getCurrentState())).toEqual([[3, 6000]]);
    });

    it('dos lecturas seguidas antes de cargar el precio: queda la caja que cabe y avisa', async () => {
      const tracked = { ...product, track_inventory: true, stock: 7 };
      const late = new Subject<any>();
      const cache = TestBed.inject(PriceTierCacheService);
      const overrides = await firstValueFrom(cache.readProductOverrides(8001));
      cache.readProductOverrides = () => late;
      const first = add({ ...pack, product: tracked });
      void add({ ...pack, product: tracked });
      late.next(overrides);
      late.complete();
      await expectAsync(first).toBeRejectedWithError(/solo hay 7 unidades/);
      expect(lines(service.getCurrentState())).toEqual([[1, 30000]]);
      expect(service.applyingTier()).toBeFalse();
    });
  });

  /**
   * Como cajero sin acceso a las listas de precios, quiero vender la caja que leí
   * con el lector. Aquí las listas responden vacías, como a ese rol.
   */
  describe('caja leída por el Cajero: el servidor la entrega con el producto', () => {
    const CODE = '7700000000066';
    const read = {
      barcode: CODE,
      tier: sixPackTier,
      overrides: [{ price_tier_id: 5, variant_id: null, override_price: 30000, override_units_per_package: null }],
    };
    const box = (extra: Record<string, unknown> = {}, request: Record<string, unknown> = {}) =>
      ({
        product: { ...product, track_inventory: true, stock: 100, scanned_presentation: read, ...extra },
        quantity: 1,
        scannedPriceTierId: 5,
        ...request,
      }) as any;
    const add = (request: any) => firstValueFrom(service.addToCart(request));
    const lines = (state: any) => state.items.map((item: any) => [item.quantity, item.finalPrice]);

    beforeEach(() => {
      const cache = TestBed.inject(PriceTierCacheService);
      cache.getActiveTiers = () => of([]);
      cache.readProductOverrides = () => throwError(() => '403');
    });

    it('entra la caja a $30.000, cuenta 6 unidades y lleva su código', async () => {
      const state = await add(box());
      expect(lines(state)).toEqual([[1, 30000]]);
      expect(state.summary.total).toBe(30000);
      expect(state.items[0]).toEqual(
        jasmine.objectContaining({ applied_price_tier_id: 5, units_per_package: 6, scanned_barcode: CODE }),
      );
    });

    it('caja + caja + suelta: 2 cajas y 1 unidad, $66.000', async () => {
      await add(box());
      await add(box());
      const state = await add({ ...box({ scanned_presentation: null }), scannedPriceTierId: undefined });
      expect(lines(state)).toEqual([[1, 6000], [2, 30000]]);
      expect(state.summary.total).toBe(66000);
    });

    it('si la caja ya no está activa, avisa y el carrito queda igual', async () => {
      await expectAsync(add(box({ scanned_presentation: null }))).toBeRejectedWithError(/No se pudo leer el precio/);
      expect(service.getCurrentState().items).toEqual([]);
    });

    it('con 5 unidades no cabe: avisa y no entra una suelta', async () => {
      await expectAsync(add(box({ stock: 5 }))).toBeRejectedWithError(/solo hay 5 unidades/);
      expect(service.getCurrentState().items).toEqual([]);
    });

    it('con 7 unidades cabe una caja, no dos', async () => {
      await add(box({ stock: 7 }));
      await expectAsync(add(box({ stock: 7 }))).toBeRejected();
      expect(lines(service.getCurrentState())).toEqual([[1, 30000]]);
    });

    it('variante: vale el precio de caja de esa variante y su inventario', async () => {
      const variants = [
        { id: 8, name: 'Roja', price_override: 7000, stock: 6, attributes: [] },
        { id: 9, name: 'Negra', price_override: 7000, stock: 5, attributes: [] },
      ];
      const presentation = {
        ...read,
        overrides: [...read.overrides, { price_tier_id: 5, variant_id: 8, override_price: 33000, override_units_per_package: null }],
      };
      const extra = { has_variants: true, product_variants: variants, scanned_presentation: presentation };
      const state = await add(box(extra, { variant: variants[0] }));
      expect(lines(state)).toEqual([[1, 33000]]);
      expect(state.items[0].variant_id).toBe(8);
      await expectAsync(add(box(extra, { variant: variants[1] }))).toBeRejectedWithError(/solo hay 5 unidades/);
    });

    it('IVA agregado e incluido', async () => {
      const vat = (inclusive: boolean) => [
        { is_inclusive: inclusive, tax_categories: { tax_rates: [{ rate: '0.19' }] } },
      ];
      const [added] = (await add(box({ tax_assignments: vat(false) }))).items;
      expect([added.unitPrice, added.finalPrice]).toEqual([30000, 35700]);
      await firstValueFrom(service.clearCart());
      const [included] = (await add(box({ tax_assignments: vat(true) }))).items;
      expect([included.unitPrice, included.finalPrice]).toEqual([25210.08, 30000]);
    });

    it('al quitarle la presentación, la línea ya no lleva el código', async () => {
      const { items } = await add(box());
      const state = await firstValueFrom(service.applyTierToCartItem(items[0].id, null));
      expect(state.items[0].applied_price_tier_id).toBeNull();
      expect(state.items[0].scanned_barcode).toBeUndefined();
    });
  });

  it('sin adiciones la presentación cobra solo su precio (regresión)', (done) => {
    service
      .addToCart({ product, quantity: 1, scannedPriceTierId: 5 } as any)
      .subscribe((state) => {
        const item = state.items[0];
        expect(item.totalPrice).toBe(30000);
        expect(item.option_delta).toBeUndefined();
        done();
      });
  });
});

/**
 * Tarifa preferencial del cliente aplicada a varias líneas a la vez desde el
 * aviso del POS. Spec: odd/tasks/price-tier-adjustments-customers.md S6.
 */
describe('PosCartService — applyTierToCartItems (tarifa del cliente)', () => {
  let service: PosCartService;
  const getProductOverrides = jasmine.createSpy('getProductOverrides');

  const product = (id: number, price: number) =>
    ({
      id,
      name: `Producto ${id}`,
      sku: `P-${id}`,
      price,
      final_price: price,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      has_multiple_price_tiers: true,
      enabled_price_tier_ids: [501],
      product_variants: [],
      tax_assignments: [],
    }) as any;

  const recargo500 = {
    id: 501,
    name: 'Mayorista',
    discount_percentage: 0,
    adjustment_type: 'fixed_amount_surcharge',
    adjustment_value: 500,
    amount_scope: 'per_unit',
  } as any;

  beforeEach(() => {
    getProductOverrides.and.callFake((id: number) =>
      of(
        id === 7002
          ? [{ product_id: 7002, variant_id: null, price_tier_id: 501, override_price: 15000, override_units_per_package: null }]
          : [],
      ),
    );
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        { provide: PriceTierCacheService, useValue: { getProductOverrides } },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('aplica la regla a unas líneas y el precio propio de la tarifa a otras; las no elegidas no cambian', (done) => {
    service.addToCart({ product: product(7001, 20000), quantity: 1 }).subscribe(() => {
      service.addToCart({ product: product(7002, 20000), quantity: 1 }).subscribe(() => {
        service.addToCart({ product: product(7003, 9000), quantity: 1 }).subscribe((state) => {
          const [a, b] = state.items.filter((i) => Number(i.product.id) !== 7003);
          service.applyTierToCartItems([a.id, b.id], recargo500).subscribe((next) => {
            const byProduct = (id: number) => next.items.find((i) => Number(i.product.id) === id)!;
            expect(byProduct(7001).unitPrice).toBe(20500);
            expect(byProduct(7001).applied_price_tier_id).toBe(501);
            expect(byProduct(7002).unitPrice).toBe(15000);
            expect(byProduct(7003).unitPrice).toBe(9000);
            expect(byProduct(7003).applied_price_tier_id ?? null).toBeNull();
            done();
          });
        });
      });
    });
  });

  it('con null restaura el precio regular de las líneas elegidas', (done) => {
    service.addToCart({ product: product(7001, 20000), quantity: 1 }).subscribe((state) => {
      const id = state.items[0].id;
      service.applyTierToCartItems([id], recargo500).subscribe(() => {
        service.applyTierToCartItems([id], null).subscribe((next) => {
          expect(next.items[0].unitPrice).toBe(20000);
          expect(next.items[0].applied_price_tier_id ?? null).toBeNull();
          done();
        });
      });
    });
  });
});

/**
 * B5/B14 — oferta a nivel producto (2026-09-26).
 *
 * `pos-product.service.ts` sólo copiaba `is_on_sale`/`sale_price` en variantes
 * (línea ~740), nunca a nivel producto. `PriceResolverService.resolve()` nunca
 * entraba a su regla 3 (oferta) y el carrito cobraba `base_price`: la grilla
 * no mostraba el precio/etiqueta de oferta (B14) y el IVA se calculaba sobre
 * la base equivocada (B5). Caso del ticket: base 100.000, oferta 80.000, IVA
 * 19% EXCLUSIVO, `final_price` de catálogo 95.200 (= 80.000 × 1,19).
 *
 * Se usa el `PriceResolverService` REAL (mismo motivo que C.8 arriba): no
 * tiene dependencias propias y es la pieza cuyo contrato con `is_on_sale`
 * hay que validar de punta a punta, ahora que el producto lo trae poblado.
 */
describe('PosCartService — precio de oferta a nivel producto (B5/B14)', () => {
  let service: PosCartService;

  const saleProduct = (overrides: Record<string, unknown> = {}) =>
    ({
      id: 3301,
      name: 'Producto en oferta',
      sku: 'OFE-01',
      price: 100000, // base_price
      is_on_sale: true,
      sale_price: 80000,
      final_price: 95200, // catálogo: 80.000 × 1,19 (servidor, ya con IVA)
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [
        {
          product_id: 3301,
          tax_category_id: 1,
          is_inclusive: false,
          tax_categories: {
            id: 1,
            name: 'IVA',
            is_inclusive: false,
            tax_rates: [{ id: 1, rate: '0.19', is_inclusive: false }],
          },
        },
      ],
      ...overrides,
    }) as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService, // real: sin dependencias, es la pieza bajo prueba
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({
              priceUnitQuantity: 1,
              unitsPerCapture: 1,
              captureUnit: null,
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('cantidad 1 — cobra el precio de oferta, no la base, y el IVA sale de la oferta', (done) => {
    service.addToCart({ product: saleProduct(), quantity: 1 }).subscribe((state) => {
      const item = state.items[0];
      expect(item.unitPrice).toBe(80000);
      expect(item.taxAmount).toBe(15200);
      expect(item.finalPrice).toBe(95200);
      expect(item.totalPrice).toBe(95200);
      expect(state.summary.subtotal).toBe(80000);
      expect(state.summary.taxAmount).toBe(15200);
      expect(state.summary.total).toBe(95200);
      done();
    });
  });

  it('cantidad 3 — la oferta escala linealmente en subtotal, IVA y total', (done) => {
    service.addToCart({ product: saleProduct(), quantity: 3 }).subscribe((state) => {
      const item = state.items[0];
      expect(item.unitPrice).toBe(80000);
      expect(item.taxAmount).toBe(45600);
      expect(item.finalPrice).toBe(95200);
      expect(item.totalPrice).toBe(285600);
      expect(state.summary.subtotal).toBe(240000);
      expect(state.summary.taxAmount).toBe(45600);
      expect(state.summary.total).toBe(285600);
      done();
    });
  });
});

/**
 * F-225 (ADR-16, CP-pos-exclusive-tax-double-charge) — `isPriceOverridden`
 * decide en CENTAVOS ENTEROS, no en punto flotante.
 *
 * El gate viejo (`Math.abs(finalPrice - originalFinalPrice) >= 0.01`) resta
 * dos `number` en punto flotante: el MISMO centavo de diferencia cruza o no
 * el umbral según la magnitud de los dos precios. Medido en Node
 * (`money-compare.ts`, docblock de `differsByAtLeastCents`):
 *
 *   13603.13 − 13603.12 = 0.00999999999839...  ≥ 0.01 ? false  (NO dispara)
 *     551.06 −   551.05 = 0.00999999999999...  ≥ 0.01 ? false  (NO dispara)
 *       2425 −  2424.99 = 0.01000000000021...  ≥ 0.01 ? true   (dispara)
 *    2223.09 −  2223.08 = 0.01000000000021...  ≥ 0.01 ? true   (dispara)
 *
 * Los cuatro pares son el MISMO centavo real de diferencia. Con el gate
 * viejo, editar 13.603,13 → 13.603,12 (o 551,06 → 551,05) NO marcaba
 * `isPriceOverridden`, así que `final_unit_price` se omitía del payload de
 * cobro y el backend caía al precio de catálogo: la edición del cajero se
 * descartaba en silencio. Los cuatro casos deben dar el MISMO veredicto
 * (`true`): difieren en 1 centavo real, sin importar la magnitud.
 */
describe('PosCartService — isPriceOverridden en centavos enteros (F-225)', () => {
  let service: PosCartService;

  /** Producto simple sin impuesto: la aritmética de la línea no interfiere. */
  const flatProduct = (finalPrice: number) =>
    ({
      id: 'F225',
      name: 'Producto F-225',
      sku: 'F225',
      price: finalPrice,
      final_price: finalPrice,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [],
    }) as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({
              priceUnitQuantity: 1,
              unitsPerCapture: 1,
              captureUnit: null,
            }),
          },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolve: (product: any, variant?: any) => ({
              unitPrice: Number(
                variant?.price_override ?? product?.base_price ?? 0,
              ),
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  const casosUnCentavoReal: Array<[number, number]> = [
    [13603.13, 13603.12],
    [551.06, 551.05],
    [2425.0, 2424.99],
    [2223.09, 2223.08],
  ];

  for (const [catalogo, editado] of casosUnCentavoReal) {
    it(`marca override con 1 centavo real de diferencia (${catalogo} → ${editado})`, (done) => {
      const product = flatProduct(catalogo);

      service.addToCart({ product, quantity: 1 }).subscribe((added) => {
        const itemId = added.items[0].id;
        expect(added.items[0].finalPrice).toBe(catalogo);

        service
          .updateCartItemPrice({ itemId, finalPrice: editado })
          .subscribe((state) => {
            expect(state.items[0].isPriceOverridden).toBe(true);
            done();
          });
      });
    });
  }

  it('NO marca override cuando el precio editado es idéntico al de catálogo', (done) => {
    const product = flatProduct(13603.13);

    service.addToCart({ product, quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;

      service
        .updateCartItemPrice({ itemId, finalPrice: 13603.13 })
        .subscribe((state) => {
          expect(state.items[0].isPriceOverridden).toBe(false);
          done();
        });
    });
  });
});

describe('PosCartService — updateCartItem preserva/borra notas por línea (paso 5)', () => {
  let service: PosCartService;

  const flatProduct = () =>
    ({
      id: 'NOTE5',
      name: 'Producto nota paso 5',
      sku: 'NOTE5',
      price: 1000,
      final_price: 1000,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [],
    }) as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({
              priceUnitQuantity: 1,
              unitsPerCapture: 1,
              captureUnit: null,
            }),
          },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolve: (product: any, variant?: any) => ({
              unitPrice: Number(
                variant?.price_override ?? product?.base_price ?? 0,
              ),
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('borra la nota cuando el request trae la clave notes en undefined (Quitar nota)', (done) => {
    service.addToCart({ product: flatProduct(), quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;

      service
        .updateCartItem({ itemId, quantity: 1, notes: 'Sin cebolla' })
        .subscribe((withNote) => {
          expect(withNote.items[0].notes).toBe('Sin cebolla');

          service
            .updateCartItem({ itemId, quantity: 1, notes: undefined })
            .subscribe((cleared) => {
              expect(cleared.items[0].notes).toBeUndefined();
              done();
            });
        });
    });
  });

  it('preserva la nota cuando el request omite la clave notes (cambio solo-cantidad)', (done) => {
    service.addToCart({ product: flatProduct(), quantity: 1 }).subscribe((added) => {
      const itemId = added.items[0].id;

      service
        .updateCartItem({ itemId, quantity: 1, notes: 'Término medio' })
        .subscribe(() => {
          service
            .updateCartItem({ itemId, quantity: 2 })
            .subscribe((state) => {
              expect(state.items[0].quantity).toBe(2);
              expect(state.items[0].notes).toBe('Término medio');
              done();
            });
        });
    });
  });
});

/**
 * QUI-1324 — «Imprimir ticket» del carrito espejo de una orden. Lo guardado
 * se imprime por el camino del detalle de la orden; un cambio local que el
 * cajero no guardó (p. ej. la cantidad) imprime la «Pre-cuenta» del carrito,
 * que es lo que tiene en pantalla.
 */
describe('PosCartService — cambios sin guardar del carrito espejo (QUI-1324)', () => {
  let service: PosCartService;
  let printer: PosPreCuentaPrintService;
  let posTicket: jasmine.SpyObj<PosTicketService>;

  const order = () => ({
    id: 500,
    order_number: 'ORD202612190001',
    users: { id: 99, first_name: 'Juan', last_name: 'Pérez' },
    order_promotions: [],
    coupon_uses: [],
    order_items: [
      {
        id: 9001,
        product_id: 21,
        product_name: 'Hamburguesa',
        quantity: 2,
        unit_price: 1000,
        final_unit_price: 1000,
        total_price: 2000,
        tax_amount_item: 0,
        products: {
          id: '21',
          name: 'Hamburguesa',
          sku: 'HB-21',
          price: 1000,
          base_price: 1000,
          final_price: 1000,
          track_inventory: false,
          tax_assignments: [],
        },
      },
    ],
  });

  beforeEach(() => {
    posTicket = jasmine.createSpyObj<PosTicketService>('PosTicketService', [
      'printOrderTicket',
      'printPreBillTicket',
    ]);
    posTicket.printPreBillTicket.and.resolveTo();
    posTicket.printOrderTicket.and.resolveTo({ documents: 1, pages: 1, copies: 1, format: 'thermal_80' });

    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PosPreCuentaPrintService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolve: (product: any, variant?: any) => ({
              unitPrice: Number(variant?.price_override ?? product?.base_price ?? 0),
            }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }), user: signal(null) } },
        {
          provide: StoreSettingsFacade,
          useValue: {
            settings: () => ({ inventory: { allow_negative_stock: true } }),
            tipPolicy: signal({ suggested: null }),
          },
        },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
        { provide: DocumentPrintService, useValue: { print: () => Promise.resolve() } },
        { provide: PosTicketService, useValue: posTicket },
      ],
    });
    service = TestBed.inject(PosCartService);
    printer = TestBed.inject(PosPreCuentaPrintService);
  });

  const load = (): Promise<void> =>
    new Promise((resolve, reject) =>
      service.loadFromOrder(order()).subscribe({ next: () => resolve(), error: reject }),
    );
  const setQuantity = (quantity: number): Promise<void> =>
    new Promise((resolve, reject) =>
      service
        .updateCartItem({ itemId: service.cartState().items[0].id, quantity })
        .subscribe({ next: () => resolve(), error: reject }),
    );

  it('sin cambios: imprime la orden guardada (printOrderTicket)', async () => {
    await load();
    expect(service.cartState().hasUnsavedChanges).toBeFalsy();

    await printer.printTicket(service.cartState());

    expect(posTicket.printOrderTicket).toHaveBeenCalledOnceWith(500);
    expect(posTicket.printPreBillTicket).not.toHaveBeenCalled();
  });

  it('cantidad editada sin guardar: imprime la pre-cuenta del carrito con la cantidad editada', async () => {
    await load();
    await setQuantity(3);
    expect(service.cartState().hasUnsavedChanges).toBeTrue();

    await printer.printTicket(service.cartState());

    expect(posTicket.printOrderTicket).not.toHaveBeenCalled();
    expect(posTicket.printPreBillTicket).toHaveBeenCalledTimes(1);
    const ticket = posTicket.printPreBillTicket.calls.mostRecent().args[0];
    expect(ticket.preBill).toBeTrue();
    expect(ticket.items.length).toBe(1);
    expect(ticket.items[0].name).toBe('Hamburguesa');
    expect(ticket.items[0].quantity).toBe(3);
  });

  it('cambio de cliente sin guardar también imprime la pre-cuenta del carrito', async () => {
    await load();
    await new Promise<void>((resolve) =>
      service
        .setCustomer({ id: 7, first_name: 'Ana', last_name: 'Gómez', email: '' } as any)
        .subscribe(() => resolve()),
    );

    await printer.printTicket(service.cartState());

    expect(posTicket.printOrderTicket).not.toHaveBeenCalled();
    expect(posTicket.printPreBillTicket.calls.mostRecent().args[0].customer?.name).toBe('Ana Gómez');
  });

  it('tras guardar (markSaved) vuelve a imprimir la orden', async () => {
    await load();
    await setQuantity(3);

    service.markSaved();
    expect(service.cartState().hasUnsavedChanges).toBeFalse();
    expect(service.cartState().items[0].quantity).toBe(3);
    await printer.printTicket(service.cartState());

    expect(posTicket.printOrderTicket).toHaveBeenCalledOnceWith(500);
    expect(posTicket.printPreBillTicket).not.toHaveBeenCalled();
  });

  it('recargar la orden (loadFromOrder) descarta la marca', async () => {
    await load();
    await setQuantity(3);

    await load();

    expect(service.cartState().hasUnsavedChanges).toBeFalsy();
    expect(service.cartState().items[0].quantity).toBe(2);
  });

  it('el carrito libre (sin orden) no lleva la marca', async () => {
    await new Promise<void>((resolve) =>
      service
        .addToCart({ product: order().order_items[0].products as any, quantity: 1 })
        .subscribe(() => resolve()),
    );
    await setQuantity(2);

    expect(service.cartState().linkedOrderId).toBeNull();
    expect(service.cartState().hasUnsavedChanges).toBeUndefined();
  });
});

/**
 * F-FLETE — `loadFromOrder` debe reponer `shippingContext`.
 *
 * `CartState.shippingContext` documentaba desde su nacimiento que lo poblaba
 * `loadFromOrder`; NADIE lo escribía (cero ocurrencias de `shipping`/`delivery`
 * en `pos-cart.service.ts`). Sin ese escritor, el carril vivo de edición
 * (`pos-checkout-shell.onUpdateEditor`) no tenía contra qué comparar y
 * reconstruía el envío desde cero: forzaba `delivery_type: 'pickup'` y dejaba
 * que el backend reseteara `shipping_cost` a 0 — cero que ENTRA al
 * `grand_total` (`orders.service.ts:2292`). Reabrir un borrador con flete
 * borraba el flete y el cajero leía "Orden actualizada correctamente".
 *
 * Invariantes que fija este bloque:
 *  1. Los seis campos del snapshot salen de la orden, con el valor exacto.
 *  2. El costo llega como Decimal de Prisma (string) y se normaliza a número
 *     SIN perder los centavos.
 *  3. Ausencia ≠ cero: una orden sin envío deja los ids y el costo en `null`
 *     (el editor trata la clave ausente como "sin cambio"; un 0 explícito
 *     BORRARÍA el flete).
 *  4. La rama de orden vacía también lo repone — si no, editar una orden sin
 *     líneas seguiría perdiendo el envío.
 */
describe('PosCartService — loadFromOrder repone shippingContext (flete del borrador)', () => {
  let service: PosCartService;
  let productService: any;

  const embeddedProduct = (id: number) => ({
    id: String(id),
    name: `Producto ${id}`,
    sku: `SKU-${id}`,
    price: 1000,
    final_price: 1190,
  });

  const buildItem = (productId: number) => ({
    product_id: productId,
    product_name: `Producto ${productId}`,
    quantity: 1,
    unit_price: 1000,
    final_unit_price: 1000,
    total_price: 1000,
    tax_amount_item: 190,
    products: embeddedProduct(productId),
  });

  beforeEach(() => {
    productService = jasmine.createSpyObj<PosProductService>(
      'PosProductService',
      ['getProductById'],
    ) as unknown as jasmine.SpyObj<PosProductService>;

    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: productService as unknown as PosProductService },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: {
            previewWithholding: () => of({ lines: [], total_withholding: 0 }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });

    service = TestBed.inject(PosCartService);
  });

  it('copia los seis campos del envío de la orden, con el costo Decimal en centavos exactos', (done) => {
    // Borrador `direct_delivery` con flete real: el caso que se perdía.
    const order = {
      id: 700,
      order_number: 'ORD202609190007',
      state: 'draft',
      delivery_type: 'direct_delivery',
      shipping_address_id: 33,
      billing_address_id: 44,
      shipping_method_id: 7,
      shipping_rate_id: 88,
      // Prisma Decimal → string en la respuesta HTTP.
      shipping_cost: '12500.50',
      order_items: [buildItem(1)],
    };

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.shippingContext).toEqual({
        orderId: 700, customerId: null, shippingAddress: null, shippingMethod: null,
        deliveryType: 'direct_delivery',
        shippingAddressId: 33,
        billingAddressId: 44,
        shippingMethodId: 7,
        shippingRateId: 88,
        shippingCost: 12500.5,
      });
      done();
    });
  });

  it('deja ids y costo en null cuando la orden no tiene envío (ausencia ≠ cero)', (done) => {
    const order = {
      id: 701,
      order_number: 'ORD202609190008',
      state: 'created',
      delivery_type: 'pickup',
      shipping_address_id: null,
      billing_address_id: null,
      shipping_method_id: null,
      shipping_rate_id: null,
      shipping_cost: null,
      order_items: [buildItem(1)],
    };

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.shippingContext).toEqual({
        orderId: 701, customerId: null, shippingAddress: null, shippingMethod: null,
        deliveryType: 'pickup',
        shippingAddressId: null,
        billingAddressId: null,
        shippingMethodId: null,
        shippingRateId: null,
        shippingCost: null,
      });
      done();
    });
  });

  it('repone el envío también en la rama de orden sin líneas', (done) => {
    const order = {
      id: 702,
      order_number: 'ORD202609190009',
      state: 'draft',
      delivery_type: 'home_delivery',
      shipping_address_id: 12,
      billing_address_id: null,
      shipping_method_id: 3,
      shipping_rate_id: null,
      shipping_cost: '8000.00',
      order_items: [],
    };

    service.loadFromOrder(order).subscribe((state) => {
      expect(state.items.length).toBe(0);
      expect(state.shippingContext).toEqual({
        orderId: 702, customerId: null, shippingAddress: null, shippingMethod: null,
        deliveryType: 'home_delivery',
        shippingAddressId: 12,
        billingAddressId: null,
        shippingMethodId: 3,
        shippingRateId: null,
        shippingCost: 8000,
      });
      done();
    });
  });

  it('hidrata la dirección no primaria de la orden con método y propietario originales', (done) => {
    const address = {
      id: 33, address_line1: 'Bodega secundaria 42', address_line2: 'Piso 2',
      city: 'Cali', state_province: 'Valle', country_code: 'CO', postal_code: '760001',
      phone_number: '3001234567', latitude: '3.45', longitude: '-76.5', municipality_code: '76001',
    };
    service.loadFromOrder({
      id: 703, customer_id: 99, users: { id: 99, first_name: 'Cliente',
        addresses: [{ id: 1, is_primary: true, address_line1: 'NO USAR' }] },
      order_items: [buildItem(1)], delivery_type: 'home_delivery',
      shipping_address_id: 33, shipping_method_id: 7, shipping_rate_id: 88,
      shipping_cost: '12500.50',
      addresses_orders_shipping_address_idToaddresses: address,
      shipping_method: { id: 7, name: 'Transportadora secundaria', type: 'carrier', is_active: true },
    }).subscribe((state) => {
      expect(state.shippingContext).toEqual(jasmine.objectContaining({
        orderId: 703, customerId: 99, shippingAddressId: 33, shippingRateId: 88,
        shippingCost: 12500.5,
        shippingMethod: { id: 7, name: 'Transportadora secundaria', type: 'carrier', is_active: true },
        shippingAddress: jasmine.objectContaining({ address_line1: address.address_line1, latitude: 3.45, longitude: -76.5, municipality_code: '76001' }),
      }));
      done();
    });
  });

  it('no usa la dirección primaria si falta la relación de dirección original', (done) => {
    service.loadFromOrder({
      id: 704, customer_id: 99, shipping_address_id: 33,
      users: { id: 99, first_name: 'Cliente', addresses: [{ id: 1, is_primary: true }] },
      order_items: [], shipping_method_id: 7, shipping_cost: 15000,
    }).subscribe((state) => {
      expect(state.shippingContext?.shippingAddress).toBeNull();
      expect(state.shippingContext?.shippingAddressId).toBe(33);
      done();
    });
  });

  it('cupón sobre la base: 100% deja impuesto 0 y total 0; 10% recalcula impuesto sobre la base descontada', () => {
    const items: any[] = [
      { quantity: 1, unitPrice: 59000, totalPrice: 63720, taxAmount: 4720 },
      { quantity: 1, unitPrice: 18500, totalPrice: 19980, taxAmount: 1480 },
    ];
    const full = (service as any).calculateSummary(items, [{ amount: 83700 }]);
    expect(full.subtotal).toBe(77500);
    expect(full.taxAmount).toBe(0);
    expect(full.discountAmount).toBe(77500);
    expect(full.total).toBe(0);

    const tenPct = (service as any).calculateSummary(items, [{ amount: 8370 }]);
    expect(tenPct.taxAmount).toBe(5580);
    expect(tenPct.discountAmount).toBe(7750);
    expect(tenPct.total).toBe(75330);
  });

  describe('V10: la promoción baja solo el IVA de sus productos', () => {
    const rate = (r: number) => [{ tax_categories: { tax_rates: [{ rate: r }] } }];
    const soap: any = {
      id: 'a', product: { id: '1', name: 'Jabón', category_ids: [1], tax_assignments: rate(0.19) },
      quantity: 3, unitPrice: 10000, finalPrice: 11900, totalPrice: 35700, taxAmount: 5700,
    };
    const cookie: any = {
      id: 'b', product: { id: '2', name: 'Galleta', category_ids: [2], tax_assignments: [] },
      quantity: 1, unitPrice: 5000, finalPrice: 5000, totalPrice: 5000, taxAmount: 0,
    };
    const cookiePromo = {
      id: 5, name: 'Galleta', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
      type: 'fixed_amount', value: 1000, scope: 'product', promotion_products: [{ product_id: 2 }],
    };
    beforeEach(() => {
      service.cartState.set({ ...service.getCurrentState(), items: [soap, cookie], appliedDiscounts: [] });
    });
    const summary = () => service.getCurrentState().summary;

    it('promoción automática de un producto', async () => {
      await firstValueFrom(service.applyPromotions([cookiePromo]));
      expect(summary()).toEqual(jasmine.objectContaining({
        subtotal: 35000, discountAmount: 1000, taxAmount: 5700, total: 39700,
      }));
      // Base de la propina sugerida, la misma del recibo.
      expect(summary().subtotal + summary().taxAmount).toBe(40700);
    });

    it('QUI-1404: 10 % sobre un producto con IVA sumado, $37.130', async () => {
      await firstValueFrom(service.applyPromotions([
        { ...cookiePromo, id: 4, type: 'percentage', value: 10, promotion_products: [{ product_id: 1 }] },
      ]));
      expect(service.getCurrentState().appliedDiscounts.map((d) => d.amount)).toEqual([3570]);
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 3000, taxAmount: 5130, total: 37130 }));
    });

    it('promoción automática de una categoría', async () => {
      await firstValueFrom(service.applyPromotions([
        { ...cookiePromo, scope: 'category', promotion_products: [], promotion_categories: [{ category_id: 2 }] },
      ]));
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 5700, total: 39700 }));
    });

    it('promoción puesta con un código', async () => {
      service.setActivePromotions([{ ...cookiePromo, is_auto_apply: false }]);
      await firstValueFrom(service.applyCouponDiscount({
        kind: 'promotion', promotion_id: 5, code: 'GALLETA', discount_type: 'FIXED',
        discount_value: 1000, discount_amount: 1000,
      }));
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 5700, total: 39700 }));
    });

    it('con «Se acumulan», el código no le quita la suya a la automática', async () => {
      const settings = TestBed.inject(StoreSettingsFacade);
      spyOn(settings as any, 'settings').and.returnValue({ promotions: { evaluation_strategy: 'stacking_groups' } });
      await firstValueFrom(service.applyPromotions([
        { ...cookiePromo, id: 4, value: 3570, promotion_products: [{ product_id: 1 }] },
        { ...cookiePromo, is_auto_apply: false },
      ]));
      await firstValueFrom(service.applyCouponDiscount({
        kind: 'promotion', promotion_id: 5, code: 'GALLETA', discount_type: 'FIXED',
        discount_value: 1000, discount_amount: 1000,
      }));
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 4000, taxAmount: 5130, total: 36130 }));
    });

    it('código con escala en porcentaje: usa el tramo que alcanzó', () => {
      service.setActivePromotions([{
        ...cookiePromo, rule_type: 'quantity_tiered', promotion_products: [{ product_id: 1 }],
        promotion_quantity_tiers: [
          { min_quantity: 6, max_quantity: null, type: 'percentage', value: 20 },
          { min_quantity: 3, max_quantity: 5, type: 'percentage', value: 10 },
        ],
      }]);
      expect((service as any).codePromotion(5)).toEqual({
        line_scope: { product_ids: [1], priority: 0, tier_percentage: 10 }, full_amount: 3570,
      });
    });

    it('escala «Por producto»: solo participan los productos que alcanzan el tramo', async () => {
      spyOn(service as any, 'buildTierBadgeLabel').and.returnValue('');
      const scaled = {
        ...cookiePromo, rule_type: 'quantity_tiered', quantity_grouping: 'per_product',
        promotion_products: [{ product_id: 1 }, { product_id: 2 }],
        promotion_quantity_tiers: [{ id: 1, min_quantity: 3, max_quantity: null, type: 'fixed_amount', value: 4000 }],
      };
      await firstValueFrom(service.applyPromotions([scaled]));
      expect(summary()).toEqual(jasmine.objectContaining({ taxAmount: 5061.34, total: 36700 }));

      // 2 + 1 unidades suman 3, pero ningún producto llega: no descuenta.
      const two = { ...soap, quantity: 2, totalPrice: 23800, taxAmount: 3800 };
      service.cartState.set({ ...service.getCurrentState(), items: [two, cookie] });
      await firstValueFrom(service.applyPromotions([scaled]));
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 0, total: 28800 }));
    });

    it('escala «Por producto»: cada producto recibe su propio tramo', async () => {
      // Con precio editado, la caja y el motor pesan la línea por el mismo precio.
      const items = [soap, cookie].map((item) => ({ ...item, isPriceOverridden: true }));
      service.cartState.set({ ...service.getCurrentState(), items });
      await firstValueFrom(service.applyPromotions([{
        ...cookiePromo, rule_type: 'quantity_tiered', quantity_grouping: 'per_product',
        promotion_products: [{ product_id: 1 }, { product_id: 2 }],
        promotion_quantity_tiers: [
          { id: 1, min_quantity: 1, max_quantity: 2, type: 'percentage', value: 10 },
          { id: 2, min_quantity: 3, max_quantity: null, type: 'percentage', value: 20 },
        ],
      }]));
      // 20 % de 35.700 + 10 % de 5.000.
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 6500, taxAmount: 4560, total: 33060 }));
    });

    it('propina y cupón: parten del bruto antes del descuento, como el cobro', async () => {
      await firstValueFrom(service.applyPromotions([]));
      expect(service.couponBase()).toBe(40700);
      await firstValueFrom(service.applyPromotions([
        { ...cookiePromo, value: 3570, promotion_products: [{ product_id: 1 }] },
      ]));
      expect(summary().taxAmount).toBe(5130);
      expect(summary().grossBeforeDiscount).toBe(40700);
      expect(service.couponBase()).toBe(37130);
      // Un cupón ya puesto se reemplaza: no baja la base del nuevo.
      await firstValueFrom(service.applyCouponDiscount({
        coupon_id: 9, code: 'DIEZ', discount_type: 'PERCENTAGE', discount_value: 10, discount_amount: 3713,
      }));
      expect(summary().total).toBe(33417);
      expect(service.couponBase()).toBe(37130);
      await firstValueFrom(service.applyPromotions([]));
      await firstValueFrom(service.removeCoupon());
      expect(summary().grossBeforeDiscount).toBe(40700);
    });

    it('impuesto incluido en el precio y sin promoción: propina y cupón parten del precio publicado', async () => {
      service.cartState.set({ ...service.getCurrentState(), items: [] });
      spyOn(service as any, 'resolveUnitPrice').and.returnValue(18500);
      (TestBed.inject(PosSaleUnitService) as any).configFor = () =>
        ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null });
      const lunch: any = {
        id: '9', name: 'Almuerzo', price: 18500, final_price: 18500, track_inventory: false, stock: 0,
        has_variants: false, product_variants: [],
        tax_assignments: [{ tax_categories: { tax_rates: [{ rate: 0.08, is_inclusive: true }] } }],
      };
      await firstValueFrom(service.addToCart({ product: lunch, quantity: 1 }));
      expect(grossBeforeDiscount(summary())).toBe(18500);
      expect(service.couponBase()).toBe(18500);

      await firstValueFrom(service.applyCouponDiscount({
        coupon_id: 9, code: 'DIEZ', discount_type: 'PERCENTAGE', discount_value: 10, discount_amount: 1850,
      }));
      expect(summary().total).toBe(16650);
      expect(grossBeforeDiscount(summary())).toBe(18500);
    });

    it('orden reabierta que pierde su promoción: el IVA vuelve completo', async () => {
      // Las líneas de la orden llegan sin tarifas y con el IVA ya rebajado.
      const saved = (item: any, taxAmount: number) => ({
        ...item, taxAmount, product: { ...item.product, tax_assignments: undefined, track_inventory: false },
      });
      const other = { ...soap, id: 'c', product: { ...soap.product, id: '3' } };
      service.cartState.set({
        ...service.getCurrentState(), items: [saved(soap, 5130), saved(other, 5130), saved(cookie, 0)],
        appliedDiscounts: [], linkedOrderId: 7,
      });
      await firstValueFrom(service.updateCartItem({ itemId: 'a', quantity: 2 }));
      expect(summary()).toEqual(jasmine.objectContaining({
        subtotal: 55000, discountAmount: 0, taxAmount: 9500, total: 64500, grossBeforeDiscount: 64500,
      }));
    });

    it('sin descuentos todo queda como siempre', async () => {
      await firstValueFrom(service.applyPromotions([]));
      expect(summary()).toEqual(jasmine.objectContaining({
        subtotal: 35000, discountAmount: 0, taxAmount: 5700, total: 40700,
      }));
    });

    it('orden guardada: la promoción se limita a los productos que quedaron con descuento', () => {
      const order = {
        order_items: [{ product_id: 1, discount_amount: '0' }, { product_id: 2, discount_amount: '1000' }],
      };
      const row = { promotions: { scope: 'product' } };
      const scopeOf = (o: unknown, r: unknown) => (service as any).savedPromotionScope(o, r);
      expect(scopeOf(order, row)).toEqual({ product_ids: [2] });
      expect(scopeOf({ ...order, coupon_id: 3 }, row)).toBeUndefined();
      expect(scopeOf(order, { promotions: { scope: 'order' } })).toBeUndefined();

      // Con dos promociones, cada una a los suyos.
      const both = { order_items: [{ product_id: 1, discount_amount: '3000' }, { product_id: 2, discount_amount: '1000' }] };
      service.setActivePromotions([
        { ...cookiePromo, id: 4, promotion_products: [{ product_id: 1 }] },
        cookiePromo,
      ]);
      expect(scopeOf(both, { ...row, promotion_id: 4 })).toEqual({ product_ids: [1] });
      expect(scopeOf(both, { ...row, promotion_id: 5 })).toEqual({ product_ids: [2] });
    });

    it('orden guardada con promoción de categoría vigente: el IVA es el de la orden', () => {
      // Los productos de la orden no traen categorías.
      const items = [soap, cookie].map((item) => ({
        ...item, product: { ...item.product, category_ids: undefined },
      }));
      const categoryPromo = {
        ...cookiePromo, scope: 'category', promotion_products: [], promotion_categories: [{ category_id: 2 }],
      };
      const saved = { promotion_id: 5, discount_amount: '1000', promotions: { scope: 'category' } };
      const order = {
        order_promotions: [saved],
        order_items: [{ product_id: 1, discount_amount: '0' }, { product_id: 2, discount_amount: '1000' }],
      };
      service.setActivePromotions([categoryPromo]);
      const discounts = (service as any).mapOrderPromotionsToDiscounts(order);
      expect((service as any).calculateSummary(items, discounts)).toEqual(jasmine.objectContaining({
        discountAmount: 1000, taxAmount: 5700, total: 39700,
      }));

      // Junto a una de producto, a la de categoría le quedan los demás.
      service.setActivePromotions([
        { ...cookiePromo, id: 4, promotion_products: [{ product_id: 1 }] },
        categoryPromo,
      ]);
      const both = {
        order_promotions: [{ promotion_id: 4, promotions: { scope: 'product' } }, saved],
        order_items: [{ product_id: 1, discount_amount: '3000' }, { product_id: 2, discount_amount: '1000' }],
      };
      expect((service as any).savedPromotionScope(both, saved)).toEqual({ product_ids: [2] });
    });

    describe('orden reabierta con promoción automática vigente', () => {
      const categoryPromo = {
        ...cookiePromo, scope: 'category', promotion_products: [], promotion_categories: [{ category_id: 2 }],
      };
      const open = (promo: any, amount = 1000, extra: any = {}) => {
        const order = {
          order_promotions: [{ promotion_id: promo.id, discount_amount: String(amount), promotions: { scope: promo.scope } }],
          order_items: [{ product_id: 1, discount_amount: '0' }, { product_id: 2, discount_amount: String(amount) }],
          ...extra,
        };
        // Los productos de la orden no traen categorías.
        const items = [soap, cookie].map((item) => ({
          ...item, product: { ...item.product, category_ids: undefined },
        }));
        const discounts = (service as any).mapOrderPromotionsToDiscounts(order);
        (service as any).markSavedCategoryPromotion(order, items, discounts);
        service.cartState.set({
          ...service.getCurrentState(), items, appliedDiscounts: discounts, linkedOrderId: 7,
          hasUnsavedChanges: false, summary: (service as any).calculateSummary(items, discounts),
        });
      };
      const changeQuantity = () => {
        const state = service.getCurrentState();
        const items = state.items.map((item, i) => i === 0
          ? { ...item, quantity: 2, totalPrice: 23800, taxAmount: 3800 } : item);
        service.cartState.set({ ...state, items, hasUnsavedChanges: true });
      };

      for (const promo of [cookiePromo, categoryPromo]) {
        it(`de ${promo.scope}: no se suma dos veces, ni al abrir ni al cambiar cantidades`, async () => {
          open(promo);
          await firstValueFrom(service.applyPromotions([promo]));
          expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 5700, total: 39700 }));

          changeQuantity();
          // La segunda vez es la recarga periódica.
          for (let i = 0; i < 2; i++) {
            await firstValueFrom(service.applyPromotions([promo]));
            expect(service.getCurrentState().appliedDiscounts.length).toBe(1);
            expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 3800, total: 27800 }));
          }
        });
      }

      it('sin cambios conserva el monto guardado aunque la pantalla calcule otro', async () => {
        open({ ...cookiePromo, id: 5 }, 840);
        await firstValueFrom(service.applyPromotions([cookiePromo]));
        expect(summary().total).toBe(39860);
      });

      it('conserva la que se puso con código y la de categoría que no se puede recalcular', async () => {
        open(cookiePromo);
        changeQuantity();
        await firstValueFrom(service.applyPromotions([{ ...cookiePromo, is_auto_apply: false }]));
        expect(service.getCurrentState().appliedDiscounts.map((d) => d.amount)).toEqual([1000]);

        open(categoryPromo, 1000, { coupon_id: 3 });
        changeQuantity();
        await firstValueFrom(service.applyPromotions([categoryPromo]));
        expect(service.getCurrentState().appliedDiscounts.map((d) => d.amount)).toEqual([1000]);
      });

      it('al cambiar, sale la que perdió; con «Se acumulan» se queda', async () => {
        const better = { ...cookiePromo, id: 4, value: 3570, promotion_products: [{ product_id: 1 }] };
        const amounts = () => service.getCurrentState().appliedDiscounts.map((d) => d.amount);
        open(cookiePromo);
        await firstValueFrom(service.applyPromotions([better, cookiePromo]));
        expect(amounts()).toEqual([3570]);

        spyOn(TestBed.inject(StoreSettingsFacade) as any, 'settings').and.returnValue({
          promotions: { evaluation_strategy: 'stacking_groups' },
        });
        open(cookiePromo);
        await firstValueFrom(service.applyPromotions([better, cookiePromo]));
        expect(amounts()).toEqual([1000, 3570]);
      });
    });

    it('precio mayorista excluido: no descuenta ni cambia el IVA', async () => {
      const settings = spyOn(TestBed.inject(StoreSettingsFacade) as any, 'settings');
      const items = [soap, { ...cookie, applied_price_tier_id: 8 }];
      service.cartState.set({ ...service.getCurrentState(), items });
      settings.and.returnValue({ promotions: { exclude_tier_priced_lines: true } });
      await firstValueFrom(service.applyPromotions([cookiePromo]));
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 0, taxAmount: 5700, total: 40700 }));

      // La de toda la orden sí las incluye, y sin la opción también descuenta.
      await firstValueFrom(service.applyPromotions([{ ...cookiePromo, scope: 'order' }]));
      expect(summary().total).toBe(39700);
      settings.and.returnValue({ promotions: {} });
      await firstValueFrom(service.applyPromotions([cookiePromo]));
      expect(summary().total).toBe(39700);
    });

    it('ítem libre: no entra en el porcentaje ni en la compra mínima', async () => {
      const custom: any = {
        ...cookie, id: 'c', itemType: 'custom', product: { id: 'custom-1', name: 'Libre' },
        unitPrice: 10000, finalPrice: 10000, totalPrice: 10000,
      };
      service.cartState.set({ ...service.getCurrentState(), items: [cookie, custom] });
      const tenPercent = { ...cookiePromo, scope: 'order', type: 'percentage', value: 10 };
      await firstValueFrom(service.applyPromotions([tenPercent]));
      expect(service.getCurrentState().appliedDiscounts[0].amount).toBe(500);
      expect(summary().total).toBe(14500);
      await firstValueFrom(service.applyPromotions([{ ...tenPercent, min_purchase_amount: 12000 }]));
      expect(summary().total).toBe(15000);
    });

    it('escala «Por producto»: «te faltan» cuenta cada producto aparte', () => {
      spyOn(service as any, 'formatTierBenefit').and.returnValue('-10%');
      service.cartState.set({ ...service.getCurrentState(), items: [{ ...soap, quantity: 1 }, cookie] });
      const scaled = {
        ...cookiePromo, rule_type: 'quantity_tiered',
        promotion_products: [{ product_id: 1 }, { product_id: 2 }],
        promotion_quantity_tiers: [{ id: 1, min_quantity: 3, max_quantity: null, type: 'percentage', value: 10 }],
      };
      const missing = (promo: unknown) =>
        service.getPromotionTierProgress([promo]).map((p) => p.remaining_quantity);
      expect(missing(scaled)).toEqual([1]);
      expect(missing({ ...scaled, quantity_grouping: 'per_product' })).toEqual([2]);
    });
  });

  it('59.000 / 18.500 / 10.000 IVA incluido con cupón 10%: el total es bruto − descuento = 78.750,00 (igual al cierre a centavo del backend)', () => {
    const items: any[] = [
      { quantity: 1, unitPrice: 49579.83, totalPrice: 59000, taxAmount: 9420.17 },
      { quantity: 1, unitPrice: 15546.22, totalPrice: 18500, taxAmount: 2953.78 },
      { quantity: 1, unitPrice: 8403.36, totalPrice: 10000, taxAmount: 1596.64 },
    ];
    const summary = (service as any).calculateSummary(items, [{ amount: 8750 }]);

    // Lo que ve el cliente es SOLO el total con IVA incluido.
    expect(summary.total).toBe(78750);
    // El backend suma base y tarifa redondeadas por línea (78.749,99) y
    // absorbe el centavo en el descuento de la línea mayor: mismo total.
    expect(summary.total).toBe(
      Math.round((87500 - 8750) * 100) / 100,
    );
  });

});

describe('PosCartService — el cupón sigue a la venta (V12)', () => {
  let service: PosCartService;
  let validateCoupon: jasmine.Spy;
  let posApi: { validateCoupon: jasmine.Spy; updateOrderItems: jasmine.Spy; getOrderById: jasmine.Spy };
  let toast: { error: jasmine.Spy; warning: jasmine.Spy; info: jasmine.Spy };

  const line = (id: number, price: number, extra: object = {}): any => ({
    id: `l${id}`, product: { id: String(id), name: `P${id}`, category_ids: [id * 10], tax_assignments: [] },
    quantity: 1, unitPrice: price, finalPrice: price, totalPrice: price, taxAmount: 0, ...extra,
  });
  /** El servidor: 10 % de la compra, a centavos. */
  const tenPercent = (request: any) => of({ data: {
    valid: true, coupon_id: 9, code: request.code, discount_type: 'PERCENTAGE', discount_value: 10,
    discount_amount: Math.round(request.cart_subtotal * 10) / 100,
  } });
  const rejection = (error_code: string, status = 400) =>
    throwError(() => new HttpErrorResponse({ status, error: { error_code, message: 'x' } }));

  const setItems = (items: any[], extra: object = {}) => {
    const state = service.getCurrentState();
    service.cartState.set({
      ...state, ...extra, items,
      summary: (service as any).calculateSummary(items, state.appliedDiscounts),
    });
    TestBed.tick();
  };
  const settle = (ms = 400) => {
    jasmine.clock().tick(ms);
    TestBed.tick();
  };
  const summary = () => service.getCurrentState().summary;
  const lastRequest = () => validateCoupon.calls.mostRecent().args[0];
  const applyTen = () => {
    service.applyCode(' diez ').subscribe();
    TestBed.tick();
  };

  beforeEach(() => {
    localStorage.clear();
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date());
    validateCoupon = jasmine.createSpy('validateCoupon').and.callFake(tenPercent);
    posApi = {
      validateCoupon,
      updateOrderItems: jasmine.createSpy('updateOrderItems'),
      getOrderById: jasmine.createSpy('getOrderById'),
    };
    toast = jasmine.createSpyObj('toast', ['error', 'warning', 'info', 'success']);
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: {} },
        { provide: PosApiService, useValue: posApi },
        { provide: PosSaleUnitService, useValue: { configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }) } },
        PriceResolverService,
        { provide: PriceTierCacheService, useValue: {} },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(PosCartService);
    TestBed.tick();
  });
  afterEach(() => {
    jasmine.clock().uninstall();
    localStorage.clear();
  });

  describe('promociones automáticas que solo el servidor sabe calcular', () => {
    let quote: jasmine.Spy;
    let settings: jasmine.Spy;
    const promo = (id: number, value: number, extra: object = {}) => ({
      id, name: `Promo ${id}`, type: 'percentage', value, priority: 0, is_auto_apply: true,
      scope: 'product', promotion_products: [{ product_id: id }], ...extra,
    });
    const served = (id: number, value: number, discount_amount: number, extra: object = {}) => ({
      promotion_id: id, name: `Promo ${id}`, type: 'percentage', value, scope: 'product',
      priority: 0, discount_amount, product_ids: [id], ...extra,
    });
    const answer = (...promotions: object[]) => quote.and.callFake(() => of({ data: { promotions } }));
    const load = (promotions: any[]) => {
      service.applyPromotions(promotions).subscribe();
      TestBed.tick();
    };
    const amounts = () => service.getCurrentState().appliedDiscounts.map((d) => d.amount);
    const both = () => [line(1, 10000), line(2, 10000)];

    beforeEach(() => {
      quote = jasmine.createSpy('quoteAutomaticPromotions');
      Object.assign(posApi, { quoteAutomaticPromotions: quote });
      settings = spyOn(TestBed.inject(StoreSettingsFacade) as any, 'settings').and.returnValue({
        promotions: { evaluation_strategy: 'stacking_groups' },
      });
    });

    it('«Se acumulan»: A 10 % y B 20 % suman; con cupón del 10 % cobra 15.300, no 17.100', () => {
      answer(served(1, 10, 1000), served(2, 20, 2000));
      setItems(both());
      applyTen();
      load([promo(1, 10), promo(2, 20)]);
      expect(service.couponBlocksCharge()).toBeTrue();
      settle();
      settle();
      expect(quote.calls.mostRecent().args[0].items.length).toBe(2);
      expect(lastRequest().cart_subtotal).toBe(17000);
      expect(summary().total).toBe(15300);
      expect(service.couponBlocksCharge()).toBeFalse();
    });

    it('QUI-1404: IVA sumado y dos que se acumulan, $36.130 como en el cobro', () => {
      answer(served(1, 10, 3570), served(2, 1000, 1000, { type: 'fixed_amount' }));
      setItems([
        line(1, 10000, {
          quantity: 3, finalPrice: 11900, totalPrice: 35700, taxAmount: 5700,
          product: { id: '1', name: 'Jabón', tax_assignments: [{ tax_categories: { tax_rates: [{ rate: '0.19' }] } }] },
        }),
        line(2, 5000),
      ]);
      load([promo(1, 10), promo(2, 1000, { type: 'fixed_amount' })]);
      settle();
      expect(amounts()).toEqual([3570, 1000]);
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 4000, taxAmount: 5130, total: 36130 }));
    });

    it('QUI-1404: «Se acumulan» con una sola escala de toda la orden también pregunta', () => {
      spyOn(service as any, 'buildTierBadgeLabel').and.returnValue('');
      answer();
      setItems(both());
      // El servidor usa su valor general (0) y no el 10 % del tramo.
      load([promo(1, 0, {
        scope: 'order', promotion_products: [], rule_type: 'quantity_tiered', quantity_grouping: 'cart_total',
        promotion_quantity_tiers: [{ id: 1, min_quantity: 2, max_quantity: null, type: 'percentage', value: 10 }],
      })]);
      settle();
      expect(quote).toHaveBeenCalledTimes(1);
      expect(summary().total).toBe(20000);
    });

    it('límite por cliente: al que ya la usó no se le muestra; al quitar el cliente vuelve', () => {
      settings.and.returnValue({ promotions: {} });
      setItems([line(1, 10000)]);
      load([promo(1, 10, { per_customer_limit: 1 })]);
      expect(summary().total).toBe(9000);
      expect(quote).not.toHaveBeenCalled();

      answer();
      setItems([line(1, 10000)], { customer: { id: 77 } });
      expect(service.couponChecking()).toBeTrue();
      settle();
      expect(quote.calls.mostRecent().args[0].customer_id).toBe(77);
      expect(summary().total).toBe(10000);

      setItems([line(1, 10000)], { customer: null });
      settle();
      expect(summary().total).toBe(9000);
    });

    it('tope de descuento de la tienda: una del 60 % con tope de 50 % pregunta; una del 40 % no', () => {
      settings.and.returnValue({ promotions: { max_combined_discount_percentage: 50 } });
      answer(served(1, 60, 5000));
      setItems([line(1, 10000)]);
      load([promo(1, 40)]);
      expect(service.couponChecking()).toBeFalse();
      load([promo(1, 60)]);
      settle();
      expect(summary().total).toBe(5000);
    });

    it('si el servidor no responde, no traba la caja: queda su cuenta y el cobro la compara', () => {
      quote.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
      setItems(both());
      load([promo(1, 10), promo(2, 20)]);
      settle();
      expect(service.couponBlocksCharge()).toBeFalse();
      expect(amounts()).toEqual([1000]);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('una orden guardada conserva las suyas: no pregunta', () => {
      setItems(both(), { linkedOrderId: 41 });
      load([promo(1, 10), promo(2, 20)]);
      settle();
      expect(quote).not.toHaveBeenCalled();
    });

    describe('el servidor rechazó el cobro porque vale otra cosa', () => {
      const totals = { total: 8550, subtotal: 10000, tax_amount: 0, discount_amount: 1450, promotions: [served(1, 5, 500)] };

      it('muestra sus montos y se quedan hasta que cambie la venta', () => {
        settings.and.returnValue({ promotions: {} });
        setItems([line(1, 10000)]);
        applyTen();
        service.showServerTotals(totals);
        TestBed.tick();
        settle();
        // 10.000 − 500 de la promoción − 10 % del cupón sobre 9.500.
        expect(summary().total).toBe(8550);
        expect(service.couponBlocksCharge()).toBeFalse();

        setItems([line(1, 20000)]);
        settle();
        expect(amounts()).toEqual([2000]);
        expect(summary().total).toBe(18000);
      });

      it('aunque la caja no sepa explicar la diferencia, el segundo cobro lleva el total del servidor', () => {
        settings.and.returnValue({ promotions: {} });
        setItems([line(1, 10000)]);
        service.showServerTotals({ ...totals, total: 9200, discount_amount: 800, promotions: [] });
        TestBed.tick();
        settle();
        expect(summary()).toEqual(jasmine.objectContaining({ total: 9200, discountAmount: 800 }));
      });

      describe('orden guardada', () => {
        const savedPromo = (id: number, amount: number) => ({
          id: `ORDER_PROMO_${id}`, type: 'fixed', value: amount, amount, description: `Promo ${id}`, promotion_id: id,
        }) as any;
        const open = () => {
          load([promo(1, 10)]);
          setItems([line(1, 10000)], { linkedOrderId: 41, hasUnsavedChanges: false, appliedDiscounts: [savedPromo(1, 1000)] });
        };
        const expired = { total: 10000, subtotal: 10000, tax_amount: 0, discount_amount: 0, promotions: [], applied_promotion_ids: [], order_id: 41 };

        it('la promoción venció: la quita, muestra el total nuevo y pide «Actualizar»', () => {
          open();
          service.showServerTotals(expired);
          TestBed.tick();
          expect(amounts()).toEqual([]);
          expect(summary().total).toBe(10000);
          expect(service.getCurrentState().hasUnsavedChanges).toBeTrue();
          // La lista de promociones al día, ya sin la vencida, no la vuelve a poner.
          load([]);
          expect(amounts()).toEqual([]);
          expect(summary().total).toBe(10000);
        });

        it('conserva la que sigue vigente aunque se haya puesto a mano, y suma la nueva', () => {
          open();
          service.showServerTotals({
            ...expired, total: 8500, discount_amount: 1500, promotions: [served(3, 5, 500)], applied_promotion_ids: [1, 3],
          });
          TestBed.tick();
          expect(amounts()).toEqual([1000, 500]);
          expect(summary().total).toBe(8500);
        });

        it('si en la caja ya hay otra orden, no la toca', () => {
          open();
          service.showServerTotals({ ...expired, order_id: 42 });
          expect(amounts()).toEqual([1000]);
          expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
        });
      });
    });
  });

  it('QUI-1492: mientras se pone el premio de la tarjeta no se cobra', () => {
    const pending = signal(true);
    setItems([line(1, 6000)]);
    TestBed.inject(PosRewardHoldService).watch(pending);
    expect(service.couponChecking()).toBeTrue();
    expect(service.couponBlocksCharge()).toBeTrue();
    pending.set(false);
    expect(service.couponChecking()).toBeFalse();
    expect(service.couponBlocksCharge()).toBeFalse();
  });

  it('agregar un producto después del cupón: 6.000 → 17.900 descuenta 1.790 y cobra 16.110', () => {
    setItems([line(1, 6000)]);
    applyTen();
    expect(summary().total).toBe(5400);
    expect(service.couponChecking()).toBeFalse();

    setItems([line(1, 6000), line(2, 11900)]);
    expect(service.couponChecking()).toBeTrue();
    expect(service.couponBlocksCharge()).toBeTrue();
    settle();
    expect(summary().total).toBe(16110);
    expect(service.couponChecking()).toBeFalse();
    expect(service.couponBlocksCharge()).toBeFalse();
  });

  it('cupón al principio o al final: el mismo total', () => {
    const items = [line(1, 6000, { quantity: 3, totalPrice: 18000 }), line(2, 11900)];
    setItems([line(1, 6000)]);
    applyTen();
    setItems(items);
    settle();
    const first = summary().total;
    service.removeCoupon().subscribe();
    applyTen();
    expect(summary().total).toBe(first);
  });

  it('cambiar cantidad, precio, tarifa o cliente, o quitar una línea, vuelve a preguntar', () => {
    const a = line(1, 6000);
    const b = line(2, 11900);
    setItems([a, b]);
    applyTen();
    const changes: Array<[any[], object?]> = [
      [[{ ...a, quantity: 2, totalPrice: 12000 }, b]],
      [[{ ...a, isPriceOverridden: true, finalPrice: 5000, totalPrice: 5000 }, b]],
      [[{ ...a, applied_price_tier_id: 4, unitPrice: 5500, finalPrice: 5500, totalPrice: 5500 }, b]],
      [[a, b], { customer: { id: 77 } }],
      [[b]],
    ];
    for (const [items, extra] of changes) {
      const before = validateCoupon.calls.count();
      setItems(items, extra);
      expect(service.couponChecking()).toBeTrue();
      settle();
      expect(validateCoupon.calls.count()).toBe(before + 1);
      expect(service.couponChecking()).toBeFalse();
    }
    expect(lastRequest().customer_id).toBe(77);
    expect(lastRequest().product_ids).toEqual([2]);
    expect(lastRequest().category_ids).toEqual([20]);
  });

  it('varios cambios seguidos preguntan una vez, con la última venta', () => {
    setItems([line(1, 6000)]);
    applyTen();
    for (const quantity of [2, 3, 4]) {
      setItems([line(1, 6000, { quantity, totalPrice: 6000 * quantity })]);
      jasmine.clock().tick(100);
    }
    settle();
    expect(validateCoupon).toHaveBeenCalledTimes(2);
    expect(summary().total).toBe(21600);
  });

  it('una respuesta que llega tarde no pisa la venta nueva', () => {
    setItems([line(1, 6000)]);
    applyTen();
    const slow = new Subject<any>();
    validateCoupon.and.returnValue(slow);
    setItems([line(1, 6000), line(2, 11900)]);
    settle();
    validateCoupon.and.callFake(tenPercent);
    setItems([line(1, 6000)]);
    slow.next({ data: { valid: true, coupon_id: 9, code: 'DIEZ', discount_type: 'PERCENTAGE', discount_value: 10, discount_amount: 1790 } });
    settle();
    expect(summary().total).toBe(5400);
  });

  it('si ya no cumple el mínimo se quita con aviso y quien esperaba para cobrar se detiene', () => {
    setItems([line(1, 6000), line(2, 11900)]);
    applyTen();
    validateCoupon.and.returnValue(rejection('CPN_MIN_001'));
    const rejected = service.rejectedSaveCount();
    setItems([line(1, 6000)]);
    settle();
    expect(service.getAppliedCoupon()).toBeNull();
    expect(summary().total).toBe(6000);
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.any(String), 'Se quitó el código DIEZ');
    expect(service.rejectedSaveCount()).toBe(rejected + 1);
  });

  it('sin internet no cobra con el valor viejo, conserva el cupón y vuelve a intentar', () => {
    setItems([line(1, 6000)]);
    applyTen();
    validateCoupon.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    setItems([line(1, 6000), line(2, 11900)]);
    settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(service.couponChecking()).toBeFalse();
    expect(service.couponOutdated()).toBeTrue();
    expect(service.getAppliedCoupon()).not.toBeNull();

    validateCoupon.and.callFake(tenPercent);
    expect(service.couponBlocksCharge()).toBeTrue();
    TestBed.tick();
    settle();
    expect(service.couponBlocksCharge()).toBeFalse();
    expect(summary().total).toBe(16110);
  });

  it('el servidor que no contesta se corta a los 15 segundos', () => {
    setItems([line(1, 6000)]);
    applyTen();
    validateCoupon.and.returnValue(new Subject());
    setItems([line(1, 6000), line(2, 11900)]);
    settle();
    expect(service.couponChecking()).toBeTrue();
    settle(15_100);
    expect(service.couponChecking()).toBeFalse();
    expect(service.couponBlocksCharge()).toBeTrue();
  });

  it('manda cada línea como la cobra: peso, variante, caja e IVA incluido', () => {
    setItems([
      line(1, 20000, { quantity: 500, price_unit_quantity: 1000, totalPrice: 10000 }),
      line(2, 11900, { variant_id: 8 }),
      line(3, 54000, { applied_price_tier_id: 6, units_per_package: 12, quantity: 2, totalPrice: 108000 }),
      line(4, 10000, { finalPrice: 11900, totalPrice: 11900, taxAmount: 1900 }),
    ]);
    applyTen();
    const { items, cart_subtotal } = lastRequest();
    expect(items.map((i: any) => i.line_total)).toEqual([10000, 11900, 108000, 11900]);
    expect(items.map((i: any) => i.variant_id)).toEqual([null, 8, null, null]);
    expect(cart_subtotal).toBe(141800);
    expect(items[2]).toEqual(jasmine.objectContaining({ applied_price_tier_id: 6, unit_price: 54000, quantity: 2 }));
    expect(summary().total).toBe(127620);
  });

  it('IVA sumado, promoción automática y cupón: el mismo total que registra el servidor ($9.639)', () => {
    const soap = line(1, 10000, { finalPrice: 11900, totalPrice: 11900, taxAmount: 1900 });
    soap.product.tax_assignments = [{ tax_categories: { tax_rates: [{ rate: 0.19 }] } }];
    setItems([soap]);
    service.applyPromotions([{
      id: 5, name: 'Jabón', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
      type: 'percentage', value: 10, scope: 'product', promotion_products: [{ product_id: 1 }],
    }]).subscribe();
    applyTen();
    expect(lastRequest().cart_subtotal).toBe(10710);
    // Un código de promoción se cotiza con el mismo precio con IVA.
    expect(lastRequest().items[0].unit_price).toBe(11900);
    expect(summary()).toEqual(jasmine.objectContaining({
      subtotal: 10000, discountAmount: 1900, taxAmount: 1539, total: 9639,
    }));
  });

  for (const [weight, withPromotion, withCoupon] of [[0.5, 9000, 8100], [2, 36000, 32400]]) {
    it(`${weight} kg a $20.000/kg con promoción y cupón del 10 %: los mismos totales que registra el servidor`, () => {
      const cheese = line(1, 20000, { is_weight_product: true, weight, weight_unit: 'kg', totalPrice: 20000 * weight });
      const promo = {
        id: 5, name: 'Queso', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
        type: 'percentage', value: 10, scope: 'product', promotion_products: [{ product_id: 1 }],
      };
      setItems([cheese]);
      service.applyPromotions([promo]).subscribe();
      expect(summary().total).toBe(withPromotion);
      // La escala también descuenta sobre lo que pesó, no sobre un kilo.
      service.applyPromotions([{
        ...promo, rule_type: 'quantity_tiered',
        promotion_quantity_tiers: [{ id: 1, min_quantity: 1, max_quantity: null, type: 'percentage', value: 10 }],
      }]).subscribe();
      expect(summary().total).toBe(withPromotion);
      applyTen();
      expect(lastRequest().items[0]).toEqual(jasmine.objectContaining({ quantity: 1, unit_price: 20000, weight }));
      expect(summary().total).toBe(withCoupon);
    });
  }

  for (const row of PROMOTION_LINE_CASES) {
    describe(`una sola regla de unidades (mismos casos que el motor y el cobro): ${row.name}`, () => {
      const promo = {
        id: 5, name: 'Diez', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
        type: 'percentage', value: 10, scope: 'order',
      };
      const tiered = (min_quantity: number) => ({
        ...promo, rule_type: 'quantity_tiered',
        promotion_quantity_tiers: [{ id: 1, min_quantity, max_quantity: null, type: 'percentage', value: 10 }],
      });
      beforeEach(() => setItems([line(1, row.unit_price, {
        quantity: row.quantity, totalPrice: row.line_total,
        ...(row.scale > 1 ? { price_unit_quantity: row.scale } : {}),
        ...(row.tier_id ? { applied_price_tier_id: row.tier_id } : {}),
        ...(row.pack ? { units_per_package: row.pack, is_package_unit: true } : {}),
        ...(row.weight ? { is_weight_product: true, weight: row.weight, weight_unit: 'kg' } : {}),
      })]));

      it('promoción automática', () => {
        service.applyPromotions([promo]).subscribe();
        expect(summary().total).toBe(row.discounted_total);
      });

      it('código de promoción: pide el descuento con el empaque solo si es una caja', () => {
        validateCoupon.and.callFake((request: any) => of({ data: {
          valid: true, kind: 'promotion', promotion_id: 5, coupon_id: null, code: request.code,
          discount_type: 'PERCENTAGE', discount_value: 10,
          discount_amount: row.line_total - row.discounted_total,
        } }));
        service.setActivePromotions([{ ...promo, is_auto_apply: false }]);
        applyTen();
        expect(summary().total).toBe(row.discounted_total);
        const sent = lastRequest().items[0];
        expect(sent).toEqual(jasmine.objectContaining({
          quantity: row.quantity, unit_price: row.unit_price, line_total: row.line_total,
        }));
        if (!row.weight) {
          expect(sent.stock_units_consumed).toBe(row.pack ? row.quantity * row.pack : undefined);
        }
      });

      it('cupón', () => {
        applyTen();
        expect(lastRequest().cart_subtotal).toBe(row.line_total);
        expect(summary().total).toBe(row.discounted_total);
      });

      it('promoción por tramos', () => {
        service.applyPromotions([tiered(row.tier_quantity)]).subscribe();
        expect(summary().total).toBe(row.discounted_total);
        service.applyPromotions([tiered(row.tier_quantity + 1)]).subscribe();
        expect(summary().total).toBe(row.line_total);
      });
    });
  }

  it('sin permiso para calcular cupones, el aviso dice la causa y no culpa a la conexión', () => {
    setItems([line(1, 6000)]);
    applyTen();
    validateCoupon.and.returnValue(rejection('AUTH_PERM_001', 403));
    setItems([line(1, 6000), line(2, 11900)]);
    settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    const [message] = toast.error.calls.mostRecent().args;
    expect(message).toContain('permiso');
    expect(message).not.toContain('conexión');
    expect(service.getAppliedCoupon()).not.toBeNull();
  });

  it('QUI-1404 m2: al elegir un cliente que ya agotó el cupón, se quita con aviso antes de cobrar', () => {
    setItems([line(1, 10000)]);
    applyTen();
    expect(summary().total).toBe(9000);
    validateCoupon.and.returnValue(rejection('CPN_LIMIT_002'));
    service.setCustomer({ id: 77, first_name: 'Ana' } as any).subscribe();
    TestBed.tick();
    expect(service.couponBlocksCharge()).toBeTrue();
    settle();
    expect(lastRequest().customer_id).toBe(77);
    expect(service.getAppliedCoupon()).toBeNull();
    expect(summary().total).toBe(10000);
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.any(String), 'Se quitó el código DIEZ');
    expect(service.couponBlocksCharge()).toBeFalse();
  });

  describe('QUI-1404 M1: reabrir una orden con promoción, cupón e IVA sumado', () => {
    // 3 jabones de $10.000 + IVA con 10 % y una galleta de $5.000; cupón del 10 %.
    const soapPromo = {
      id: 4, name: 'Jabón', type: 'percentage', value: 10, priority: 0, is_auto_apply: true,
      state: 'active', rule_type: 'flat', scope: 'product', promotion_products: [{ product_id: 1 }],
    };
    const catalog = (id: number): any => ({
      id: String(id), name: `P${id}`, sku: `S${id}`, price: id === 1 ? 10000 : 5000,
      final_price: id === 1 ? 11900 : 5000, stock: 50, track_inventory: false, isActive: true,
      has_variants: false, product_variants: [], tax_assignments: [], product_type: 'physical',
    });
    const row = (id: number, quantity: number, tax_amount_item: number) => ({
      id: 100 + id, product_id: id, product_name: `P${id}`, quantity,
      unit_price: catalog(id).price, final_unit_price: catalog(id).final_price,
      total_price: catalog(id).price * quantity, tax_amount_item, products: catalog(id),
    });
    const saved = {
      id: 500, order_number: 'ORD-500', subtotal_amount: 35000, discount_amount: 6200, tax_amount: 4617,
      grand_total: 33417, users: { id: 99, first_name: 'Ana' },
      order_promotions: [{ promotion_id: 4, discount_amount: 3570, promotions: soapPromo }],
      coupon_uses: [{
        coupon_id: 9, discount_applied: 3713,
        coupon: { id: 9, code: 'DIEZ', discount_type: 'PERCENTAGE', discount_value: 10 },
      }],
      order_items: [row(1, 3, 1539), row(2, 1, 0)],
    };
    const promotions = [soapPromo];
    /** La caja vuelve a aplicar las promociones cuando cambian las líneas. */
    const reapply = () => {
      TestBed.tick();
      service.applyPromotions(promotions).subscribe();
      TestBed.tick();
    };
    const addCookie = () => {
      service.addToCart({ product: catalog(2), quantity: 1 } as any).subscribe();
      reapply();
    };

    beforeEach(() => {
      // El servidor guarda las líneas, deja el descuento en 0 y conserva promoción y cupón.
      let rows: any[] = [];
      posApi.updateOrderItems.and.callFake((_id: number, items: any[]) => {
        rows = items.map((item) =>
          row(Number(item.product_id), item.quantity, Number(item.product_id) === 1 ? 1900 : 0),
        );
        return of({ id: 500 });
      });
      posApi.getOrderById.and.callFake(() => of({ data: {
        ...saved, order_items: rows, discount_amount: 0,
        subtotal_amount: rows.reduce((total, item) => total + item.total_price, 0),
        tax_amount: rows.reduce((total, item) => total + item.tax_amount_item * item.quantity, 0),
      } }));
      service.setActivePromotions(promotions);
      service.loadFromOrder(saved).subscribe();
      reapply();
      settle();
    });

    it('«Modificar» muestra los $33.417 guardados y deja cobrar', () => {
      expect(service.getCurrentState().appliedDiscounts.map((d) => d.amount)).toEqual([3570, 3713]);
      expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 6200, taxAmount: 4617, total: 33417 }));
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
      expect(service.couponBlocksCharge()).toBeFalse();
    });

    it('promoción de categoría, terminada o sin cargar aún: el IVA sigue siendo el guardado', () => {
      const reopen = (scope: string, live: any[]) => {
        service.setActivePromotions(live);
        service.loadFromOrder({
          ...saved,
          order_promotions: [{ promotion_id: 4, discount_amount: 3570, promotions: { ...soapPromo, scope } }],
          order_items: [
            { ...row(1, 3, 1539), discount_amount: 5700 },
            { ...row(2, 1, 0), discount_amount: 500 },
          ],
        }).subscribe();
        return summary();
      };
      const category = {
        ...soapPromo, scope: 'category', promotion_products: [], promotion_categories: [{ category_id: 1 }],
      };
      const expected = jasmine.objectContaining({ discountAmount: 6200, taxAmount: 4617, total: 33417 });
      expect(reopen('category', [category])).withContext('de categoría').toEqual(expected);
      expect(reopen('category', [])).withContext('de categoría, sin lista').toEqual(expected);
      expect(reopen('product', [])).withContext('de producto, sin lista').toEqual(expected);
    });

    it('agregar otra galleta: espera el recálculo y queda en $37.917', () => {
      addCookie();
      expect(service.couponBlocksCharge()).toBeTrue();
      settle();
      expect(lastRequest()).toEqual(jasmine.objectContaining({ order_id: 500, cart_subtotal: 42130 }));
      expect(summary().total).toBe(37917);
      expect(service.couponBlocksCharge()).toBeFalse();
    });

    it('quitar la galleta: queda en $28.917', () => {
      const cookie = service.getCurrentState().items.find((item) => Number(item.product.id) === 2)!;
      service.removeFromCart(cookie.id).subscribe();
      reapply();
      settle();
      expect(summary().total).toBe(28917);
    });

    it('si a un mesero le responden 403, el cupón que puso otra persona sigue y no se cobra', () => {
      validateCoupon.and.returnValue(rejection('AUTH_PERM_001', 403));
      addCookie();
      settle();
      expect(service.getCurrentState().appliedCoupon?.code).toBe('DIEZ');
      expect(service.getAppliedCoupon()?.coupon_code).toBe('DIEZ');
      expect(toast.warning).not.toHaveBeenCalled();
      expect(service.couponBlocksCharge()).toBeTrue();
    });
  });

  it('QUI-1492: el cupón recibe lo que la promoción ya le quitó a cada línea', () => {
    setItems([line(1, 22000), line(2, 8000)], {
      appliedDiscounts: [{ id: 'p', type: 'percentage', value: 20, description: 'x', amount: 4400,
        promotion_id: 5, line_scope: { product_ids: [1] } }],
    });
    service.applyCode('premio').subscribe();
    expect(lastRequest().items.map((item: any) => [item.line_total, item.promotion_discount]))
      .toEqual([[22000, 4400], [8000, undefined]]);
    expect(lastRequest().cart_subtotal).toBe(25600);
  });

  describe('QUI-1492: el servidor rechaza el código de un premio', () => {
    const rejectReward = (error_code: string, message: string) =>
      validateCoupon.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 409, error: { error_code, message } })),
      );

    it('al escribir uno ya usado, dice en qué orden está', () => {
      setItems([line(1, 22000)]);
      rejectReward('LOYALTY_REWARD_TAKEN', 'Este premio ya está en la orden #1042.');
      let message = '';
      service.applyCode('premio').subscribe({ error: (e: Error) => (message = e.message) });
      expect(message).toBe('Este premio ya está en la orden #1042.');
      expect(service.getAppliedCoupon()).toBeNull();
    });

    const changes: Array<[string, string, string, () => void]> = [
      ['quitar el producto', 'LOYALTY_REWARD_PRODUCT_MISSING', 'Agrega a la venta el producto del premio.',
        () => setItems([line(2, 8000)])],
      ['cambiar de cliente', 'LOYALTY_REWARD_OTHER_CUSTOMER',
        'Este premio es de otro cliente. Elige en la venta al dueño de la tarjeta.',
        () => service.setCustomer({ id: 77, first_name: 'Luis' } as any).subscribe()],
    ];
    for (const [name, code, message, change] of changes) {
      it(`con el premio puesto, ${name} lo quita, dice por qué y deja cobrar`, () => {
        setItems([line(1, 22000), line(2, 8000)]);
        applyTen();
        rejectReward(code, message);
        change();
        TestBed.tick();
        settle();
        expect(service.getAppliedCoupon()).toBeNull();
        expect(toast.warning).toHaveBeenCalledOnceWith(message, 'Se quitó el código DIEZ');
        expect(toast.error).not.toHaveBeenCalled();
        expect(service.couponBlocksCharge()).toBeFalse();
      });
    }
  });

  it('un cupón de valor fijo nunca descuenta más que lo que dejan las promociones', () => {
    setItems([line(1, 6000)]);
    validateCoupon.and.returnValue(of({ data: {
      valid: true, coupon_id: 9, code: 'FIJO', discount_type: 'FIXED_AMOUNT', discount_value: 10000, discount_amount: 10000,
    } }));
    service.applyCode('fijo').subscribe();
    expect(summary().total).toBe(0);
  });

  it('V13: el error llega listo para el cajero, en español', () => {
    setItems([line(1, 6000)]);
    const messageFor = (response: Observable<any>) => {
      validateCoupon.and.returnValue(response);
      let message = '';
      service.applyCode('x').subscribe({ error: (e: Error) => (message = e.message) });
      return message;
    };
    const offline = messageFor(throwError(() => new HttpErrorResponse({ status: 0 })));
    expect(offline).toContain('Revisa tu conexión');
    for (const status of [400, 500]) {
      const failure = messageFor(rejection('SYS_VALIDATION_001', status));
      expect(failure).toContain('El sistema no pudo calcular');
      expect(failure).not.toContain('conexión');
    }
    for (const code of ['CPN_EXPIRED_001', 'CPN_FIND_001', 'CPN_LIMIT_001']) {
      const message = messageFor(rejection(code));
      expect(message).toBeTruthy();
      expect(message).not.toMatch(/coupon|Http failure|^x$/i);
    }
    expect(service.getAppliedCoupon()).toBeNull();
  });

  describe('orden guardada', () => {
    const order = {
      id: 500, order_number: 'ORD-500', subtotal_amount: 10000, discount_amount: 1000, tax_amount: 0,
      users: { id: 99, first_name: 'Ana' }, order_promotions: [],
      coupon_uses: [{ coupon_id: 9, discount_applied: 1000, coupon: { id: 9, code: 'DIEZ', discount_type: 'PERCENTAGE', discount_value: 10 } }],
      order_items: [{
        id: 1, product_id: 1, product_name: 'P1', quantity: 1, unit_price: 10000, final_unit_price: 10000,
        total_price: 10000, tax_amount_item: 0,
        products: { id: '1', name: 'P1', sku: 'S', price: 10000, final_price: 10000 },
      }],
    };
    beforeEach(() => {
      service.loadFromOrder(order).subscribe();
      TestBed.tick();
      settle();
    });

    it('abre con el descuento del cupón y sin volver a preguntar', () => {
      expect(service.getCurrentState().appliedCoupon?.code).toBe('DIEZ');
      expect(summary().total).toBe(9000);
      expect(validateCoupon).not.toHaveBeenCalled();
    });

    it('con un producto por medida (500 g a $20.000 el kilo) abre y recalcula sobre $10.000', () => {
      service.loadFromOrder({
        ...order,
        order_items: [{
          ...order.order_items[0], quantity: 500, unit_price: 20000, final_unit_price: 20000,
          price_unit_quantity: 1000,
        }],
      }).subscribe();
      TestBed.tick();
      const [item] = service.getCurrentState().items;
      expect(item.totalPrice).toBe(10000);
      expect(service.getCurrentState().appliedDiscounts[0].amount).toBe(1000);
      expect(summary().total).toBe(9000);
      setItems([{ ...item, quantity: 1000, totalPrice: 20000 }], { hasUnsavedChanges: true });
      settle();
      expect(lastRequest().cart_subtotal).toBe(20000);
      expect(summary().total).toBe(18000);
    });

    it('al cambiarla pregunta diciendo cuál orden es, y al guardar queda el valor del servidor', () => {
      const [item] = service.getCurrentState().items;
      setItems([{ ...item, quantity: 2, totalPrice: 20000 }], { hasUnsavedChanges: true });
      settle();
      expect(lastRequest().order_id).toBe(500);
      expect(summary().total).toBe(18000);
      service.markSaved({ subtotal_amount: 20000, discount_amount: 2000.01, tax_amount: 0 });
      expect(summary().total).toBe(17999.99);
      expect(service.couponChecking()).toBeFalse();
    });

    it('QUI-1435: los datos del mismo cliente no dejan cambios sin guardar; otro cliente sí', () => {
      service.setCustomer({ id: 99, first_name: 'Ana María', last_name: 'R', email: '' } as any).subscribe();
      expect(service.getCurrentState().customer?.first_name).toBe('Ana María');
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
      service.setCustomer({ id: 7, first_name: 'Eva', last_name: 'G', email: '' } as any).subscribe();
      expect(service.getCurrentState().hasUnsavedChanges).toBeTrue();
    });

    it('QUI-1435: si el servidor guardó otro total, al actualizar se muestra el guardado', () => {
      const plain = { ...order, discount_amount: 0, coupon_uses: [] };
      service.loadFromOrder({ ...plain, grand_total: 10000 }).subscribe();
      const [item] = service.getCurrentState().items;
      setItems([{ ...item, quantity: 2, totalPrice: 20000 }], { hasUnsavedChanges: true });
      service.markSaved({
        ...plain, subtotal_amount: 15000, grand_total: 15000,
        order_items: [{ ...order.order_items[0], quantity: 1, unit_price: 15000, final_unit_price: 15000, total_price: 15000 }],
      });
      expect(summary().total).toBe(15000);
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
    });

    it('QUI-1435: si al cobrar el total no coincide, recarga la que cambió otra persona o pide actualizar la propia', () => {
      const mine = { ...order, grand_total: 9000 };
      expect(service.syncWithSavedOrder({ ...mine, id: 501 })).toBeFalse();
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();

      expect(service.syncWithSavedOrder(mine)).toBeFalse();
      expect(service.getCurrentState().hasUnsavedChanges).toBeTrue();

      expect(service.syncWithSavedOrder({
        ...mine, subtotal_amount: 20000, discount_amount: 2000, grand_total: 18000,
        order_items: [{ ...order.order_items[0], quantity: 2, total_price: 20000 }],
      })).toBeTrue();
      expect(service.getCurrentState().items[0].quantity).toBe(2);
      expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
    });

    for (const [label, tax] of [['de la línea', 3800], ['de un kilo', 1900]] as const) {
      it(`2 kg con IVA: el impuesto informativo es el mismo si se guardó el ${label}`, () => {
        service.loadFromOrder({
          ...order, coupon_uses: [], subtotal_amount: 20000, discount_amount: 0, tax_amount: 3800,
          order_items: [{
            ...order.order_items[0], unit_price: 10000, final_unit_price: 11900, total_price: 23800,
            tax_amount_item: tax, weight: '2', weight_unit: 'kg',
          }],
        }).subscribe();
        expect(service.getCurrentState().items[0].taxAmount).toBe(3800);
        expect(summary().total).toBe(23800);
      });
    }

    it('m1: repetir la misma edición tras volver a abrirla la calcula otra vez', () => {
      const edit = () => {
        const [item] = service.getCurrentState().items;
        setItems([{ ...item, quantity: 2, totalPrice: 20000 }], { hasUnsavedChanges: true });
        settle();
      };
      edit();
      expect(summary().total).toBe(18000);
      service.loadFromOrder(order).subscribe();
      TestBed.tick();
      expect(summary().total).toBe(9000);
      edit();
      expect(summary().total).toBe(18000);
      expect(validateCoupon).toHaveBeenCalledTimes(2);
    });

    describe('M1: agregar, quitar y cambiar el precio guardan las líneas al instante', () => {
      const catalog = (id: number): any => ({
        id: String(id), name: `P${id}`, sku: `S${id}`, price: 10000, final_price: 10000, stock: 50,
        track_inventory: false, isActive: true, has_variants: false, product_variants: [],
        tax_assignments: [], product_type: 'physical', allow_pos_price_override: true,
      });
      const add = () => service.addToCart({ product: catalog(2), quantity: 1 } as any).subscribe();
      const removeLine = (id: number) =>
        service.removeFromCart(
          service.getCurrentState().items.find((item) => Number(item.product.id) === id)!.id,
        ).subscribe();
      const then = () => {
        TestBed.tick();
        settle();
      };

      beforeEach(() => {
        // El servidor: cambia las líneas, deja el descuento en 0 y conserva el cupón.
        let rows: any[] = [];
        posApi.updateOrderItems.and.callFake((_id: number, items: any[]) => {
          rows = items.map((item, index) => {
            const price = Number(item.final_unit_price ?? item.unit_price);
            return {
              id: 100 + index, product_id: item.product_id, product_name: `P${item.product_id}`,
              quantity: item.quantity, unit_price: price, final_unit_price: price,
              total_price: price * item.quantity, tax_amount_item: 0, products: catalog(item.product_id),
            };
          });
          return of({ id: 500 });
        });
        posApi.getOrderById.and.callFake(() => of({ data: {
          ...order, discount_amount: 0, order_items: rows,
          subtotal_amount: rows.reduce((total, row) => total + row.total_price, 0),
        } }));
      });

      it('agregar conserva el cupón, no deja cobrar mientras recalcula y pide lo que se registra', () => {
        add();
        TestBed.tick();
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
        expect(service.couponBlocksCharge()).toBeTrue();
        settle();
        expect(summary().total).toBe(18000);
        expect(lastRequest().order_id).toBe(500);
        service.markSaved({ subtotal_amount: 20000, discount_amount: 2000, tax_amount: 0 });
        TestBed.tick();
        expect(summary().total).toBe(18000);
        expect(service.couponBlocksCharge()).toBeFalse();
      });

      it('quitar un producto recalcula el cupón', () => {
        add();
        then();
        removeLine(2);
        then();
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(2);
        expect(summary().total).toBe(9000);
      });

      it('cambiar un precio recalcula el cupón', () => {
        const [item] = service.getCurrentState().items;
        service.updateCartItemPrice({ itemId: item.id, finalPrice: 5000, reason: 'Convenio' }).subscribe();
        then();
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
        expect(summary().total).toBe(4500);
      });

      it('si deja de cumplir, se quita con aviso', () => {
        add();
        then();
        validateCoupon.and.returnValue(rejection('CPN_MIN_001'));
        removeLine(2);
        then();
        expect(service.getAppliedCoupon()).toBeNull();
        expect(summary().total).toBe(10000);
        expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.any(String), 'Se quitó el código DIEZ');
      });

      it('un cupón puesto y todavía sin guardar no se pierde', () => {
        service.loadFromOrder({ ...order, discount_amount: 0, coupon_uses: [] }).subscribe();
        TestBed.tick();
        expect(service.getAppliedCoupon()).toBeNull();
        applyTen();
        posApi.getOrderById.and.callFake(() => of({ data: {
          ...order, coupon_uses: [], discount_amount: 0, subtotal_amount: 20000,
          order_items: [1, 2].map((id) => ({
            ...order.order_items[0], id: 100 + id, product_id: id, products: catalog(id),
          })),
        } }));
        add();
        then();
        expect(service.getAppliedCoupon()?.coupon_code).toBe('DIEZ');
        expect(summary().total).toBe(18000);
      });

      it('un cupón que el cajero quitó no vuelve', () => {
        service.removeCoupon().subscribe();
        add();
        then();
        expect(service.getAppliedCoupon()).toBeNull();
        expect(service.getCurrentState().hasUnsavedChanges).toBeTrue();
        expect(summary().total).toBe(20000);
      });

      it('sin cupón, la orden sigue guardada', () => {
        const plain = { ...order, discount_amount: 0, coupon_uses: [] };
        service.loadFromOrder(plain).subscribe();
        posApi.getOrderById.and.returnValue(of({ data: plain }));
        add();
        then();
        expect(service.getCurrentState().hasUnsavedChanges).toBeFalsy();
        expect(validateCoupon).not.toHaveBeenCalled();
      });
    });

    describe('con código de promoción', () => {
      // Jabón de $11.900 con IVA, 10 % con MARTES10: guardado en $10.710.
      const soap = (id: number, quantity: number): any => ({
        id, product_id: id, product_name: `P${id}`, quantity, unit_price: 10000, final_unit_price: 11900,
        total_price: 10000 * quantity, tax_amount_item: 1710, discount_amount: 1000,
        products: {
          id: String(id), name: `P${id}`, sku: `S${id}`, price: 10000, final_price: 11900, stock: 50,
          track_inventory: false, isActive: true, has_variants: false, product_variants: [],
          product_type: 'physical',
          tax_assignments: [{ tax_categories: { tax_rates: [{ rate: 0.19 }] } }],
        },
      });
      const promotions = {
        id: 7, name: 'Martes', code: 'MARTES10', type: 'percentage', scope: 'order', value: '10', is_auto_apply: false,
      };
      const withCode = {
        ...order, coupon_uses: [], coupon_id: null, coupon_code: 'MARTES10',
        subtotal_amount: 10000, discount_amount: 1000, tax_amount: 1710,
        order_promotions: [{ id: 1, promotion_id: 7, discount_amount: '1190', promotions }],
        order_items: [soap(1, 1)],
      };
      const open = (saved: any) => {
        service.loadFromOrder(saved).subscribe();
        TestBed.tick();
        settle();
      };
      const setQuantity = (quantity: number) => {
        const [item] = service.getCurrentState().items;
        setItems([{ ...item, quantity, totalPrice: 11900 * quantity, taxAmount: 1900 * quantity }], { hasUnsavedChanges: true });
        settle();
      };

      beforeEach(() => {
        validateCoupon.and.callFake((request: any) => of({ data: {
          valid: true, kind: 'promotion', promotion_id: 7, name: 'Martes', code: request.code,
          discount_type: 'PERCENTAGE', discount_value: 10,
          discount_amount: request.items.reduce((sum: number, i: any) => sum + i.line_total, 0) / 10,
        } }));
        open(withCode);
      });

      it('abre en $10.710 con el código puesto, una sola vez', () => {
        expect(summary().total).toBe(10710);
        expect(service.getCurrentState().appliedDiscounts.length).toBe(1);
        expect(service.getAppliedCoupon()?.coupon_code).toBe('MARTES10');
        expect(service.getAppliedPromotionIds()).toEqual([]);
        expect(validateCoupon).not.toHaveBeenCalled();
      });

      it('subir la cantidad a 2 muestra $21.420, lo que registra el servidor', () => {
        setQuantity(2);
        expect(lastRequest()).toEqual(jasmine.objectContaining({ code: 'MARTES10', order_id: 500 }));
        expect(summary().total).toBe(21420);
        expect(service.getCurrentState().appliedDiscounts.length).toBe(1);
      });

      it('agregar un producto muestra $21.420', () => {
        posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
        posApi.getOrderById.and.returnValue(of({ data: {
          ...withCode, subtotal_amount: 20000, discount_amount: 0, tax_amount: 3800,
          order_items: [soap(1, 1), soap(2, 1)],
        } }));
        service.addToCart({ product: soap(2, 1).products, quantity: 1 } as any).subscribe();
        TestBed.tick();
        settle();
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
        expect(summary().total).toBe(21420);
        expect(service.getCurrentState().appliedDiscounts.length).toBe(1);
      });

      it('editada antes (la orden ya no trae el código) también se recalcula', () => {
        open({ ...withCode, coupon_code: null });
        expect(service.getAppliedCoupon()?.coupon_code).toBe('MARTES10');
        setQuantity(2);
        expect(summary().total).toBe(21420);
      });

      it('una promoción automática con código sigue siendo automática', () => {
        open({
          ...withCode, coupon_code: null,
          order_promotions: [{ ...withCode.order_promotions[0], promotions: { ...promotions, is_auto_apply: true } }],
        });
        expect(service.getAppliedCoupon()).toBeNull();
        expect(service.getAppliedPromotionIds()).toEqual([7]);
        expect(summary().total).toBe(10710);
      });

      it('escribir el código de una promoción ya guardada no la descuenta dos veces', () => {
        open({
          ...withCode, coupon_code: null,
          order_promotions: [{ ...withCode.order_promotions[0], promotions: { ...promotions, is_auto_apply: undefined } }],
        });
        expect(service.getAppliedCoupon()).toBeNull();
        service.applyCode('martes10').subscribe();
        expect(summary().total).toBe(10710);
      });

      it('quitar el código quita su descuento', () => {
        service.removeCoupon().subscribe();
        expect(summary().total).toBe(11900);
      });

      it('sin cambios, una automática vigente no se suma al abrirla', () => {
        service.applyPromotions([{
          id: 5, name: 'Otra', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
          type: 'percentage', value: 5, scope: 'order',
        }]).subscribe();
        expect(summary().total).toBe(10710);
      });
    });

    for (const [weight, total] of [[0.5, 9000], [2, 36000]]) {
      it(`con ${weight} kg a $20.000/kg abre en lo guardado y conserva el peso al agregar`, () => {
        const gross = 20000 * weight;
        service.loadFromOrder({
          ...order, subtotal_amount: gross, discount_amount: gross / 10,
          order_items: [{
            ...order.order_items[0], unit_price: 20000, final_unit_price: 20000, total_price: gross,
            weight: String(weight), weight_unit: 'kg',
          }],
        }).subscribe();
        TestBed.tick();
        const { items, appliedDiscounts } = service.getCurrentState();
        expect(items[0]).toEqual(jasmine.objectContaining({
          is_weight_product: true, weight, weight_unit: 'kg', quantity: 1, totalPrice: gross,
        }));
        expect(appliedDiscounts[0].amount).toBe(gross / 10);
        expect(summary().total).toBe(total);
        const [sent] = (service as any).serializeItemsForAdoptedOrder(items);
        expect(sent).toEqual(jasmine.objectContaining({ quantity: 1, weight, weight_unit: 'kg', total_price: gross }));
      });
    }

    it('al guardar agrega el descuento del cupón si la pantalla no lo tenía', () => {
      service.loadFromOrder({ ...order, discount_amount: 0 }).subscribe();
      expect(summary().total).toBe(10000);
      service.markSaved({ subtotal_amount: 10000, discount_amount: 1000, tax_amount: 0 });
      expect(summary().total).toBe(9000);
    });
  });
});

describe('keepStationOfBookings (QUI-1089)', () => {
  const line = (id: string, booking: any) => ({ id, booking }) as any;
  const state = (items: any[]) => ({ items }) as any;

  it('la reserva que acaba de crear el PUT conserva su estación (sin booking_id previo)', () => {
    const fresh = state([
      line('a', { booking_id: 51, date: '2030-01-10', start_time: '10:00', end_time: '11:00' }),
      line('b', { booking_id: 52, date: '2030-01-10', start_time: '12:00', end_time: '13:00' }),
    ]);
    const result = keepStationOfBookings(fresh, [
      { station_id: 7, station_name: 'Bahía 1', date: '2030-01-10', start_time: '12:00', end_time: '13:00' },
    ]);
    expect(result.items[0].booking?.station_id).toBeUndefined();
    expect(result.items[1].booking).toEqual(
      jasmine.objectContaining({ booking_id: 52, station_id: 7, station_name: 'Bahía 1' }),
    );
  });

  it('una reserva guardada sigue emparejándose por booking_id', () => {
    const fresh = state([line('a', { booking_id: 51, date: '2030-01-10', start_time: '10:00', end_time: '11:00' })]);
    const result = keepStationOfBookings(fresh, [{ booking_id: 51, station_id: 3 }]);
    expect(result.items[0].booking?.station_id).toBe(3);
  });
});

/**
 * QUI-1090 (P1-4): «Alquiler sala · 3 h» (per_hour, 180 min, base 50.000/h,
 * IVA 19 %). El carrito debe cuadrar subtotal 150.000, IVA 28.500 y total
 * 178.500, con o sin `final_price`, con tarifa de cliente y con override manual.
 */
describe('PosCartService — servicio por hora (QUI-1090 P1-4)', () => {
  let service: PosCartService;

  const iva19 = [
    {
      product_id: 9001,
      tax_category_id: 1,
      is_inclusive: false,
      tax_categories: {
        id: 1,
        name: 'IVA',
        is_inclusive: false,
        tax_rates: [{ id: 1, rate: '0.19', is_inclusive: false }],
      },
    },
  ];

  const salaProduct = (over: Record<string, unknown> = {}) =>
    ({
      id: 9001,
      name: 'Alquiler sala · 3 h',
      sku: 'SALA-3H',
      price: 50000,
      final_price: 178500,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      has_multiple_price_tiers: false,
      enabled_price_tier_ids: [],
      product_variants: [],
      product_type: 'service',
      service_pricing_type: 'per_hour',
      service_duration_minutes: 180,
      tax_assignments: iva19,
      ...over,
    }) as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService,
        { provide: PosProductService, useValue: { getProductById: () => of(null) } },
        { provide: PosApiService, useValue: {} },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('con final_price del servidor: subtotal 150.000, IVA 28.500, total 178.500', (done) => {
    service.addToCart({ product: salaProduct(), quantity: 1 }).subscribe((state) => {
      expect(state.items[0].unitPrice).toBe(150000);
      expect(state.summary.subtotal).toBe(150000);
      expect(state.summary.taxAmount).toBe(28500);
      expect(state.summary.total).toBe(178500);
      done();
    });
  });

  it('sin final_price: el respaldo local da los mismos 150.000 / 28.500 / 178.500', (done) => {
    service
      .addToCart({ product: salaProduct({ final_price: undefined }), quantity: 1 })
      .subscribe((state) => {
        expect(state.summary.subtotal).toBe(150000);
        expect(state.summary.taxAmount).toBe(28500);
        expect(state.summary.total).toBe(178500);
        done();
      });
  });

  it('con tarifa de cliente (10 % de descuento): 135.000 neto, IVA 25.650, total 160.650', (done) => {
    const tier = { id: 501, name: 'Cliente', discount_percentage: 10 } as any;
    const product = salaProduct({
      has_multiple_price_tiers: true,
      enabled_price_tier_ids: [501],
    });
    service.addToCart({ product, quantity: 1 }).subscribe((added) => {
      service.applyTierToCartItem(added.items[0].id, tier, []).subscribe((state) => {
        expect(state.items[0].unitPrice).toBe(135000);
        expect(state.items[0].finalPrice).toBe(160650);
        expect(state.summary.subtotal).toBe(135000);
        expect(state.summary.taxAmount).toBe(25650);
        expect(state.summary.total).toBe(160650);
        done();
      });
    });
  });

  it('el override manual del cajero gana y no se multiplica por las horas', (done) => {
    service.addToCart({ product: salaProduct(), quantity: 1 }).subscribe((added) => {
      service
        .updateCartItemPrice({ itemId: added.items[0].id, finalPrice: 119000 } as any)
        .subscribe((state) => {
          expect(state.items[0].finalPrice).toBe(119000);
          expect(state.summary.total).toBe(119000);
          expect(state.summary.subtotal).toBe(100000);
          expect(state.summary.taxAmount).toBe(19000);
          done();
        });
    });
  });
});

describe('PosCartService — QUI-1158 precio editado en paquete/plan y orden adoptada', () => {
  let service: PosCartService;
  let updateOrderItemsSpy: jasmine.Spy;
  let getOrderByIdSpy: jasmine.Spy;
  let getProductByIdSpy: jasmine.Spy;

  const formatMoney = (v: number) => `$${Math.round(v).toLocaleString('es-CO')}`;

  const planProduct = () =>
    ({
      id: '79',
      name: 'Expedición Cabo de la Vela',
      sku: 'PLAN-79',
      price: 850000,
      final_price: 850000,
      stock: 0,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [],
      product_type: 'service',
      service_pricing_type: 'package',
      requires_booking: true,
      allow_pos_price_override: true,
    }) as any;

  beforeEach(() => {
    updateOrderItemsSpy = jasmine.createSpy('updateOrderItems').and.returnValue(of({ data: { id: 901 } }));
    getOrderByIdSpy = jasmine.createSpy('getOrderById').and.returnValue(
      of({
        data: {
          id: 901,
          order_number: 'ORD-901',
          state: 'created',
          subtotal_amount: 2800000,
          tax_amount: 0,
          discount_amount: 0,
          grand_total: 2800000,
          order_items: [
            {
              id: 501,
              product_id: 79,
              product_name: 'Expedición Cabo de la Vela (4 personas × $700.000)',
              quantity: 1,
              unit_price: 2800000,
              final_unit_price: 2800000,
              total_price: 2800000,
              catalog_final_price: 3400000,
              is_price_overridden: true,
              price_override_reason: 'Convenio',
            },
          ],
        },
      }),
    );

    getProductByIdSpy = jasmine
      .createSpy('getProductById')
      .and.callFake(() => of(planProduct()));

    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService,
        { provide: PosProductService, useValue: { getProductById: getProductByIdSpy } },
        {
          provide: PosApiService,
          useValue: {
            updateOrderItems: updateOrderItemsSpy,
            getOrderById: getOrderByIdSpy,
          },
        },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: { format: formatMoney } },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('al editar el precio de un paquete per_person agendado actualiza el nombre con la tarifa por persona editada', (done) => {
    service
      .addToCart({
        product: planProduct(),
        quantity: 1,
        booking: {
          date: '2030-03-10',
          pax_adults: 4,
          pax_children: 0,
          plan_price_mode: 'per_person',
          quoted_price: 3400000,
          quoted_unit_price: 850000,
          quoted_total_pax: 4,
        } as any,
      })
      .subscribe((added) => {
        expect(added.items[0].finalPrice).toBe(3400000);
        expect(added.items[0].product.name).toContain('4 personas ×');

        service
          .updateCartItemPrice({
            itemId: added.items[0].id,
            finalPrice: 2800000,
            reason: 'Convenio',
          })
          .subscribe((edited) => {
            expect(edited.items[0].finalPrice).toBe(2800000);
            expect(edited.items[0].isPriceOverridden).toBe(true);
            expect(edited.items[0].priceOverrideReason).toBe('Convenio');
            expect(edited.items[0].product.name).toBe(
              `Expedición Cabo de la Vela (4 personas × ${formatMoney(700000)})`,
            );
            done();
          });
      });
  });

  it('en orden adoptada (linkedOrderId != null), updateCartItemPrice persiste vía PUT /orders/:id/items con is_price_overridden', (done) => {
    service
      .loadFromOrder({
        id: 901,
        order_number: 'ORD-901',
        state: 'created',
        subtotal_amount: 3400000,
        tax_amount: 0,
        discount_amount: 0,
        grand_total: 3400000,
        order_items: [
          {
            id: 501,
            product_id: 79,
            product_name: 'Expedición Cabo de la Vela (4 personas × $850.000)',
            quantity: 1,
            unit_price: 3400000,
            final_unit_price: 3400000,
            total_price: 3400000,
          },
        ],
      })
      .subscribe((adopted) => {
        service
          .updateCartItemPrice({
            itemId: adopted.items[0].id,
            finalPrice: 2800000,
            reason: 'Convenio',
          })
          .subscribe((updated) => {
            expect(updateOrderItemsSpy).toHaveBeenCalledTimes(1);
            const [orderId, payload] = updateOrderItemsSpy.calls.mostRecent().args;
            expect(orderId).toBe(901);
            expect(payload[0]).toEqual(
              jasmine.objectContaining({
                final_unit_price: 2800000,
                is_price_overridden: true,
                price_override_reason: 'Convenio',
                catalog_final_price: 3400000,
              }),
            );
            expect(updated.items[0].finalPrice).toBe(2800000);
            done();
          });
      });
  });

  it('QUI-1224 T37.2: en orden adoptada (mesa), agregar otra unidad de una línea con precio editado conserva ese precio', (done) => {
    const dishProduct = {
      id: '88',
      name: 'Bandeja Paisa',
      sku: 'DISH-88',
      price: 25000,
      final_price: 25000,
      stock: 50,
      track_inventory: false,
      isActive: true,
      has_variants: false,
      product_variants: [],
      tax_assignments: [],
      product_type: 'physical',
      requires_booking: false,
      allow_pos_price_override: false,
    } as any;

    getProductByIdSpy.and.returnValue(of(dishProduct));

    getOrderByIdSpy.and.returnValue(
      of({
        data: {
          id: 902,
          order_number: 'ORD-902',
          state: 'draft',
          subtotal_amount: 50000,
          tax_amount: 0,
          discount_amount: 0,
          grand_total: 50000,
          order_items: [
            {
              id: 502,
              product_id: 88,
              product_name: 'Bandeja Paisa',
              quantity: 2,
              unit_price: 25000,
              final_unit_price: 25000,
              total_price: 50000,
              is_price_overridden: false,
            },
          ],
        },
      }),
    );

    service
      .loadFromOrder({
        id: 902,
        order_number: 'ORD-902',
        state: 'draft',
        subtotal_amount: 15000,
        tax_amount: 0,
        discount_amount: 0,
        grand_total: 15000,
        order_items: [
          {
            id: 502,
            product_id: 88,
            product_name: 'Bandeja Paisa',
            quantity: 1,
            unit_price: 15000,
            final_unit_price: 15000,
            total_price: 15000,
            catalog_final_price: 25000,
            is_price_overridden: true,
            price_override_reason: 'Cortesía supervisor',
          },
        ],
      })
      .subscribe((adopted) => {
        expect(adopted.items[0].isPriceOverridden).toBe(true);

        service
          .addToCart({
            product: dishProduct,
            quantity: 1,
          })
          .subscribe(() => {
            expect(updateOrderItemsSpy).toHaveBeenCalledTimes(1);
            const [orderId, payload] = updateOrderItemsSpy.calls.mostRecent().args;
            expect(orderId).toBe(902);
            expect(payload.length).toBe(1);
            expect(payload[0].quantity).toBe(2);
            expect(payload[0].final_unit_price).toBe(15000);
            expect(payload[0].is_price_overridden).toBeTrue();
            expect(payload[0].price_override_reason).toBe('Cortesía supervisor');
            expect(payload[0].catalog_final_price).toBe(25000);
            done();
          });
      });
  });
});

/**
 * QUI-1224 — recorrido completo de una orden guardada con una caja: guardar,
 * abrir, «Modificar», agregar y total. El servidor simulado responde como el
 * real: identificadores de la fila en número, decimales como texto, y la caja
 * solo se conserva si la línea que recibe trae su presentación.
 */
describe('PosCartService — orden guardada con cajas y unidades sueltas (QUI-1224)', () => {
  let service: PosCartService;
  let rows: any[];
  let sent: any[];
  let permissions: string[];
  let activeTiers: any[];
  let stock: number;
  /** Lo que responde el catálogo al leer el producto de la orden. */
  let catalog: any;
  let overrides$: Observable<any>;
  /** Lo que la orden dice de la lista de cada línea; ausente en servidores viejos. */
  let savedTier: { is_active: boolean } | undefined;

  const TIER_PERMISSION = 'store:products:apply_pricing_tier';
  const READ_PERMISSION = 'store:price-tiers:read';
  const boxTier = {
    id: 5,
    name: 'Six-pack',
    discount_percentage: 0,
    is_package_unit: true,
    units_per_package: 6,
  } as any;
  const wholesaleTier = {
    id: 6,
    name: 'Mayorista',
    discount_percentage: 10,
    is_package_unit: false,
  } as any;
  /** El catálogo del POS entrega el id del producto como texto. */
  const catalogProduct = () =>
    ({
      id: '8001',
      name: 'Cerveza',
      sku: 'CER-01',
      price: 6000,
      final_price: 6000,
      stock,
      track_inventory: true,
      isActive: true,
      has_variants: false,
      has_multiple_price_tiers: true,
      enabled_price_tier_ids: [5, 6],
      product_variants: [],
      tax_assignments: [],
    }) as any;

  const persist = (lines: any[]): void => {
    rows = lines.map((line, index) => {
      const tierId = line.applied_price_tier_id ?? null;
      return {
        id: 500 + index,
        product_id: Number(line.product_id),
        product_variant_id: null,
        product_name: 'Cerveza',
        item_type: 'physical',
        quantity: line.quantity,
        unit_price: String(line.unit_price),
        final_unit_price: String(line.final_unit_price),
        total_price: String(line.unit_price * line.quantity),
        tax_amount_item: '0',
        catalog_final_price:
          line.catalog_final_price != null ? String(line.catalog_final_price) : null,
        is_price_overridden: line.is_price_overridden === true,
        applied_price_tier_id: tierId,
        ...(tierId && savedTier ? { applied_price_tier: savedTier } : {}),
        applied_price_tier_name_snapshot: tierId === 6 ? 'Mayorista' : tierId ? 'Six-pack' : null,
        stock_units_consumed: tierId === 5 ? String(line.quantity * 6) : null,
        products: {
          id: Number(line.product_id),
          name: 'Cerveza',
          sku: 'CER-01',
          base_price: '6000',
          stock_quantity: stock,
          track_inventory: true,
          has_multiple_price_tiers: true,
          product_price_tier_assignments: [{ price_tier_id: 5 }, { price_tier_id: 6 }],
          product_variants: [],
        },
      };
    });
  };
  const order = () => ({
    id: 950,
    order_number: 'ORD-950',
    state: 'draft',
    discount_amount: '0',
    order_items: rows,
  });

  const add = (extra: Record<string, unknown> = {}) =>
    firstValueFrom(
      service.addToCart({ product: catalogProduct(), quantity: 1, ...extra } as any),
    );
  const box = { scannedPriceTierId: 5 };
  const lines = (state: any) => state.items.map((item: any) => [item.quantity, item.finalPrice]);

  /** Vende una caja, la guarda y abre la orden para modificarla. */
  const saveAndOpen = async (typedPrice?: number) => {
    let state = await add(box);
    if (typedPrice != null) {
      state = await firstValueFrom(
        service.updateCartItemPrice({ itemId: state.items[0].id, finalPrice: typedPrice }),
      );
    }
    persist(
      state.items.map((item) => ({
        product_id: item.product.id,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        final_unit_price: item.finalPrice,
        catalog_final_price: item.originalFinalPrice,
        is_price_overridden: item.isPriceOverridden,
        applied_price_tier_id: item.applied_price_tier_id,
      })),
    );
    await firstValueFrom(service.clearCart());
    return firstValueFrom(service.loadFromOrder(order()));
  };

  beforeEach(() => {
    rows = [];
    sent = [];
    savedTier = undefined;
    permissions = [TIER_PERMISSION, READ_PERMISSION];
    activeTiers = [boxTier, wholesaleTier];
    stock = 100;
    catalog = catalogProduct();
    overrides$ = of([
      { variant_id: null, price_tier_id: 5, override_price: 30000, override_units_per_package: null },
    ]);
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        PriceResolverService,
        { provide: PosProductService, useValue: { getProductById: () => of(null), getCatalogProductById: () => of(catalog) } },
        {
          provide: PosApiService,
          useValue: {
            updateOrderItems: (_id: number, items: any[]) => {
              sent = items;
              persist(items);
              return of({ data: { id: 950 } });
            },
            getOrderById: () => of({ data: order() }),
          },
        },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          },
        },
        {
          provide: PriceTierCacheService,
          useValue: {
            getActiveTiers: () => of(activeTiers),
            invalidate: () => undefined,
            getProductOverrides: () => overrides$,
            readProductOverrides: () => overrides$,
          },
        },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: {
            userStore: () => ({ id: 1 }),
            hasPermission: (name: string) => permissions.includes(name),
            isOwner: () => false,
            hasAnyRole: () => false,
          },
        },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  it('caja con precio escrito + unidad suelta: $34.000, y la segunda suelta suma a la suelta', async () => {
    const opened = await saveAndOpen(28000);
    expect(lines(opened)).toEqual([[1, 28000]]);

    const state = await add();
    expect(lines(state)).toEqual([[1, 6000], [1, 28000]]);
    expect(state.summary.total).toBe(34000);
    expect(state.items[1].isPriceOverridden).toBeTrue();

    const again = await add();
    expect(lines(again)).toEqual([[2, 6000], [1, 28000]]);
    expect(again.summary.total).toBe(40000);
  });

  it('caja sin precio escrito + unidad suelta: $36.000, y la segunda suelta suma a la suelta', async () => {
    await saveAndOpen();
    const state = await add();
    expect(lines(state)).toEqual([[1, 6000], [1, 30000]]);
    expect(state.summary.total).toBe(36000);

    const again = await add();
    expect(lines(again)).toEqual([[2, 6000], [1, 30000]]);
    expect(again.summary.total).toBe(42000);
  });

  it('la orden abierta recuerda la caja y la devuelve al servidor', async () => {
    const opened = await saveAndOpen(28000);
    expect(opened.items[0]).toEqual(
      jasmine.objectContaining({
        applied_price_tier_id: 5,
        applied_price_tier_name: 'Six-pack',
        is_package_unit: true,
        units_per_package: 6,
      }),
    );
    await add();
    expect(sent.map((line) => line.applied_price_tier_id ?? null)).toEqual([null, 5]);
    expect(rows.map((row) => row.stock_units_consumed)).toEqual([null, '6']);
  });

  it('leer otra caja en la orden guardada suma a la caja: $60.000', async () => {
    await saveAndOpen();
    const state = await add(box);
    expect(lines(state)).toEqual([[2, 30000]]);
    expect(state.summary.total).toBe(60000);
  });

  it('sin permiso para aplicar listas no la envía, y el total sigue bien', async () => {
    await saveAndOpen(28000);
    permissions = [];
    await firstValueFrom(service.loadFromOrder(order()));
    expect((await add()).summary.total).toBe(34000);
    // El servidor ya no guarda la caja en esta orden: aun así no se mezclan.
    const again = await add();
    expect(sent.every((line) => line.applied_price_tier_id == null)).toBeTrue();
    expect(lines(again)).toEqual([[2, 6000], [1, 28000]]);
    expect(again.summary.total).toBe(40000);
  });

  it('una presentación desactivada después de guardar no se envía: el servidor la rechazaría', async () => {
    await saveAndOpen();
    activeTiers = [];
    await firstValueFrom(service.loadFromOrder(order()));
    const state = await add();
    expect(sent.every((line) => line.applied_price_tier_id == null)).toBeTrue();
    expect(state.summary.total).toBe(36000);
  });

  it('las unidades de la caja ya guardada no bloquean agregar ni cambiar la cantidad', async () => {
    await saveAndOpen();
    // Quedan 3 después de apartar las 6 de la caja.
    stock = 3;
    persist([{ ...rows[0], unit_price: 30000, final_unit_price: 30000 }]);
    const opened = await firstValueFrom(service.loadFromOrder(order()));
    await firstValueFrom(service.updateCartItem({ itemId: opened.items[0].id, quantity: 1 }));
    expect((await add()).summary.total).toBe(36000);
  });

  describe('leer una caja en una orden que aún no la tiene', () => {
    /** Orden guardada con una unidad suelta de $6.000. */
    const openWithLoose = async () => {
      persist([{ product_id: 8001, quantity: 1, unit_price: 6000, final_unit_price: 6000 }]);
      return firstValueFrom(service.loadFromOrder(order()));
    };

    it('entra como caja: $30.000 más la suelta, y aparta sus 6 unidades', async () => {
      await openWithLoose();
      const state = await add(box);
      expect(lines(state)).toEqual([[1, 30000], [1, 6000]]);
      expect(state.summary.total).toBe(36000);
      expect(sent.map((line) => line.applied_price_tier_id ?? null)).toEqual([5, null]);
      expect(rows.map((row) => row.stock_units_consumed)).toEqual(['6', null]);

      expect(lines(await add(box))).toEqual([[2, 30000], [1, 6000]]);
      expect(lines(await add())).toEqual([[2, 30000], [2, 6000]]);
    });

    it('si no se puede leer el precio de la caja, no agrega una suelta ni guarda nada', async () => {
      await openWithLoose();
      activeTiers = [];
      await expectAsync(add(box)).toBeRejected();
      expect(sent).toEqual([]);
      expect(lines(service.getCurrentState())).toEqual([[1, 6000]]);
      expect(service.loading()).toBeFalse();
    });

    it('si solo fallan los precios propios de la caja, no la guarda por la regla general ($36.000)', async () => {
      await openWithLoose();
      overrides$ = throwError(() => 'Error del servidor');
      await expectAsync(add(box)).toBeRejectedWithError(/No se pudo leer el precio/);
      expect(sent).toEqual([]);
      expect(lines(service.getCurrentState())).toEqual([[1, 6000]]);
      expect(service.loading()).toBeFalse();
    });

    it('sin permiso para las listas: entra la caja leída, con su código, y al recargar sigue siendo caja', async () => {
      permissions = [];
      activeTiers = [];
      overrides$ = throwError(() => '403');
      await openWithLoose();
      const product = {
        ...catalogProduct(),
        scanned_presentation: {
          barcode: '7700000000066',
          tier: boxTier,
          overrides: [{ price_tier_id: 5, variant_id: null, override_price: 30000, override_units_per_package: null }],
        },
      };
      savedTier = { is_active: true };
      const state = await add({ ...box, product });
      expect(lines(state)).toEqual([[1, 30000], [1, 6000]]);
      expect(sent[0]).toEqual(
        jasmine.objectContaining({ applied_price_tier_id: 5, scanned_barcode: '7700000000066', unit_price: 30000 }),
      );
      expect(sent[1].scanned_barcode).toBeUndefined();

      // Otra suelta reenvía la caja guardada como caja, no como una unidad.
      expect(lines(await add())).toEqual([[1, 30000], [2, 6000]]);
      expect(sent.map((line) => line.applied_price_tier_id ?? null)).toEqual([5, null]);
    });

    it('si la caja guardada fue desactivada, no se reenvía: el servidor la rechazaría', async () => {
      permissions = [];
      savedTier = { is_active: false };
      await saveAndOpen();
      await add();
      expect(sent.every((line) => line.applied_price_tier_id == null)).toBeTrue();
    });

    it('sin permiso para ver las listas, lo dice y no pide reintentar', async () => {
      permissions = [TIER_PERMISSION];
      await openWithLoose();
      await expectAsync(add(box)).toBeRejectedWithError(/No tienes permiso/);
      expect(sent).toEqual([]);
      expect(service.loading()).toBeFalse();
    });

    it('sin existencias para la caja, la rechaza y la orden queda igual', async () => {
      stock = 5;
      await openWithLoose();
      await expectAsync(add(box)).toBeRejectedWithError(/solo hay 5 unidades/);
      expect(sent).toEqual([]);
      expect(lines(service.getCurrentState())).toEqual([[1, 6000]]);
    });

    it('si el cajero pasa a otra venta mientras carga el precio, no guarda en la orden anterior', async () => {
      await openWithLoose();
      const late = new Subject<any>();
      overrides$ = late;
      const reading = add(box);
      await firstValueFrom(service.clearCartAfterCompletedSale());
      late.next([]);
      late.complete();
      await expectAsync(reading).toBeRejected();
      expect(sent).toEqual([]);
      expect(service.getCurrentState().items).toEqual([]);
    });
  });

  describe('orden guardada con la lista de precios del cliente', () => {
    /** Una unidad a precio de lista: $5.400 en vez de $6.000. */
    const openWithList = async () => {
      persist([
        { product_id: 8001, quantity: 1, unit_price: 5400, final_unit_price: 5400, applied_price_tier_id: 6 },
      ]);
      return firstValueFrom(service.loadFromOrder(order()));
    };

    it('agregar otra unidad conserva el precio de la lista: 2 × $5.400', async () => {
      const opened = await openWithList();
      expect(opened.items[0].applied_price_tier_id).toBe(6);
      expect(opened.items[0].applied_price_tier_name).toBe('Mayorista');

      const state = await add();
      expect(lines(state)).toEqual([[2, 5400]]);
      expect(state.summary.total).toBe(10800);
      expect(sent).toEqual([
        jasmine.objectContaining({ applied_price_tier_id: 6, unit_price: 5400, final_unit_price: 5400, total_price: 10800 }),
      ]);
      expect(lines(await add())).toEqual([[3, 5400]]);
    });

    it('la caja va aparte y ninguna de las dos pierde su lista', async () => {
      await openWithList();
      const state = await add(box);
      expect(lines(state)).toEqual([[1, 30000], [1, 5400]]);
      expect(sent.map((line) => line.applied_price_tier_id)).toEqual([5, 6]);
    });

    it('si esa lista ya no se puede aplicar, la línea guardada no cambia de precio', async () => {
      activeTiers = [boxTier];
      await openWithList();
      expect(lines(await add())).toEqual([[1, 6000], [1, 5400]]);
      expect(sent.every((line) => line.applied_price_tier_id == null)).toBeTrue();
      const again = await add();
      expect(lines(again)).toEqual([[2, 6000], [1, 5400]]);
      expect(again.summary.total).toBe(17400);
    });

    describe('restaurar el precio normal al cambiar o quitar el cliente', () => {
      const vat = (inclusive: boolean) => [
        { is_inclusive: inclusive, tax_categories: { tax_rates: [{ rate: '0.19' }] } },
      ];
      /** Dos unidades a precio de lista; se restauran todas. */
      const restore = async (row: Record<string, unknown> = {}) => {
        persist([
          { product_id: 8001, quantity: 2, unit_price: 5400, final_unit_price: 5400, applied_price_tier_id: 6 },
        ]);
        rows = rows.map((saved) => ({ ...saved, ...row }));
        const opened = await firstValueFrom(service.loadFromOrder(order()));
        expect(opened.items[0].applied_price_tier_id).toBe(6);
        return firstValueFrom(service.applyTierToCartItems(opened.items.map(({ id }) => id), null));
      };

      it('vuelve al precio de catálogo, no a $0', async () => {
        const state = await restore();
        expect(lines(state)).toEqual([[2, 6000]]);
        expect(state.summary.total).toBe(12000);
        expect(state.items[0].applied_price_tier_id).toBeNull();
        expect(service.applyingTier()).toBeFalse();
      });

      it('el selector de una sola línea hace lo mismo', async () => {
        const opened = await openWithList();
        const state = await firstValueFrom(service.applyTierToCartItem(opened.items[0].id, null));
        expect(lines(state)).toEqual([[1, 6000]]);
      });

      it('IVA agregado: $6.000 + 19 %', async () => {
        catalog = { ...catalogProduct(), tax_assignments: vat(false) };
        const [line] = (await restore()).items;
        expect([line.unitPrice, line.finalPrice, line.taxAmount]).toEqual([6000, 7140, 2280]);
      });

      it('IVA incluido: el precio final sigue en $6.000', async () => {
        catalog = { ...catalogProduct(), tax_assignments: vat(true) };
        const [line] = (await restore()).items;
        expect([line.unitPrice, line.finalPrice, line.totalPrice]).toEqual([5042.02, 6000, 12000]);
      });

      it('producto en oferta: vuelve al precio de oferta', async () => {
        catalog = { ...catalogProduct(), is_on_sale: true, sale_price: 5000 };
        expect(lines(await restore())).toEqual([[2, 5000]]);
      });

      it('variante: vuelve al precio de la variante', async () => {
        catalog = {
          ...catalogProduct(),
          has_variants: true,
          product_variants: [{ id: 71, price_override: 7000, stock: 0 }],
        };
        expect(lines(await restore({ product_variant_id: 71 }))).toEqual([[2, 7000]]);
      });

      it('las unidades ya apartadas no se recortan: con 1 disponible siguen siendo 2', async () => {
        stock = 1;
        expect(lines(await restore())).toEqual([[2, 6000]]);
        stock = 0;
        expect(lines(await restore())).toEqual([[2, 6000]]);
      });

      it('si no se puede leer el catálogo, avisa y la línea conserva su precio', async () => {
        catalog = null;
        await expectAsync(restore()).toBeRejectedWithError(/No se pudo leer el precio de catálogo/);
        expect(lines(service.getCurrentState())).toEqual([[2, 5400]]);
        expect(service.applyingTier()).toBeFalse();
      });

      it('si la variante ya no está en el catálogo, no toma el precio del producto', async () => {
        await expectAsync(restore({ product_variant_id: 99 })).toBeRejected();
        expect(lines(service.getCurrentState())).toEqual([[2, 5400]]);
      });
    });
  });
});

/**
 * QUI-1255 — «Editar» del cliente en el checkout del POS: el cliente vuelve al
 * carrito con el MISMO id y otro `updated_at`. Si cambió su condición de
 * agente de retención o su régimen, la retención sufrida debe pedirse otra
 * vez; antes solo se pedía al cambiar de id.
 */
describe('PosCartService — retención al editar el mismo cliente (QUI-1255)', () => {
  let service: PosCartService;
  let preview: jasmine.Spy;

  const waitDebounce = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 350));

  beforeEach(() => {
    preview = jasmine
      .createSpy('previewWithholding')
      .and.returnValue(of({ lines: [], total_withholding: 0 }));
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: {} },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        { provide: WithholdingTaxService, useValue: { previewWithholding: preview } },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({ inventory: { allow_negative_stock: false } }) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    service = TestBed.inject(PosCartService);
  });

  const loadSale = async (): Promise<void> => {
    service
      .loadFromOrder({
        id: 777,
        order_number: 'ORD-1255',
        notes: '',
        users: { id: 99, first_name: 'Camila', last_name: 'Torres' },
        order_promotions: [],
        coupon_uses: [],
        order_items: [
          {
            product_id: 1,
            product_name: 'Producto 1',
            quantity: 1,
            unit_price: 75000,
            final_unit_price: 75000,
            total_price: 75000,
            tax_amount_item: 0,
            products: { id: '1', name: 'Producto 1', sku: 'SKU-1', price: 75000, final_price: 75000 },
          },
        ],
      })
      .subscribe();
    TestBed.tick();
    await waitDebounce();
  };

  const camila = (updatedAt: string) =>
    ({
      id: 99,
      email: 'camila@test.co',
      first_name: 'Camila',
      last_name: 'Torres',
      created_at: new Date('2026-01-01'),
      updated_at: new Date(updatedAt),
    }) as Parameters<PosCartService['setCustomer']>[0];

  it('vuelve a pedir la retención cuando el mismo cliente llega editado (otro updated_at)', async () => {
    await loadSale();
    service.setCustomer(camila('2026-12-01T10:00:00Z')).subscribe();
    TestBed.tick();
    await waitDebounce();
    preview.calls.reset();

    service.setCustomer(camila('2026-12-14T17:45:00Z')).subscribe();
    TestBed.tick();
    await waitDebounce();

    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ role: 'suffered', customer_id: 99 }),
    );
  });

  it('el mismo cliente sin cambios (mismo updated_at) no vuelve a pedirla', async () => {
    await loadSale();
    service.setCustomer(camila('2026-12-01T10:00:00Z')).subscribe();
    TestBed.tick();
    await waitDebounce();
    preview.calls.reset();

    service.setCustomer(camila('2026-12-01T10:00:00Z')).subscribe();
    TestBed.tick();
    await waitDebounce();

    expect(preview).not.toHaveBeenCalled();
  });
});

/** QUI-1312: the cart of an order made from a chat never touches the open sale. */
describe('PosCartService — carrito aparte (QUI-1312)', () => {
  const KEY = 'vendix_pos_cart_1';

  afterEach(() => localStorage.removeItem(KEY));

  it('does not restore, overwrite nor delete the sale of the register', () => {
    const saved = JSON.stringify({ venta: 'en curso' });
    localStorage.setItem(KEY, saved);
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: POS_CART_ISOLATED, useValue: true },
        { provide: PosProductService, useValue: {} },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        { provide: PosStationBookingService, useValue: stationBookingsStub() },
      ],
    });
    const cart = TestBed.inject(PosCartService);
    TestBed.tick();
    expect(cart.cartState().items).toEqual([]);
    // QUI-1492: tampoco espera el premio que se pone en la venta de la caja.
    TestBed.inject(PosRewardHoldService).watch(() => true);
    expect(cart.couponChecking()).toBeFalse();
    cart.clearCart().subscribe();
    TestBed.tick();
    expect(localStorage.getItem(KEY)).toBe(saved);
  });

  /** Como cajera, si salgo del POS antes de que cargue la venta anterior, quiero que siga por reemplazar. */
  it('QUI-1341: recuperar el carrito guardado conserva la venta por reemplazar', () => {
    const store = signal<{ id: number } | null>(null);
    const saved = (extra: object) =>
      localStorage.setItem(
        KEY,
        JSON.stringify({
          savedAt: Date.now(),
          storeId: 1,
          state: {
            items: [{ id: 'a', product: { id: '1' }, quantity: 1 }],
            customer: null,
            summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
            ...extra,
          },
        }),
      );
    const restore = (extra: object) => {
      saved(extra);
      store.set(null);
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          PosCartService,
          { provide: PosProductService, useValue: {} },
          { provide: PosApiService, useValue: {} },
          { provide: PosSaleUnitService, useValue: {} },
          { provide: PriceResolverService, useValue: {} },
          { provide: PriceTierCacheService, useValue: {} },
          { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
          { provide: CurrencyFormatService, useValue: {} },
          { provide: AuthFacade, useValue: { userStore: store } },
          { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
          { provide: PosStationBookingService, useValue: stationBookingsStub() },
        ],
      });
      const cart = TestBed.inject(PosCartService);
      cart.setReplacedOrder(77);
      store.set({ id: 1 });
      TestBed.tick();
      expect(cart.cartState().items.length).toBe(1);
      return cart.cartState().replacesOrderId;
    };

    expect(restore({})).toBe(77);
    // Una orden guardada no reemplaza a otra.
    expect(restore({ linkedOrderId: 9 })).toBeUndefined();
  });
});
