import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Subject, of, throwError } from 'rxjs';

import { OPTIONS_ON_SAVED_ORDER_MESSAGE, PosCartService } from './pos-cart.service';
import { PosProductService } from './pos-product.service';
import { PosApiService } from './pos-api.service';
import { PosSaleUnitService } from './pos-sale-unit.service';
import { PriceResolverService } from '../../../../../shared/services/pricing';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { PosStationBookingService } from './pos-station-booking.service';
import { StationBookingCartError } from './pos-cart.service';
import { collectBookingBlocksToFire } from '../utils/station-booking-blocks.util';

/**
 * QUI-970 — PosCartService injects PosStationBookingService (HttpClient-backed)
 * to release the orderless station bookings this POS created. These specs do
 * not exercise HTTP: by default no line owns a POS-created booking.
 */
const stationBookingsStub = (posCreatedIds: number[] = []) => ({
  posCreatedBookingIds: jasmine
    .createSpy('posCreatedBookingIds')
    .and.returnValue(posCreatedIds),
  cancelOrphanBookings: jasmine
    .createSpy('cancelOrphanBookings')
    .and.returnValue(of([])),
  forgetAll: jasmine.createSpy('forgetAll'),
  forget: jasmine.createSpy('forget'),
  bookingOrderId: jasmine
    .createSpy('bookingOrderId')
    .and.returnValue(of(null)),
  persistScheduledStationBooking: jasmine
    .createSpy('persistScheduledStationBooking')
    .and.returnValue(of({ id: 41, order_id: 700 })),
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

  // QUI-649 (option B) — the station booking is born with its order and the
  // POS adopts it, carrying over the lines that only lived in the local cart.
  describe('agendar servicio con estación (QUI-649)', () => {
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
    const stationRequest = () =>
      ({
        product: { id: '968', name: 'Cambio de aceite', requires_station: true, product_type: 'service', track_inventory: false },
        quantity: 1,
        booking: { ...block, booking_id: 0 },
      }) as any;
    const freeCart = (items: any[], extra: Record<string, any> = {}) =>
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: null,
        linkedOrderNumber: null,
        items,
        ...extra,
      });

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

    // Salida 1: carrito libre → adopta la orden de la reserva.
    it('carrito libre: crea la reserva con su orden, la adopta y lleva las líneas locales', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValues(
        of(order(700, [stationLine(1)], [booking(41)])),
        of(order(700, [stationLine(1), productLine(2, 1)], [booking(41)])),
      );
      posApi.updateOrderItems.and.returnValue(of({ id: 700 }));

      service.scheduleStationBooking({ block, fallbackCustomerId: 5 }).subscribe((r) => {
        expect(stationBookings.persistScheduledStationBooking).toHaveBeenCalledWith(block, 5, {});
        const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
        expect(payload.map((l: any) => l.product_id)).toEqual([968, 1]);
        expect(payload[0].booking_id).toBe(41);
        expect(r.outcome).toBe('adopted');
        expect(r.warnings).toEqual([]);
        expect(service.cartState().linkedOrderId).toBe(700);
        expect(service.cartState().items.length).toBe(2);
        expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
        done();
      });
    });

    // Salida 2: carrito adoptado → reserva sin orden + PUT /items la liga.
    it('orden en curso: crea la reserva sin orden y agrega la línea con su booking_id', (done) => {
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: 500,
        linkedOrderNumber: 'ORD500',
        items: [],
      });
      stationBookings.persistScheduledStationBooking.and.returnValue(of({ id: 41, order_id: null }));
      posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
      posApi.getOrderById.and.returnValue(of(order(500, [stationLine(1)], [booking(41)])));

      service.scheduleStationBooking({ block, line: stationRequest() }).subscribe((r) => {
        expect(stationBookings.persistScheduledStationBooking).toHaveBeenCalledWith(
          block,
          null,
          { orderless: true },
        );
        const [orderId, payload] = posApi.updateOrderItems.calls.mostRecent().args;
        expect(orderId).toBe(500);
        expect(payload[0].booking_id).toBe(41);
        expect(r.outcome).toBe('added');
        expect(service.cartState().items[0].booking?.booking_id).toBe(41);
        done();
      });
    });

    // Salida 3 (P1-1): falla el PUT en la orden en curso → solo se cancela la
    // reserva (sin orden); la orden del cajero sigue adoptada.
    it('orden en curso: si falla agregar la línea cancela solo la reserva, nunca la orden', (done) => {
      service.cartState.set({
        ...service.cartState(),
        linkedOrderId: 500,
        linkedOrderNumber: 'ORD500',
        items: [cartLine('a', 1)],
      });
      stationBookings.persistScheduledStationBooking.and.returnValue(of({ id: 41, order_id: null }));
      posApi.updateOrderItems.and.returnValue(
        throwError(() => ({ status: 400, error: { message: 'Sin stock' } })),
      );

      service.scheduleStationBooking({ block, line: stationRequest() }).subscribe({
        next: () => fail('no debía agregar'),
        error: (err) => {
          expect(err instanceof StationBookingCartError).toBeTrue();
          expect(err.message).toBe('Sin stock');
          expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
          expect(posApi.cancelOrder).not.toHaveBeenCalled();
          expect(service.cartState().linkedOrderId).toBe(500);
          expect(service.cartState().items.map((i) => i.id)).toEqual(['a']);
          done();
        },
      });
    });

    it('carrito libre: si falla la adopción cancela la reserva (el backend cancela su orden) y deja el carrito igual', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      posApi.updateOrderItems.and.returnValue(throwError(() => new Error('409')));

      service.scheduleStationBooking({ block }).subscribe({
        next: () => fail('no debía adoptar'),
        error: (err) => {
          expect(err instanceof StationBookingCartError).toBeTrue();
          expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
          // P3-2: no second cancel of the order (the backend already does it).
          expect(posApi.cancelOrder).not.toHaveBeenCalled();
          expect(service.cartState().linkedOrderId).toBeNull();
          expect(service.cartState().items.map((i) => i.id)).toEqual(['a']);
          expect(service.loading()).toBeFalse();
          done();
        },
      });
    });

    it('carrito libre: sin orden en la respuesta cancela la reserva y avisa', (done) => {
      freeCart([]);
      stationBookings.persistScheduledStationBooking.and.returnValue(of({ id: 41, order_id: null }));
      service.scheduleStationBooking({ block }).subscribe({
        error: (err) => {
          expect(err.message).toContain('no quedó con su orden');
          expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
          expect(posApi.getOrderById).not.toHaveBeenCalled();
          done();
        },
      });
    });

    // P2-3
    it('si el cajero agrega una línea durante la adopción, repite el PUT con ella', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      let puts = 0;
      posApi.updateOrderItems.and.callFake(() => {
        puts += 1;
        if (puts === 1) {
          // Arrives while the first PUT is in flight.
          freeCart([cartLine('a', 1), cartLine('b', 2)]);
        }
        return of({ id: 700 });
      });

      service.scheduleStationBooking({ block }).subscribe(() => {
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(2);
        const last = posApi.updateOrderItems.calls.mostRecent().args[1];
        expect(last.map((l: any) => l.product_id)).toEqual([968, 1, 2]);
        done();
      });
    });

    // P1-3
    it('conserva la agenda de servicios sin estación y avisa lo que la orden no guarda', (done) => {
      const scheduled = {
        ...cartLine('svc', 5),
        product: { id: '5', name: 'Masaje' },
        booking: { date: '2026-12-03', start_time: '10:00', end_time: '11:00', provider_id: 8 },
      };
      freeCart([scheduled, cartLine('a', 1)], {
        notes: 'Cliente frecuente',
        appliedDiscounts: [{ id: 'd1', name: '10%', type: 'percentage', value: 10, amount: 100 } as any],
        pendingBookings: [
          { id: 0, booking_number: '', product_id: 5, product_name: 'Masaje', customer_id: 0, date: '2026-12-03', start_time: '10:00', end_time: '11:00' },
        ],
      });
      posApi.getOrderById.and.returnValues(
        of(order(700, [stationLine(1)], [booking(41)])),
        of(order(700, [stationLine(1), productLine(2, 5), productLine(3, 1, 900)], [booking(41)])),
      );
      posApi.updateOrderItems.and.returnValue(of({ id: 700 }));

      service.scheduleStationBooking({ block }).subscribe((r) => {
        const state = service.cartState();
        const masaje = state.items.find((i) => String(i.product.id) === '5');
        expect(masaje?.booking?.date).toBe('2026-12-03');
        expect(masaje?.booking?.start_time).toBe('10:00');
        expect(state.pendingBookings.map((b) => [b.id, b.product_id])).toEqual([[41, 968], [0, 5]]);
        expect(r.warnings.length).toBe(3);
        expect(r.warnings[0]).toContain('descuentos');
        expect(r.warnings[1]).toContain('nota');
        expect(r.warnings[2]).toContain('«Producto 1»');
        done();
      });
    });

    it('modal: el precio de la línea agendada pasa a la línea de servicio de la orden', (done) => {
      const target = {
        ...cartLine('svc', 968),
        product: { id: '968', name: 'Cambio de aceite', requires_station: true },
        unitPrice: 42000,
        finalPrice: 42000,
        totalPrice: 42000,
      };
      freeCart([target]);
      posApi.getOrderById.and.returnValues(
        of(order(700, [stationLine(1)], [booking(41)])),
        of(order(700, [{ ...stationLine(1), unit_price: 42000, final_unit_price: 42000, total_price: 42000 }], [booking(41)])),
      );
      posApi.updateOrderItems.and.returnValue(of({ id: 700 }));

      service.scheduleStationBooking({ block, replacesItemId: 'svc' }).subscribe((r) => {
        const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
        expect(payload.length).toBe(1);
        expect(payload[0].unit_price).toBe(42000);
        expect(payload[0].booking_id).toBe(41);
        expect(r.warnings).toEqual([]);
        done();
      });
    });

    // r2 P1-1
    it('carrito libre: la línea adoptada conserva la estación y el cobro no reenvía su reserva', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValues(
        of(order(700, [stationLine(1)], [booking(41)])),
        of(order(700, [stationLine(1), productLine(2, 1)], [booking(41)])),
      );
      posApi.updateOrderItems.and.returnValue(of({ id: 700 }));

      service.scheduleStationBooking({ block }).subscribe(() => {
        const state = service.cartState();
        const station = state.items.find((i) => i.booking?.booking_id === 41);
        expect(station?.booking?.station_id).toBe(3);
        expect(collectBookingBlocksToFire(new Map(), state, 700)).toEqual([]);
        done();
      });
    });

    it('orden adoptada: agregar un producto no pierde la estación de la reserva', (done) => {
      freeCart([]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      service.scheduleStationBooking({ block }).subscribe(() => {
        posApi.updateOrderItems.and.returnValue(of({ id: 700 }));
        posApi.getOrderById.and.returnValue(
          of(order(700, [stationLine(1), productLine(2, 1)], [booking(41)])),
        );
        service
          .addToCart({ product: { id: '1', name: 'Producto 1', track_inventory: false } as any, quantity: 1 })
          .subscribe((state) => {
            expect(state.items.find((i) => i.booking?.booking_id === 41)?.booking?.station_id).toBe(3);
            done();
          });
      });
    });

    // r2 P2-1
    it('si el carrito sigue cambiando tras los reintentos, avisa al cajero', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      let puts = 0;
      posApi.updateOrderItems.and.callFake(() => {
        puts += 1;
        freeCart([...service.cartState().items, cartLine(`n${puts}`, 10 + puts)]);
        return of({ id: 700 });
      });

      service.scheduleStationBooking({ block }).subscribe((r) => {
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(3);
        expect(r.outcome).toBe('adopted');
        expect(r.warnings.some((w) => w.includes('El carrito cambió'))).toBeTrue();
        done();
      });
    });

    // r2 P3-1
    it('si la cancelación compensatoria falla, el mensaje pide cancelarla desde Reservas', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      posApi.updateOrderItems.and.returnValue(throwError(() => new Error('409')));
      stationBookings.cancelOrphanBookings.and.returnValue(of([41]));

      service.scheduleStationBooking({ block }).subscribe({
        next: () => fail('no debía adoptar'),
        error: (err) => {
          expect(err instanceof StationBookingCartError).toBeTrue();
          expect(err.message).toContain('cancélala desde Reservas');
          done();
        },
      });
    });

    // r2 P3-2
    it('avisa cuando el carrito tenía descuentos por línea', (done) => {
      freeCart([
        { ...cartLine('a', 1), discounts: [{ id: 'l1', name: '5%', type: 'percentage', value: 5, amount: 50 }] },
      ]);
      posApi.getOrderById.and.returnValues(
        of(order(700, [stationLine(1)], [booking(41)])),
        of(order(700, [stationLine(1), productLine(2, 1)], [booking(41)])),
      );
      posApi.updateOrderItems.and.returnValue(of({ id: 700 }));

      service.scheduleStationBooking({ block }).subscribe((r) => {
        expect(r.warnings.length).toBe(1);
        expect(r.warnings[0]).toContain('descuentos');
        done();
      });
    });
    // r3 P1-1 + P3-5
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

    // r3 P2-1
    it('un cambio del estado que no toca las líneas no repite el PUT ni avisa', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      posApi.updateOrderItems.and.callFake(() => {
        // Background refresh (promotions, rates, hydration): same lines.
        service.cartState.set({ ...service.cartState(), updatedAt: new Date() });
        return of({ id: 700 });
      });

      service.scheduleStationBooking({ block }).subscribe((r) => {
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
        expect(r.warnings.some((w) => w.includes('El carrito cambió'))).toBeFalse();
        done();
      });
    });

    // r4 P1-1 — the order returned by GET mirrors the last PUT.
    const echoLastPut = (orderId: number) => () => {
      const last = posApi.updateOrderItems.calls.mostRecent()?.args[1];
      const lines = last
        ? last.map((l: any, i: number) =>
            l.product_id === 968 ? stationLine(i + 1) : productLine(i + 1, l.product_id),
          )
        : [stationLine(1)];
      return of(order(orderId, lines, [booking(41)]));
    };

    it('r4 P1-1: vaciar durante la adopción no deja líneas en la orden', (done) => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.callFake(echoLastPut(700));
      posApi.updateOrderItems.and.callFake(() => {
        freeCart([]); // the cashier taps «Vaciar» while the PUT is in flight
        return of({ id: 700 });
      });

      service.scheduleStationBooking({ block }).subscribe({
        next: () => fail('no debía adoptar'),
        error: (err) => {
          expect(err instanceof StationBookingCartError).toBeTrue();
          expect(err.message).toContain('Vaciaste el carrito');
          // The booking is cancelled, and the backend cancels its order
          // (with the lines the first PUT saved).
          expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
          expect(service.cartState().items).toEqual([]);
          expect(service.cartState().linkedOrderId).toBeNull();
          expect(service.loading()).toBeFalse();
          done();
        },
      });
    });

    it('r4 P1-1: quitar un producto durante la adopción lo quita también de la orden', (done) => {
      freeCart([cartLine('svc', 968), cartLine('a', 1)]);
      posApi.getOrderById.and.callFake(echoLastPut(700));
      let puts = 0;
      posApi.updateOrderItems.and.callFake(() => {
        puts += 1;
        // The cashier removes the product: only the line being scheduled is left.
        if (puts === 1) freeCart([cartLine('svc', 968)]);
        return of({ id: 700 });
      });

      service.scheduleStationBooking({ block, replacesItemId: 'svc' }).subscribe((r) => {
        expect(posApi.updateOrderItems).toHaveBeenCalledTimes(2);
        const last = posApi.updateOrderItems.calls.mostRecent().args[1];
        expect(last.map((l: any) => l.product_id)).toEqual([968]);
        expect(r.outcome).toBe('adopted');
        expect(service.cartState().items.map((i) => Number(i.product.id))).toEqual([968]);
        expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
        done();
      });
    });

    describe('r4 P2-1: orden en curso, PUT guardado o dudoso', () => {
      const adoptedCart = () =>
        service.cartState.set({
          ...service.cartState(),
          linkedOrderId: 500,
          linkedOrderNumber: 'ORD500',
          items: [cartLine('a', 1)],
        });
      beforeEach(() => {
        adoptedCart();
        stationBookings.persistScheduledStationBooking.and.returnValue(of({ id: 41, order_id: null }));
      });

      it('PUT guardado y recarga con un fallo pasajero: reintenta y agrega la línea', (done) => {
        posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
        posApi.getOrderById.and.returnValues(
          throwError(() => ({ status: 0 })),
          of(order(500, [productLine(1, 1), stationLine(2)], [booking(41)])),
        );
        service.scheduleStationBooking({ block, line: stationRequest() }).subscribe((r) => {
          expect(r.outcome).toBe('added');
          expect(posApi.getOrderById).toHaveBeenCalledTimes(2);
          expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
          expect(service.cartState().items.length).toBe(2);
          done();
        });
      });

      it('PUT guardado y recarga caída: no cancela la reserva ni la orden del cajero', (done) => {
        posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
        posApi.getOrderById.and.returnValue(throwError(() => ({ status: 0 })));
        service.scheduleStationBooking({ block, line: stationRequest() }).subscribe({
          next: () => fail('la recarga falló'),
          error: (err) => {
            expect(err instanceof StationBookingCartError).toBeTrue();
            expect(err.message).toContain('quedó agendado en la orden #ORD500');
            expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
            expect(stationBookings.bookingOrderId).not.toHaveBeenCalled();
            expect(posApi.cancelOrder).not.toHaveBeenCalled();
            expect(stationBookings.forget).toHaveBeenCalledWith([41]);
            expect(service.cartState().linkedOrderId).toBe(500);
            done();
          },
        });
      });

      it('PUT sin respuesta y la reserva ya está en la orden: quita su línea por PUT, no cancela', (done) => {
        stationBookings.bookingOrderId.and.returnValue(of(500));
        posApi.updateOrderItems.and.returnValues(
          throwError(() => ({ status: 0 })),
          of({ id: 500 }),
        );
        posApi.getOrderById.and.returnValue(
          of(order(500, [productLine(1, 1), stationLine(2)], [booking(41)])),
        );
        service.scheduleStationBooking({ block, line: stationRequest() }).subscribe({
          next: () => fail('el PUT falló'),
          error: (err) => {
            expect(err instanceof StationBookingCartError).toBeTrue();
            expect(stationBookings.bookingOrderId).toHaveBeenCalledOnceWith(41);
            expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
            expect(posApi.cancelOrder).not.toHaveBeenCalled();
            const [orderId, payload] = posApi.updateOrderItems.calls.mostRecent().args;
            expect(orderId).toBe(500);
            expect(payload.map((l: any) => l.product_id)).toEqual([1]);
            expect(stationBookings.forget).toHaveBeenCalledWith([41]);
            done();
          },
        });
      });

      it('PUT sin respuesta y la reserva sin orden: la cancela', (done) => {
        stationBookings.bookingOrderId.and.returnValue(of(null));
        posApi.updateOrderItems.and.returnValue(throwError(() => ({ status: 504 })));
        service.scheduleStationBooking({ block, line: stationRequest() }).subscribe({
          error: () => {
            expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
            expect(posApi.updateOrderItems).toHaveBeenCalledTimes(1);
            done();
          },
        });
      });

      it('PUT sin respuesta y no se puede leer la reserva: no cancela nada y avisa', (done) => {
        stationBookings.bookingOrderId.and.returnValue(throwError(() => ({ status: 0 })));
        posApi.updateOrderItems.and.returnValue(throwError(() => ({ status: 0 })));
        service.scheduleStationBooking({ block, line: stationRequest() }).subscribe({
          error: (err) => {
            expect(err.message).toContain('revísala en Reservas');
            expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
            done();
          },
        });
      });

      it('desmontar con el PUT enviado: lee la reserva y quita su línea en vez de cancelar la orden', () => {
        const inFlight = new Subject<any>();
        stationBookings.bookingOrderId.and.returnValue(of(500));
        posApi.updateOrderItems.and.returnValues(inFlight, of({ id: 500 }));
        posApi.getOrderById.and.returnValue(
          of(order(500, [productLine(1, 1), stationLine(2)], [booking(41)])),
        );
        const sub = service.scheduleStationBooking({ block, line: stationRequest() }).subscribe();
        sub.unsubscribe();
        expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
        expect(stationBookings.bookingOrderId).toHaveBeenCalledOnceWith(41);
        const payload = posApi.updateOrderItems.calls.mostRecent().args[1];
        expect(payload.map((l: any) => l.product_id)).toEqual([1]);
      });
    });

    // r3 P2-2
    it('si el POS se desmonta a mitad de la adopción, cancela la reserva igual', () => {
      freeCart([cartLine('a', 1)]);
      posApi.getOrderById.and.returnValue(new Subject<any>()); // GET still in flight
      const sub = service.scheduleStationBooking({ block }).subscribe();
      expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
      sub.unsubscribe();
      expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
      expect(service.cartState().linkedOrderId).toBeNull();
    });

    it('si la reserva ya llegó al carrito, desuscribirse no la cancela', () => {
      freeCart([]);
      posApi.getOrderById.and.returnValue(of(order(700, [stationLine(1)], [booking(41)])));
      const sub = service.scheduleStationBooking({ block }).subscribe();
      sub.unsubscribe();
      expect(service.cartState().linkedOrderId).toBe(700);
      expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
    });

    // r3 P3-4
    it('grilla: una reserva ya guardada en carrito libre agrega su línea', (done) => {
      freeCart([]);
      stationBookings.persistScheduledStationBooking.and.returnValue(of({ id: 55, order_id: null }));
      const savedBlock = { ...block, booking_id: 55 };

      service.scheduleStationBooking({ block: savedBlock, line: stationRequest() }).subscribe((r) => {
        expect(r.outcome).toBe('added');
        expect(service.cartState().linkedOrderId).toBeNull();
        expect(service.cartState().items.map((i) => i.booking?.booking_id)).toEqual([55]);
        expect(posApi.getOrderById).not.toHaveBeenCalled();
        expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
        done();
      });
    });
  });

  // r3 P3-3
  it('Vaciar una orden adoptada avisa si la reserva no se pudo cancelar', (done) => {
    seedCart(500);
    stationBookings.posCreatedBookingIds.and.returnValue([41]);
    stationBookings.cancelOrphanBookings.and.returnValue(of([41]));
    service.abandonCart().subscribe({
      next: () => fail('debía avisar'),
      error: (err) => {
        expect(err instanceof StationBookingCartError).toBeTrue();
        expect(err.message).toContain('cancélala desde Reservas');
        expect(posApi.cancelOrder).toHaveBeenCalledTimes(1);
        expect(service.cartState().items).toEqual([]);
        done();
      },
    });
  });

  it('Vaciar sin fallos de cancelación vacía el carrito sin error', (done) => {
    seedCart(500);
    stationBookings.posCreatedBookingIds.and.returnValue([41]);
    service.abandonCart().subscribe((state) => {
      expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledOnceWith([41]);
      expect(state.items).toEqual([]);
      done();
    });
  });

  // P3-1
  it('al quitar un servicio con estación de la orden en curso no pide otra cancelación', (done) => {
    seedCart(500);
    stationBookings.posCreatedBookingIds.and.returnValue([41]);
    posApi.updateOrderItems.and.returnValue(of({ id: 500 }));
    posApi.getOrderById.and.returnValue(
      of({ id: 500, order_number: 'ORD1', order_items: [{ id: 2, product_id: 2, product_name: 'P2', quantity: 1, unit_price: 1000, final_unit_price: 1000, total_price: 1000, tax_amount_item: 0, products: embeddedProduct(2) }] }),
    );
    service.removeFromCart('a').subscribe(() => {
      expect(stationBookings.forget).toHaveBeenCalledWith([41]);
      expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
      done();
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
  it('libera la reserva de estación creada por el POS al quitar su línea (QUI-970)', (done) => {
    seedCartWithOneItem();
    service.cartState.set({
      ...service.cartState(),
      pendingBookings: [
        { id: 42, booking_number: 'BK-42' } as any,
        { id: 7, booking_number: 'BK-7' } as any,
      ],
    });
    stationBookings.posCreatedBookingIds.and.returnValue([42]);

    service.removeFromCart('only-item').subscribe(() => {
      expect(stationBookings.posCreatedBookingIds).toHaveBeenCalledWith([
        jasmine.objectContaining({ id: 'only-item' }),
      ]);
      expect(stationBookings.cancelOrphanBookings).toHaveBeenCalledWith([42]);
      // Sólo sale la reserva huérfana; las demás siguen en el carrito.
      expect(service.cartState().pendingBookings.map((b) => b.id)).toEqual([7]);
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

  it('sin reserva creada por el POS no cancela nada al quitar la línea', (done) => {
    seedCartWithOneItem();

    service.removeFromCart('only-item').subscribe(() => {
      expect(stationBookings.cancelOrphanBookings).not.toHaveBeenCalled();
      done();
    });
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
