import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CartService } from '../../services/cart.service';
import { CheckoutService } from '../../services/checkout.service';
import { StoreUiService } from '../../services/store-ui.service';
import { EcommerceBookingService } from '../../services/ecommerce-booking.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { GuestCheckoutDataModalComponent } from '../guest-checkout-data-modal/guest-checkout-data-modal.component';
import { WhatsappDirectCheckoutComponent } from './whatsapp-direct-checkout.component';
import {
  GUEST_CONTACT_STORAGE_KEY,
  GUEST_DRAFT_STORAGE_KEY,
  rememberGuestContact,
  rememberGuestDraft,
} from '../../utils/guest-contact-memory.util';

/**
 * Como comprador de la tienda en línea, al tocar el botón de WhatsApp del
 * carrito (o de su barra) quiero que mi pedido quede creado y se abra el chat
 * de la tienda con el pedido ya escrito (y copiado), sin pasar por el checkout.
 */
describe('WhatsappDirectCheckoutComponent — pedido directo por WhatsApp', () => {
  let fixture: ComponentFixture<WhatsappDirectCheckoutComponent>;
  let cmp: WhatsappDirectCheckoutComponent;
  let whatsappCheckout: jasmine.Spy;
  let openSpy: jasmine.Spy;
  let navigate: jasmine.Spy;
  let clearAllCart: jasmine.Spy;
  let openLoginModal: jasmine.Spy;
  let confirm: jasmine.Spy;
  let getDeliveryOptions: jasmine.Spy;
  let getStoreAddress: jasmine.Spy;
  let getShippingEstimates: jasmine.Spy;
  let storeUi: StoreUiService;
  let toast: ToastService;

  const order = {
    order_id: 41,
    order_number: 'ORD-2001',
    total: 3104000,
    shipping_cost: 0,
    state: 'pending_payment',
    message: 'ok',
    public_order_token: 'tok-abc',
    items: [
      { name: 'Xbox Series X 1TB', variant_sku: null, quantity: 2, unit_price: 1549500, total_price: 3099000 },
    ],
    customer: null,
  };

  const line = (extra: Record<string, unknown> = {}) => ({
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    price_tier: { id: 67 },
    notes: ' sin caja ',
    product: { product_type: 'physical' },
    ...extra,
  });

  const render = async (opts: {
    authenticated?: boolean;
    requireRegistration?: boolean;
    items?: unknown[];
    bookable?: boolean;
    customer?: unknown;
    physical?: boolean;
    itsMe?: boolean;
    /** r8 M1: resultado explícito de la confirmación (gana sobre `itsMe`). */
    choice?: Promise<'confirm' | 'cancel' | 'dismiss'>;
    deliveryOptions?: unknown[];
    /** Cotización del retiro con la dirección de la tienda (r6 m1). */
    pickupEstimates?: unknown[];
  } = {}) => {
    const authenticated = opts.authenticated ?? false;
    const cart = { id: 1, items: opts.items ?? [line()] };
    whatsappCheckout = jasmine
      .createSpy('whatsappCheckout')
      .and.returnValue(of({ success: true, data: { ...order, customer: opts.customer ?? null } }));
    clearAllCart = jasmine.createSpy('clearAllCart').and.returnValue(undefined);
    openLoginModal = jasmine.createSpy('openLoginModal');
    confirm = jasmine.createSpy('confirmChoice').and.callFake(
      () => opts.choice ?? Promise.resolve(opts.itsMe === false ? 'cancel' : 'confirm'),
    );
    getDeliveryOptions = jasmine.createSpy('getDeliveryOptions').and.returnValue(
      of({
        success: true,
        data: opts.deliveryOptions ?? [
          { method_id: 1, method_name: 'Domicilio', delivery_type: 'home_delivery' },
          { method_id: 2, method_name: 'Recoger', delivery_type: 'pickup' },
        ],
      }),
    );
    getStoreAddress = jasmine.createSpy('getStoreAddress').and.returnValue(
      of({ country_code: 'CO', state_province: 'Cundinamarca', city: 'Bogotá', postal_code: null }),
    );
    getShippingEstimates = jasmine.createSpy('getShippingEstimates').and.returnValue(
      of(opts.pickupEstimates ?? []),
    );
    TestBed.configureTestingModule({
      imports: [WhatsappDirectCheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: { isAuthenticated: () => authenticated },
        },
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () => ({
              customConfig: {
                branding: { name: 'Roku Shop' },
                ecommerce: {
                  checkout: {
                    whatsapp_checkout: true,
                    whatsapp_number: '+57 300 123 4567',
                    whatsapp_pitch: 'Bienvenido a {tienda}, pide por {web}',
                    require_registration: opts.requireRegistration === true,
                  },
                },
              },
            }),
          },
        },
        {
          provide: CartService,
          useValue: {
            cart: signal(cart),
            hasBookableServices: () => opts.bookable === true,
            hasPhysicalItems: () => opts.physical ?? true,
            clearAllCart,
            getShippingEstimates,
          },
        },
        { provide: EcommerceBookingService, useValue: { getStoreAddress } },
        { provide: CheckoutService, useValue: { whatsappCheckout, getDeliveryOptions } },
        {
          // r6 m2: el «en curso» real del servicio (raíz); solo se espía el login.
          provide: StoreUiService,
          useFactory: () => {
            const service = new StoreUiService();
            service.openLoginModal = openLoginModal;
            return service;
          },
        },
        { provide: DialogService, useValue: { confirmChoice: confirm } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    storeUi = TestBed.inject(StoreUiService);
    fixture = TestBed.createComponent(WhatsappDirectCheckoutComponent);
    cmp = fixture.componentInstance;
    navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    toast = TestBed.inject(ToastService);
    spyOn(toast, 'success');
    spyOn(toast, 'warning');
    spyOn(toast, 'error');
    openSpy = spyOn(window, 'open').and.returnValue({} as Window);
    fixture.detectChanges();
    await fixture.whenStable();
  };

  const guestModal = () =>
    fixture.debugElement.children[0].componentInstance as GuestCheckoutDataModalComponent;
  const sentUrl = () => String(openSpy.calls.mostRecent().args[0]);
  const sentText = () => decodeURIComponent(sentUrl().split('?text=')[1]);
  const okClipboard = () => {
    const writeText = jasmine.createSpy('writeText').and.resolveTo();
    spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({ writeText } as unknown as Clipboard);
    return writeText;
  };
  const flush = () => new Promise<void>((r) => setTimeout(r));

  beforeEach(() => {
    localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY);
    sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
  });
  afterEach(() => {
    localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY);
    sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
  });

  const remember = (data: Record<string, unknown>, savedAt = Date.now()) =>
    localStorage.setItem(GUEST_CONTACT_STORAGE_KEY, JSON.stringify({ ...data, saved_at: savedAt }));

  it('invitado que ya dio nombre y teléfono: NO abre la ventana de datos; confirma «¿eres tú?» y crea la orden', async () => {
    okClipboard();
    remember({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' });
    await render();
    void cmp.start();
    await flush();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.calls.mostRecent().args[0].message).toContain('Luis Gómez · 300•••2233');
    expect(confirm.calls.mostRecent().args[0].message).not.toContain('3001112233');
    expect(guestModal().isOpen()).toBeFalse();
    expect(whatsappCheckout.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        guest_customer: jasmine.objectContaining({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' }),
      }),
    );
    expect(sentText().startsWith('Hola, soy *Luis Gómez*!')).toBeTrue();
    expect(navigate).toHaveBeenCalledWith(['/pedido', 'tok-abc']);
  });

  it('r4 M1 · la confirmación muestra el correo recordado y ofrece «No soy <nombre>»', async () => {
    okClipboard();
    remember({ first_name: 'Luis', phone: '3001112233', email: 'luis@correo.com' });
    await render();
    void cmp.start();
    await flush();

    const args = confirm.calls.mostRecent().args[0];
    expect(args.message).toContain('Luis · 300•••2233 · l•••@correo.com');
    expect(args.message).not.toContain('luis@correo.com');
    expect(args.cancelText).toBe('No soy Luis');
  });

  it('r4 M1 · dos personas en el mismo celular: el pedido de la segunda va SOLO con sus datos', async () => {
    okClipboard();
    // A compró con correo y apellido.
    rememberGuestContact({ first_name: 'Ana', last_name: 'Pérez', phone: '3001111111', email: 'a@x.com' });
    // B llena «Tus datos» con su nombre y teléfono, sin correo ni apellido.
    rememberGuestContact({ first_name: 'Beto', phone: '3002222222', email: '', last_name: '' });
    await render();
    void cmp.start();
    await flush();

    expect(confirm.calls.mostRecent().args[0].message).toContain('Beto · 300•••2222');
    expect(confirm.calls.mostRecent().args[0].message).not.toContain('@');
    const guest = whatsappCheckout.calls.mostRecent().args[0].guest_customer;
    expect(guest).toEqual(
      jasmine.objectContaining({ first_name: 'Beto', phone: '3002222222' }),
    );
    expect(guest.email).toBeUndefined();
    expect(guest.last_name).toBeUndefined();
  });

  it('r3 m3 · «No soy yo»: olvida lo recordado, abre la ventana en blanco y no crea la orden', async () => {
    remember({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' });
    await render({ itsMe: false });
    void cmp.start();
    await flush();

    expect(whatsappCheckout).not.toHaveBeenCalled();
    expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
    expect(guestModal().isOpen()).toBeTrue();
    expect(guestModal().form.controls.first_name.value || '').toBe('');
  });

  describe('r8 M1 · cerrar «¿Pedir con estos datos?» sin elegir', () => {
    it('con X o Escape: el botón vuelve a su estado normal, nada se olvida ni se pide', async () => {
      remember({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' });
      let close!: (choice: 'dismiss') => void;
      await render({ choice: new Promise((r) => (close = r)) });
      void cmp.start();
      await flush();

      // Mientras decide: sin spinner y un segundo toque no abre otra ventana.
      expect(cmp.busy()).toBeFalse();
      expect(storeUi.whatsappDirectBusy()).toBeFalse();
      void cmp.start();
      await flush();
      expect(confirm).toHaveBeenCalledTimes(1);

      close('dismiss');
      await flush();

      expect(cmp.busy()).toBeFalse();
      expect(storeUi.whatsappDirectBusy()).toBeFalse();
      expect(whatsappCheckout).not.toHaveBeenCalled();
      expect(guestModal().isOpen()).toBeFalse();
      expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).not.toBeNull();
    });

    it('tras cerrarla, el botón se puede usar de nuevo y crea UNA sola orden', async () => {
      okClipboard();
      remember({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' });
      await render();
      confirm.and.returnValues(Promise.resolve('dismiss'), Promise.resolve('confirm'));
      void cmp.start();
      await flush();
      expect(whatsappCheckout).not.toHaveBeenCalled();

      void cmp.start();
      await flush();

      expect(confirm).toHaveBeenCalledTimes(2);
      expect(whatsappCheckout).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith(['/pedido', 'tok-abc']);
    });
  });

  it('r3 m3 · lo recordado vence a los 90 días: se borra y se piden los datos', async () => {
    remember(
      { first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' },
      Date.now() - 91 * 24 * 60 * 60 * 1000,
    );
    await render();
    void cmp.start();
    await flush();

    expect(confirm).not.toHaveBeenCalled();
    expect(whatsappCheckout).not.toHaveBeenCalled();
    expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
    expect(guestModal().isOpen()).toBeTrue();
    expect(guestModal().form.controls.first_name.value || '').toBe('');
  });

  it('r7 m2 · «Tus datos» del checkout con nombre y celular válidos: el pedido sale directo, sin ventana', async () => {
    okClipboard();
    rememberGuestDraft({ first_name: 'Sara', last_name: 'Ruiz', phone: '3005556677' });
    await render();
    void cmp.start();
    await flush();

    expect(confirm).not.toHaveBeenCalled();
    expect(guestModal().isOpen()).toBeFalse();
    expect(whatsappCheckout).toHaveBeenCalledTimes(1);
    expect(whatsappCheckout.calls.mostRecent().args[0].guest_customer).toEqual(
      jasmine.objectContaining({ first_name: 'Sara', last_name: 'Ruiz', phone: '3005556677' }),
    );
    // Con la orden creada se recuerda y el borrador de la pestaña sobra.
    expect(sessionStorage.getItem(GUEST_DRAFT_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY) ?? '{}')).toEqual(
      jasmine.objectContaining({ first_name: 'Sara', phone: '3005556677' }),
    );
  });

  it('r7 m2 · «Tus datos» sin celular válido: la ventana sale prellenada y la orden espera su confirmación', async () => {
    okClipboard();
    rememberGuestDraft({ first_name: 'Sara', last_name: 'Ruiz', phone: '300' });
    await render();
    void cmp.start();
    await fixture.whenStable();

    expect(confirm).not.toHaveBeenCalled();
    expect(guestModal().isOpen()).toBeTrue();
    expect(guestModal().form.controls.first_name.value).toBe('Sara');
    expect(guestModal().form.controls.last_name.value).toBe('Ruiz');
    expect(guestModal().form.controls.phone.value).toBe('300');
    expect(whatsappCheckout).not.toHaveBeenCalled();

    // Completa el teléfono y confirma: la orden va con lo corregido.
    guestModal().completed.emit({ first_name: 'Sara', last_name: 'Ruiz', phone: '3009998877' });
    await flush();
    expect(whatsappCheckout.calls.mostRecent().args[0].guest_customer).toEqual(
      jasmine.objectContaining({ first_name: 'Sara', phone: '3009998877' }),
    );
    expect(sessionStorage.getItem(GUEST_DRAFT_STORAGE_KEY)).toBeNull();
  });

  it('r7 m2 · «Tus datos» sin nombre: la ventana sale prellenada con el celular', async () => {
    rememberGuestDraft({ phone: '3005556677' });
    await render();
    void cmp.start();
    await fixture.whenStable();

    expect(guestModal().isOpen()).toBeTrue();
    expect(guestModal().form.controls.phone.value).toBe('3005556677');
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });

  it('E2E D1 · el borrador de esta pestaña manda sobre lo recordado de otra persona', async () => {
    okClipboard();
    remember({ first_name: 'Ana', phone: '3001111111', email: 'a@x.com' });
    rememberGuestDraft({ first_name: 'Beto', phone: '3002222222' });
    await render();
    void cmp.start();
    await flush();

    expect(confirm).not.toHaveBeenCalled();
    const guest = whatsappCheckout.calls.mostRecent().args[0].guest_customer;
    expect(guest).toEqual(jasmine.objectContaining({ first_name: 'Beto', phone: '3002222222' }));
    expect(guest.email).toBeUndefined();
  });

  it('r7 m1 · pedido rechazado por el servidor: no queda nada recordado', async () => {
    await render();
    whatsappCheckout.and.returnValue(throwError(() => ({ error: { message: 'Sin stock' } })));
    void cmp.start();
    guestModal().completed.emit({ first_name: 'Luis', phone: '3001112233' });
    await flush();

    expect(whatsappCheckout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
  });

  it('r7 m1 · respuesta sin éxito: no queda nada recordado', async () => {
    await render();
    whatsappCheckout.and.returnValue(of({ success: false, data: null }));
    void cmp.start();
    guestModal().completed.emit({ first_name: 'Luis', phone: '3001112233' });
    await flush();

    expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
  });

  it('r7 m1 · «Sí, soy yo» con pedido exitoso renueva el plazo de lo recordado', async () => {
    okClipboard();
    const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
    remember({ first_name: 'Luis', phone: '3001112233' }, old);
    await render();
    void cmp.start();
    await flush();

    expect(whatsappCheckout).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY) ?? '{}');
    expect(saved.saved_at).toBeGreaterThan(old);
  });

  it('invitado con nombre pero sin teléfono: abre la ventana prellenada con lo que hay', async () => {
    remember({ first_name: 'Luis', phone: '12' });
    await render();
    void cmp.start();
    await fixture.whenStable();

    expect(guestModal().isOpen()).toBeTrue();
    expect(guestModal().form.controls.first_name.value).toBe('Luis');
    expect(guestModal().form.controls.phone.value).toBe('12');
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });

  it('lo escrito en la ventana se recuerda: la siguiente vez no la vuelve a abrir', async () => {
    okClipboard();
    await render();
    void cmp.start();
    guestModal().completed.emit({ first_name: 'Luis', phone: '3001112233', document_number: '123' });
    await flush();

    const saved = JSON.parse(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY) ?? '{}');
    expect(saved).toEqual({ first_name: 'Luis', phone: '3001112233', saved_at: jasmine.any(Number) });
  });

  it('con sesión: crea la orden por el endpoint, copia el pedido y abre wa.me de la tienda con ese texto', async () => {
    const writeText = okClipboard();
    await render({
      authenticated: true,
      customer: {
        first_name: 'Ana',
        last_name: 'Pérez',
        phone: '3109876543',
        address: { address_line1: 'Calle 10', address_line2: null, city: 'Bogotá', state_province: null },
      },
    });

    void cmp.start();
    await flush();

    expect(whatsappCheckout).toHaveBeenCalledTimes(1);
    expect(whatsappCheckout.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        items: [
          { product_id: 10, product_variant_id: undefined, quantity: 2, price_tier_id: 67, notes: 'sin caja' },
        ],
        guest_customer: undefined,
      }),
    );
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(sentUrl().startsWith('https://wa.me/573001234567?text=')).toBeTrue();
    expect(openSpy.calls.mostRecent().args[1]).toBe('_blank');
    const text = sentText();
    expect(writeText).toHaveBeenCalledOnceWith(text);
    expect(toast.success).toHaveBeenCalledWith(jasmine.any(String), 'Pedido copiado');
    expect(text.startsWith('Hola, soy *Ana Pérez*! Ya hice mi pedido en *Roku Shop* 🛒')).toBeTrue();
    expect(text).not.toContain('Bienvenido');
    expect(text).toContain('*Pedido:* ORD-2001');
    expect(text).toContain('  - Xbox Series X 1TB x2 — $3099000');
    expect(text).toContain('*Teléfono:* 3109876543');
    // r3 M2: sin tarifa elegida el envío queda por definir y el total no es final.
    expect(text).toContain('*Dirección:* Calle 10, Bogotá');
    expect(text).toContain('*Envío:* por definir con la tienda');
    expect(text).toContain('*Total (sin envío):* $3104000');
    expect(text).not.toContain('*Total:*');
    expect(text).not.toContain('*Motivo:*');
    expect(clearAllCart).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/account/orders', 41]);
  });

  it('r4 m3 · tienda solo con retiro: el pedido va con ese método y dice «Recoger en tienda» con su total', async () => {
    okClipboard();
    await render({
      authenticated: true,
      deliveryOptions: [{ method_id: 7, method_name: 'Recoger', delivery_type: 'pickup' }],
    });
    void cmp.start();
    await flush();

    expect(whatsappCheckout.calls.mostRecent().args[0].shipping_method_id).toBe(7);
    const text = sentText();
    expect(text).toContain('*Entrega:* Recoger en tienda');
    expect(text).toContain('*Total:* $3104000');
    expect(text).not.toContain('por definir');
  });

  /**
   * r6 m1 — Como comprador de una tienda que solo ofrece recoger y cobra el
   * retiro, quiero que el pedido por WhatsApp del carrito lleve esa tarifa
   * (el servidor la cobra), igual que «Recoger» en el checkout.
   */
  it('r6 m1 · tienda solo con retiro: cotiza el retiro con la dirección de la tienda y viaja su tarifa', async () => {
    okClipboard();
    await render({
      authenticated: true,
      deliveryOptions: [{ method_id: 7, method_name: 'Recoger', delivery_type: 'pickup' }],
      pickupEstimates: [
        { id: 90, method_id: 9, method_type: 'standard', cost: 8000 },
        { id: 70, method_id: 7, method_type: 'pickup', cost: 2000 },
      ],
    });
    void cmp.start();
    await flush();

    expect(getShippingEstimates).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ country_code: 'CO', city: 'Bogotá', state_province: 'Cundinamarca' }),
    );
    expect(whatsappCheckout.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ shipping_method_id: 7, shipping_rate_id: 70 }),
    );
    expect(sentText()).toContain('*Entrega:* Recoger en tienda');
  });

  it('r6 m1 · si no se puede cotizar el retiro, sigue con el método solo (como antes)', async () => {
    okClipboard();
    await render({
      authenticated: true,
      deliveryOptions: [{ method_id: 7, method_name: 'Recoger', delivery_type: 'pickup' }],
    });
    getStoreAddress.and.returnValue(throwError(() => new Error('offline')));
    void cmp.start();
    await flush();

    const request = whatsappCheckout.calls.mostRecent().args[0];
    expect(request.shipping_method_id).toBe(7);
    expect(request.shipping_rate_id).toBeUndefined();
    expect(sentText()).toContain('*Entrega:* Recoger en tienda');
  });

  it('r6 m1 · tienda con domicilio: no cotiza el retiro', async () => {
    okClipboard();
    await render({ authenticated: true });
    void cmp.start();
    await flush();
    expect(getStoreAddress).not.toHaveBeenCalled();
    expect(whatsappCheckout.calls.mostRecent().args[0].shipping_rate_id).toBeUndefined();
  });

  it('r4 m3 · si no se pueden leer las formas de entrega, sigue como «Envío por definir»', async () => {
    okClipboard();
    await render({ authenticated: true });
    getDeliveryOptions.and.returnValue(throwError(() => new Error('offline')));
    void cmp.start();
    await flush();

    expect(whatsappCheckout.calls.mostRecent().args[0].shipping_method_id).toBeUndefined();
    expect(sentText()).toContain('*Envío:* por definir con la tienda');
  });

  it('r3 M2 · solo servicios (sin envío): el total sí es final', async () => {
    okClipboard();
    await render({ authenticated: true, physical: false });
    void cmp.start();
    await flush();
    expect(sentText()).toContain('*Total:* $3104000');
    expect(sentText()).not.toContain('por definir');
    expect(getDeliveryOptions).not.toHaveBeenCalled();
  });

  it('invitado: primero pide sus datos; con ellos crea la orden, abre WhatsApp y lo lleva a su pedido', async () => {
    okClipboard();
    await render();
    void cmp.start();
    await fixture.whenStable();

    expect(guestModal().isOpen()).toBeTrue();
    expect(whatsappCheckout).not.toHaveBeenCalled();

    guestModal().completed.emit({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233', contact_consent: true });
    await flush();

    expect(whatsappCheckout.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        guest_customer: jasmine.objectContaining({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' }),
        contact_consent: true,
      }),
    );
    expect(sentText().startsWith('Hola, soy *Luis Gómez*!')).toBeTrue();
    expect(sentText()).toContain('*Teléfono:* 3001112233');
    expect(clearAllCart).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/pedido', 'tok-abc']);
  });

  it('invitado que cierra el modal sin datos: no se crea nada', async () => {
    await render();
    void cmp.start();
    guestModal().cancel();
    await flush();
    expect(whatsappCheckout).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('registro obligatorio sin sesión: abre el login y no crea la orden', async () => {
    await render({ requireRegistration: true });
    void cmp.start();
    await flush();
    expect(openLoginModal).toHaveBeenCalled();
    expect(guestModal().isOpen()).toBeFalse();
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });

  it('si el portapapeles falla, igual abre WhatsApp con el texto (sin «Pedido copiado»)', async () => {
    spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
      writeText: () => Promise.reject(new Error('NotAllowedError')),
    } as unknown as Clipboard);
    spyOn(document, 'execCommand').and.returnValue(false);
    await render({ authenticated: true });
    void cmp.start();
    await flush();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(sentText()).toContain('*Pedido:* ORD-2001');
    expect(toast.success).not.toHaveBeenCalledWith(jasmine.any(String), 'Pedido copiado');
  });

  it('si el navegador bloquea la ventana, avisa con el botón «Abrir WhatsApp» que la abre', async () => {
    okClipboard();
    await render({ authenticated: true });
    openSpy.and.returnValue(null);
    void cmp.start();
    await flush();
    const [, options] = (toast.warning as jasmine.Spy).calls.mostRecent().args;
    expect(options.title).toBe('Pedido creado');
    expect(options.action.label).toBe('Abrir WhatsApp');
    const url = sentUrl();
    options.action.onClick();
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(String(openSpy.calls.mostRecent().args[0])).toBe(url);
  });

  it('con adiciones sigue al checkout por el canal WhatsApp: el endpoint directo no las cobra', async () => {
    await render({ authenticated: true, items: [line({ options: { option_ids: [5] } })] });
    void cmp.start();
    expect(whatsappCheckout).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/checkout'], { queryParams: { channel: 'whatsapp' } });
  });

  it('con servicios por reservar también sigue al checkout por el canal WhatsApp', async () => {
    await render({ authenticated: true, bookable: true });
    void cmp.start();
    expect(whatsappCheckout).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/checkout'], { queryParams: { channel: 'whatsapp' } });
  });

  describe('r5 M1 · la ventana «Tus datos» exige un celular válido', () => {
    const modalEl = () => fixture.nativeElement as HTMLElement;
    const confirmButton = () =>
      Array.from(modalEl().querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Guardar y continuar'),
      ) as HTMLButtonElement;

    it('sin celular: «Guardar y continuar» deshabilitado y no se crea la orden', async () => {
      await render();
      void cmp.start();
      await fixture.whenStable();
      expect(guestModal().requirePhone()).toBeTrue();

      guestModal().form.patchValue({ first_name: 'Luis' });
      await fixture.whenStable();
      expect(confirmButton().disabled).toBeTrue();

      guestModal().continueWithData();
      await fixture.whenStable();
      await flush();
      expect(guestModal().isOpen()).toBeTrue();
      expect(guestModal().phoneError()).toBe('El celular es obligatorio para pedir por WhatsApp');
      expect(whatsappCheckout).not.toHaveBeenCalled();
    });

    it('celular inválido: el error se ve en el campo y no se crea la orden', async () => {
      await render();
      void cmp.start();
      await fixture.whenStable();

      guestModal().form.patchValue({ first_name: 'Luis', phone: '300 12' });
      await fixture.whenStable();
      expect(modalEl().textContent).toContain('Escribe un celular válido (al menos 7 dígitos)');
      expect(confirmButton().disabled).toBeTrue();

      guestModal().continueWithData();
      await flush();
      expect(whatsappCheckout).not.toHaveBeenCalled();
    });

    it('celular válido: confirma y crea el pedido con ese celular', async () => {
      okClipboard();
      await render();
      void cmp.start();
      await fixture.whenStable();

      guestModal().form.patchValue({ first_name: 'Luis', phone: '300 111 2233' });
      await fixture.whenStable();
      expect(confirmButton().disabled).toBeFalse();
      confirmButton().click();
      await flush();

      expect(whatsappCheckout.calls.mostRecent().args[0].guest_customer).toEqual(
        jasmine.objectContaining({ first_name: 'Luis', phone: '300 111 2233' }),
      );
      expect(navigate).toHaveBeenCalledWith(['/pedido', 'tok-abc']);
    });

    it('si el servidor aun así rechaza: mensaje claro y la ventana se reabre con lo escrito', async () => {
      await render();
      whatsappCheckout.and.returnValue(
        throwError(() => ({ error: { message: 'El número es obligatorio para comprar sin registro' } })),
      );
      void cmp.start();
      await fixture.whenStable();
      guestModal().form.patchValue({ first_name: 'Luis', last_name: 'Gómez', phone: '3001112233' });
      guestModal().contactConsent.set(false);
      guestModal().continueWithData();
      await flush();
      await fixture.whenStable();

      expect(toast.error).toHaveBeenCalledWith(
        'El número es obligatorio para comprar sin registro',
        'No se pudo procesar tu pedido',
      );
      expect(guestModal().isOpen()).toBeTrue();
      expect(guestModal().serverError()).toBe('El número es obligatorio para comprar sin registro');
      expect(modalEl().textContent).toContain('El número es obligatorio para comprar sin registro');
      expect(guestModal().form.controls.last_name.value).toBe('Gómez');
      expect(guestModal().form.controls.phone.value).toBe('3001112233');
      expect(guestModal().contactConsent.value()).toBeFalse();

      // Corrige y reintenta desde la misma ventana.
      whatsappCheckout.and.returnValue(of({ success: true, data: order }));
      okClipboard();
      guestModal().continueWithData();
      await flush();
      expect(whatsappCheckout).toHaveBeenCalledTimes(2);
      expect(guestModal().isOpen()).toBeFalse();
    });
  });

  it('r5 m2 · si el componente se destruye con la orden en vuelo, la orden termina: abre WhatsApp y navega', async () => {
    okClipboard();
    await render({ authenticated: true });
    let respond!: (value: unknown) => void;
    whatsappCheckout.and.returnValue(
      new Observable((sub) => {
        respond = (v) => {
          sub.next(v);
          sub.complete();
        };
      }),
    );
    void cmp.start();
    await flush();
    fixture.destroy();
    respond({ success: true, data: order });
    await flush();
    expect(openSpy).toHaveBeenCalled();
    expect(clearAllCart).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/account/orders', 41]);
  });

  /**
   * r6 m2 — Como comprador que tocó WhatsApp en el carrito y salió de la
   * página con el pedido en vuelo, quiero que tocar el botón de la barra no
   * cree un segundo pedido.
   */
  it('r6 m2 · con un pedido en vuelo y otra instancia montada, el segundo toque no crea otra orden', async () => {
    okClipboard();
    await render({ authenticated: true });
    let respond!: (value: unknown) => void;
    whatsappCheckout.and.returnValue(
      new Observable((sub) => {
        respond = (v) => {
          sub.next(v);
          sub.complete();
        };
      }),
    );
    void cmp.start();
    await flush();
    expect(storeUi.whatsappOrderInFlight()).toBeTrue();
    // Sale de /cart: la instancia que envió se destruye y el layout monta otra.
    fixture.destroy();
    const other = TestBed.createComponent(WhatsappDirectCheckoutComponent);
    other.detectChanges();
    expect(storeUi.whatsappDirectBusy()).toBeTrue();

    await other.componentInstance.start();
    storeUi.startWhatsappDirect();
    await flush();
    expect(whatsappCheckout).toHaveBeenCalledTimes(1);

    respond({ success: true, data: order });
    await flush();
    expect(storeUi.whatsappOrderInFlight()).toBeFalse();
    expect(storeUi.whatsappDirectBusy()).toBeFalse();
    other.destroy();
  });

  it('r6 m2 · si la orden falla, el «en curso» se libera y se puede reintentar', async () => {
    await render({ authenticated: true });
    whatsappCheckout.and.returnValue(throwError(() => ({ error: { message: 'Sin stock' } })));
    void cmp.start();
    await flush();
    expect(storeUi.whatsappOrderInFlight()).toBeFalse();
    void cmp.start();
    await flush();
    expect(whatsappCheckout).toHaveBeenCalledTimes(2);
  });

  it('error del servidor: avisa, no abre WhatsApp y permite reintentar', async () => {
    await render({ authenticated: true });
    whatsappCheckout.and.returnValue(throwError(() => ({ error: { message: 'Sin stock' } })));
    void cmp.start();
    await flush();
    expect(toast.error).toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(cmp.busy()).toBeFalse();
  });
});
