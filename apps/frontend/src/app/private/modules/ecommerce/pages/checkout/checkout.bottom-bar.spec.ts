import { provideZonelessChangeDetection, signal } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CountryService } from '../../../../../services/country.service';
import { AuthFacade, TenantFacade } from '../../../../../core/store';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AccountService } from '../../services/account.service';
import { Cart, CartItem, CartService } from '../../services/cart.service';
import { CheckoutService } from '../../services/checkout.service';
import { CheckoutComponent } from './checkout.component';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';

const line = (over: Record<string, unknown> = {}): CartItem =>
  ({
    id: 1,
    line_key: '10:0:0',
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    unit_price: 1549500,
    total_price: 3099000,
    tax_rate: 0.19,
    product: {
      name: 'Xbox Series X 1TB',
      slug: 'xbox',
      sku: 'X1',
      image_url: null,
      final_price: 1549500,
      product_type: 'physical',
    },
    ...over,
  }) as unknown as CartItem;

const service = (requires_booking = false) =>
  line({
    product: {
      name: 'Corte de cabello',
      slug: 'corte',
      sku: 'S1',
      image_url: null,
      final_price: 1549500,
      product_type: 'service',
      requires_booking,
    },
  });

/**
 * Barra fija del checkout en celular y tablet: cantidad, total del checkout,
 * «Ver detalle» y las mismas acciones de la botonera de escritorio.
 */
describe('CheckoutComponent — barra inferior con total y detalle', () => {
  let fixture: ComponentFixture<CheckoutComponent>;
  let cmp: CheckoutComponent;
  let el: HTMLElement;

  const render = async (
    items: CartItem[] = [line()],
    opts: {
      authenticated?: boolean;
      showTaxes?: boolean;
      cart?: Partial<Cart>;
      atConfirm?: boolean;
      /** Ajustes de WhatsApp de `ecommerce.checkout`. */
      whatsapp?: {
        whatsapp_checkout?: boolean;
        whatsapp_number?: string;
      };
    } = {},
  ) => {
    const cart = {
      id: 1,
      currency: 'COP',
      subtotal: 3099000,
      item_count: 2,
      items,
      ...opts.cart,
    } as Cart;
    const authenticated = opts.authenticated ?? false;
    TestBed.configureTestingModule({
      imports: [CheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
        {
          provide: CartService,
          useValue: {
            cart$: of(cart),
            cart: signal(cart),
            getCart: () => of(cart),
            getShippingEstimates: () => of(null),
            guestOrderAtAddi: () => null,
            forgetGuestOrderAtAddi: () => undefined,
            hasOnlyServices: () =>
              items.every((i) => i.product.product_type === 'service'),
            hasPhysicalItems: () =>
              items.some((i) => i.product.product_type !== 'service'),
            hasBookableServices: () =>
              items.some((i) => i.product.requires_booking === true),
            getBookableItems: () =>
              items.filter((i) => i.product.requires_booking === true),
          },
        },
        {
          provide: CheckoutService,
          useValue: {
            getInvoicingEligibility: () => of({ invoicing_enabled: false }),
            getPaymentMethods: () => of({ success: true, data: [] }),
            getDeliveryOptions: () => of({ success: true, data: [] }),
            getAddressScope: () => of({ success: true, data: null }),
            requiresPaymentReceiptFor: () => false,
            checkout: checkoutSpy,
            previewCouponDiscount: () =>
              of({ data: { valid: true, discount_amount: 99000 } }),
          },
        },
        {
          provide: AccountService,
          useValue: {
            getAddresses: () => of({ success: true, data: [] }),
            getProfile: () => of({ success: true, data: null }),
          },
        },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated$: of(authenticated),
            isAuthenticated: () => authenticated,
            user$: of(null),
            userName: () => null,
          },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: of(null),
            getCurrentDomainConfig: () => ({
              customConfig: {
                ecommerce: {
                  checkout: {
                    show_tax_breakdown: opts.showTaxes === true,
                    ...opts.whatsapp,
                  },
                },
              },
            }),
            getCurrentStore: () => null,
            getCurrentTenantConfig: () => null,
          },
        },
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
    fixture = TestBed.createComponent(CheckoutComponent);
    cmp = fixture.componentInstance;
    el = fixture.nativeElement as HTMLElement;
    if (opts.atConfirm) cmp.step.set(cmp.confirmStep);
    await settle();
  };

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const text = (node: Element | null) =>
    node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const query = <T extends HTMLElement = HTMLElement>(selector: string) =>
    el.querySelector<T>(selector);
  const bar = () => query('app-store-bottom-bar .cart-bar')!;
  const cta = () => query<HTMLButtonElement>('.cart-bar .cart-bar__cta')!;
  const amount = (node: Element | null) => text(node?.lastElementChild ?? null);

  /** Envío resuelto: lo que deja `selectShippingMethod` tras cotizar. */
  const withShipping = (cost: number) => {
    cmp.selected_delivery.set('pickup');
    cmp.selected_shipping_method_id = 1;
    cmp.selected_shipping_option_id = 1;
    cmp.shipping_options.set([{ id: 1, method_type: 'pickup' }]);
    cmp.shipping_cost.set(cost);
  };

  let checkoutSpy: jasmine.Spy;
  beforeEach(() => {
    spyOn(window, 'scrollTo');
    checkoutSpy = jasmine
      .createSpy('checkout')
      .and.returnValue(of({ success: true, data: { order_id: 99 } }));
  });

  it('plegada muestra cantidad, total, «Ver detalle», la acción y la flecha de volver', async () => {
    await render();
    expect(text(query('.cart-bar__count'))).toBe('2');
    expect(text(query('.cart-bar__total'))).toBe('$3099000');
    expect(text(bar())).toContain('Ver detalle');
    expect(text(cta())).toContain('Continuar');
    expect(query('.cart-bar__back')?.getAttribute('aria-label')).toBe(
      'Volver al carrito',
    );
    expect(el.querySelectorAll('.cart-bar').length).toBe(1);
  });

  it('con promoción, cupón y envío, la barra, el cajón y el resumen muestran el mismo total', async () => {
    await render([line()], {
      showTaxes: true,
      cart: { promotion_discount: 100000, promotional_subtotal: 2999000 },
    });
    withShipping(15000);
    cmp.coupon_code.set('AHORRA');
    cmp.couponPreviewAmount.set(99000);
    await settle();

    expect(cmp.shippingCostForTotal()).toBe(15000);
    const card = query('[data-testid="checkout-total"]');
    expect(amount(card)).toBe('$2915000');
    expect(text(query('.cart-bar__total'))).toBe('$2915000');

    query('.cart-bar__summary')!.click();
    await settle();
    const drawer = query('.sheet-drawer')!;
    expect(amount(drawer.querySelector('[data-testid="checkout-detail-total"]'))).toBe(
      '$2915000',
    );
    const breakdown = text(drawer.querySelector('.sheet-breakdown'));
    for (const row of [
      'Subtotal$2999000',
      'Descuento por promociones-$100000',
      'Cupón AHORRA-$99000',
      'Envío$15000',
      'Impuestos incluidos',
    ]) {
      expect(breakdown).toContain(row);
    }
  });

  it('el cajón lista los productos en solo lectura y dice «Pendiente» mientras no hay tarifa', async () => {
    await render();
    cmp.selected_delivery.set('home');
    await settle();
    query('.cart-bar__summary')!.click();
    await settle();
    const drawer = query('.sheet-drawer')!;
    expect(text(drawer)).toContain('Xbox Series X 1TB');
    expect(text(drawer)).toContain('EnvíoPendiente');
    expect(drawer.querySelector('[aria-label="Aumentar cantidad"]')).toBeNull();
    expect(drawer.querySelector('[title="Agregar nota"]')).toBeNull();
    // Cupón y notas por producto siguen en la tarjeta «Resumen».
    expect(query('.summary-card .summary-coupon')).not.toBeNull();
    expect(query('.summary-card [title="Agregar nota"]')).not.toBeNull();
  });

  it('el cajón se cierra con la X, con Escape y al tocar fuera', async () => {
    await render();
    const closers: Array<() => void> = [
      () => query('.sheet-close')!.click(),
      () =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
      () => query('.sheet-overlay')!.click(),
    ];
    for (const close of closers) {
      query('.cart-bar__summary')!.click();
      await settle();
      expect(query('.sheet-drawer')).not.toBeNull();
      close();
      await settle();
      expect(query('.sheet-drawer')).toBeNull();
    }
  });

  it('en cada paso la acción y el volver llaman a lo mismo que la botonera de escritorio', async () => {
    await render();
    const next = spyOn(cmp, 'nextStep').and.resolveTo();
    const place = spyOn(cmp, 'placeOrder');
    const prev = spyOn(cmp, 'prevStep');
    const toCart = spyOn(cmp, 'goToCart');
    withShipping(0);

    for (const step of [1, cmp.paymentStep, cmp.confirmStep]) {
      cmp.step.set(step);
      await settle();
      for (const spy of [next, place, prev, toCart]) spy.calls.reset();

      const desktop = Array.from(
        el.querySelectorAll<HTMLButtonElement>('.checkout-actions button'),
      );
      const calls = () =>
        [next, place, prev, toCart].map((spy) => spy.calls.count());
      expect(cta().disabled).toBe(desktop[1].disabled);
      expect(cta().disabled).toBe(false);

      desktop.forEach((button) => button.click());
      const expected = calls();
      cta().click();
      query('.cart-bar__back')!.click();
      expect(calls()).toEqual(expected.map((n) => n * 2));
      expect(text(query('.cart-bar__total'))).toBe('$3099000');
      expect(text(bar())).toContain('Ver detalle');
    }
    expect(query('.cart-bar__back')?.getAttribute('aria-label')).toBe('Anterior');
  });

  it('sin dirección: muestra el aviso encima de la barra y «Continuar» guía en vez de apagarse', async () => {
    await render();
    cmp.selected_delivery.set('home');
    cmp.map_failed.set(true);
    await settle();
    const reason = cmp.shippingBlockedReason();
    expect(reason).toBeTruthy();
    expect(text(query('.cart-bar .checkout-block-reason'))).toBe(reason!);
    expect(cta().disabled).toBe(false);
  });

  it('falta la ciudad y su lista llega después: dice que falta y «Continuar» guía', async () => {
    await render();
    let deliver!: (cities: never[]) => void;
    spyOn(TestBed.inject(CountryService), 'getCitiesByDepartment').and.returnValue(
      new Promise((resolve) => (deliver = resolve as never)) as never,
    );
    spyOn(cmp, 'hasQuotableLocation' as never).and.returnValue(true as never);
    spyOn(cmp, 'refreshShippingQuote' as never).and.resolveTo(undefined as never);
    cmp.use_new_address.set(true);
    cmp.selected_delivery.set('home');
    const form = cmp.address_form;
    form.get('state_province')!.enable();
    form.patchValue({ address_line1: 'Calle 10 # 20-30', phone_number: '3001234567' });
    form.get('state_province')!.setValue('5');
    await settle();
    deliver([{ id: 1, name: 'Medellín' }] as never[]);
    await settle();
    // La lista entra en la primera espera; la segunda repinta el botón.
    await settle();

    expect(form.get('city')!.enabled).toBe(true);
    expect(cmp.shippingBlockedReason()).toContain('Completa tu dirección');
    expect(cta().disabled).toBe(false);
  });

  it('cambiar de departamento borra la ciudad anterior y «Continuar» vuelve a guiar', async () => {
    await render();
    spyOn(TestBed.inject(CountryService), 'getCitiesByDepartment').and.callFake(
      ((dep: number) =>
        Promise.resolve(dep === 5 ? [{ id: 1, name: 'Medellín' }] : [{ id: 2, name: 'Chía' }])) as never,
    );
    spyOn(cmp, 'hasQuotableLocation' as never).and.returnValue(true as never);
    spyOn(cmp, 'refreshShippingQuote' as never).and.resolveTo(undefined as never);
    spyOn(cmp, 'loadShippingOptions');
    cmp.use_new_address.set(true);
    cmp.selected_delivery.set('home');
    const form = cmp.address_form;
    form.get('state_province')!.enable();
    form.patchValue({ address_line1: 'Calle 10 # 20-30', phone_number: '3001234567' });
    form.get('state_province')!.setValue('5');
    await settle();
    form.get('city')!.setValue('1');
    form.get('state_province')!.setValue('5');
    await settle();
    expect(form.get('city')!.value).toBe('1');

    form.get('state_province')!.setValue('25');
    await settle();
    await settle();

    expect(form.get('city')!.value).toBe('');
    expect(cmp.shippingBlockedReason()).toContain('Completa tu dirección');
    expect(cta().disabled).toBe(false);
  });

  it('con la dirección completa, mientras calcula el envío sigue deshabilitado', async () => {
    await render();
    cmp.use_new_address.set(false);
    cmp.selected_address_id.set(7);
    cmp.selected_delivery.set('home');
    spyOn(cmp, 'hasQuotableLocation' as never).and.returnValue(true as never);
    spyOn(cmp, 'refreshShippingQuote' as never).and.resolveTo(undefined as never);
    await settle();
    expect(cmp.primaryAction().disabled).toBe(true);
  });

  it('mientras confirma: botón en carga y deshabilitado', async () => {
    await render();
    cmp.step.set(cmp.confirmStep);
    cmp.is_submitting.set(true);
    await settle();
    expect(cta().disabled).toBe(true);
    expect(cta().querySelector('.cart-bar__spinner')).not.toBeNull();
    expect(text(cta())).toBe('Procesando...');
  });

  it('carrito solo de servicios: sin envío en el cajón y con su acción de reserva', async () => {
    await render([service(true)], { atConfirm: true });
    expect(cta().getAttribute('aria-label')).toBe('Confirmar Reserva');
    query('.cart-bar__summary')!.click();
    await settle();
    expect(text(query('.sheet-breakdown'))).not.toContain('Envío');
    expect(text(query('.cart-bar__total'))).toBe('$3099000');
  });

  it('con Wompi la acción es pagar', async () => {
    await render([line()], { authenticated: true });
    cmp.isWompiPayment.set(true);
    cmp.step.set(cmp.confirmStep);
    await settle();
    expect(cta().getAttribute('aria-label')).toBe('Pagar con Wompi');
  });

  /**
   * QUI-1543 · Como comprador, quiero un solo camino para pedir, que cada paso
   * me lleve a lo que sigue y que tocar de más nunca haga otro pedido.
   */
  describe('pedir sin enredos', () => {
    const waOn = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
    const CASH = { id: 3, type: 'cash', name: 'Efectivo', provider: 'cash' };
    const TRANSFER = { id: 4, type: 'bank_transfer', name: 'Transferencia', provider: 'bank_transfer' };
    const methods = (...list: object[]) => cmp.payment_methods.set(list as never);

    it('con WhatsApp activo no hay otro botón para pedir: en todos los pasos solo volver y seguir', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      withShipping(0);
      for (const step of [1, cmp.paymentStep, cmp.confirmStep]) {
        cmp.step.set(step);
        await settle();
        expect(text(query('.checkout-actions'))).not.toContain('WhatsApp');
        expect(text(bar())).not.toContain('WhatsApp');
        expect(el.querySelectorAll('.checkout-actions button').length).toBe(2);
      }
    });

    it('Confirmar muestra productos y total en el contenido, sin tener que abrir el detalle', async () => {
      await render([line()], { authenticated: true });
      withShipping(5000);
      cmp.step.set(cmp.confirmStep);
      await settle();
      const order = text(query('[data-testid="confirm-order"]'));
      expect(order).toContain('Xbox Series X 1TB');
      expect(order).toContain('$3104000');
    });

    it('«Continuar con comprobante» lleva directo a Confirmar, enfoca ese contenido y no confirma el pedido', async () => {
      await render([line()], { authenticated: true });
      withShipping(0);
      methods(CASH, TRANSFER);
      cmp.selected_payment_method_id.set(TRANSFER.id);
      cmp.step.set(cmp.paymentStep);
      cmp.show_payment_instructions_modal.set(true);
      await settle();
      const scroll = spyOn(Element.prototype, 'scrollIntoView');

      cmp.onPaymentInstructionsConfirmed();
      await wait(80);
      await settle();

      expect(cmp.show_payment_instructions_modal()).toBeFalse();
      expect(cmp.step()).toBe(cmp.confirmStep);
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Confirmar');
      expect(scroll.calls.mostRecent().object as unknown).toBe(document.activeElement);
      expect(scroll.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ block: 'start' }));
      expect(checkoutSpy).not.toHaveBeenCalled();
    });

    it('tocar «Continuar» dos veces avanza un solo paso', async () => {
      await render([line()], { authenticated: true });
      withShipping(0);
      cmp.step.set(1);
      const advance = spyOn(cmp, 'runNextStep' as never).and.resolveTo(undefined as never);
      await Promise.all([cmp.nextStep(), cmp.nextStep()]);
      expect(advance).toHaveBeenCalledTimes(1);
    });

    it('tocar «Confirmar» varias veces crea un solo pedido y lleva a la página del pedido sin abrir WhatsApp', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      const open = spyOn(window, 'open');
      const created = new Subject<unknown>();
      checkoutSpy.and.returnValue(created);
      withShipping(0);
      methods(CASH);
      cmp.selected_payment_method_id.set(CASH.id);
      cmp.step.set(cmp.confirmStep);

      cmp.placeOrder();
      cmp.placeOrder();
      created.next({ success: true, data: { order_id: 99 } });
      cmp.placeOrder();
      expect(checkoutSpy).toHaveBeenCalledTimes(1);
      expect(checkoutSpy.calls.mostRecent().args[0].channel).toBeUndefined();

      await wait(1050);
      expect(navigate).toHaveBeenCalledOnceWith(['/account/orders', 99], { queryParams: { success: true } });
      expect(open).not.toHaveBeenCalled();
    });

    it('un toque tardío, con la página del pedido aún cargando o si no abrió, no crea otro pedido', async () => {
      await render([line()], { authenticated: true });
      let opened!: (ok: boolean) => void;
      let failed!: (err: Error) => void;
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.returnValue(
        new Promise<boolean>((_, reject) => (failed = reject)),
      );
      checkoutSpy.and.returnValue(of({ success: true, data: { order_id: 99 } }));
      withShipping(0);
      methods(CASH);
      cmp.selected_payment_method_id.set(CASH.id);
      cmp.step.set(cmp.confirmStep);

      cmp.placeOrder();
      await wait(1050);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(cmp.showOrderSuccessOverlay()).toBeTrue();
      cmp.placeOrder();
      expect(checkoutSpy).toHaveBeenCalledTimes(1);

      // Sin internet: la página no cargó. Otro toque vuelve a abrirla.
      failed(new Error('chunk'));
      await wait(0);
      expect(cmp.showOrderSuccessOverlay()).toBeFalse();
      navigate.and.returnValue(new Promise<boolean>((resolve) => (opened = resolve)));
      cmp.placeOrder();
      await wait(1050);
      expect(navigate).toHaveBeenCalledTimes(2);
      expect(navigate.calls.mostRecent().args[0]).toEqual(['/account/orders', 99]);
      expect(checkoutSpy).toHaveBeenCalledTimes(1);
      opened(true);
    });

    it('con Wompi, cerrar la ventana y volver a pagar usa el mismo pedido; si cambió la compra, no', async () => {
      await render([line()], { authenticated: true });
      const prepare = jasmine.createSpy('prepareWompiPayment').and.returnValue(of({ data: {} }));
      (TestBed.inject(CheckoutService) as unknown as Record<string, unknown>)['prepareWompiPayment'] = prepare;
      const widget = spyOn(cmp, 'openWompiWidget').and.callFake(async () => {
        cmp.wompiWidgetLoading.set(false);
      });
      checkoutSpy.and.returnValue(of({ success: true, data: { order_id: 99, total: 5000 } }));
      withShipping(0);
      methods({ id: 5, type: 'wompi', name: 'Wompi', provider: 'wompi' });
      cmp.selected_payment_method_id.set(5);
      cmp.isWompiPayment.set(true);
      cmp.step.set(cmp.confirmStep);

      cmp.placeOrder();
      cmp.placeOrder();
      expect(checkoutSpy).toHaveBeenCalledTimes(1);
      expect(prepare.calls.allArgs().map((args) => args[0])).toEqual([99, 99]);
      expect(widget).toHaveBeenCalledTimes(2);

      // Cambió la compra: es otro pedido.
      cmp.notes.set('Sin cebolla');
      cmp.placeOrder();
      expect(checkoutSpy).toHaveBeenCalledTimes(2);
    });

    it('la forma de pago se elige con el teclado y la lee un lector de pantalla', async () => {
      await render([line()], { authenticated: true });
      withShipping(0);
      methods(CASH, TRANSFER);
      cmp.selected_payment_method_id.set(null);
      cmp.step.set(cmp.paymentStep);
      await settle();
      const card = query('[data-guide="payment"] [role="radio"]')!;
      expect(card.tabIndex).toBe(0);
      expect(card.getAttribute('aria-checked')).toBe('false');
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await settle();
      expect(cmp.selected_payment_method_id()).toBe(CASH.id);
      expect(card.getAttribute('aria-checked')).toBe('true');
    });

    it('sin forma de pago elegida, «Continuar» lo dice, la resalta y no avanza', async () => {
      await render([line()], { authenticated: true });
      withShipping(0);
      methods(CASH, TRANSFER);
      cmp.selected_payment_method_id.set(null);
      cmp.step.set(cmp.paymentStep);
      await settle();
      await cmp.nextStep();
      await wait(10);
      await settle();
      expect(text(query('.error-message[role="alert"]'))).toBe('Elige el método de pago para continuar.');
      expect(query('[data-guide="payment"]')!.classList).toContain('guide-highlight');
      expect(cmp.step()).toBe(cmp.paymentStep);
    });

    it('tienda sin formas de pago: lo dice en vez de dejar la lista vacía', async () => {
      await render([line()], { authenticated: true });
      withShipping(0);
      cmp.step.set(cmp.paymentStep);
      await settle();
      expect(query('[data-testid="checkout-no-payment-methods"]')).not.toBeNull();
      expect(query('[data-testid="checkout-agree-payment"]')).toBeNull();
    });

    it('si las formas de pago no cargan, no culpa a la tienda y deja reintentar', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      const service = TestBed.inject(CheckoutService);
      const load = spyOn(service, 'getPaymentMethods').and.returnValue(throwError(() => new Error('red')));
      withShipping(0);
      cmp.loadPaymentMethods('delivery');
      cmp.step.set(cmp.paymentStep);
      await settle();
      expect(query('[data-testid="checkout-no-payment-methods"]')).toBeNull();
      expect(query('[data-testid="checkout-agree-payment"]')).toBeNull();

      load.and.returnValue(of({ success: true, data: [CASH, TRANSFER] }) as never);
      query('[data-testid="checkout-payment-methods-retry"] button')!.click();
      await settle();
      expect(load.calls.mostRecent().args[0]).toBe('delivery');
      expect(query('[data-testid="checkout-payment-methods-error"]')).toBeNull();
      expect(query('[data-guide="payment"] [role="radio"]')).not.toBeNull();
    });

    it('si se pierde la respuesta, reintentar la misma compra repite la clave; si cambió, no', async () => {
      await render([line()], { authenticated: true });
      checkoutSpy.and.returnValue(throwError(() => new Error('red')));
      withShipping(0);
      methods(CASH);
      cmp.selected_payment_method_id.set(CASH.id);
      cmp.step.set(cmp.confirmStep);
      const attempt = async () => {
        cmp.placeOrder();
        await wait(0);
        return checkoutSpy.calls.mostRecent().args[2] as string;
      };
      const first = await attempt();
      expect(first).toBeTruthy();
      expect(await attempt()).toBe(first);
      cmp.notes.set('Sin cebolla');
      expect(await attempt()).not.toBe(first);
      expect(checkoutSpy).toHaveBeenCalledTimes(3);
    });

    it('sin formas de pago pero con WhatsApp: deja pedir, acordar el pago y conserva el envío', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      checkoutSpy.and.returnValue(of({ success: true, data: { order_id: 99 } }));
      cmp.loadPaymentMethods('delivery');
      withShipping(5000);
      cmp.selected_shipping_method_id = 2;
      cmp.selected_shipping_option_id = 21;
      cmp.step.set(cmp.paymentStep);
      await settle();
      expect(query('[data-testid="checkout-agree-payment"]')).not.toBeNull();
      await cmp.nextStep();
      await settle();
      expect(cmp.step()).toBe(cmp.confirmStep);
      expect(query('[data-testid="confirm-agree-payment"]')).not.toBeNull();
      expect(checkoutSpy).not.toHaveBeenCalled();

      cmp.placeOrder();
      const request = checkoutSpy.calls.mostRecent().args[0];
      expect(request).toEqual(
        jasmine.objectContaining({ channel: 'whatsapp', pending_payment_agreement: true, shipping_rate_id: 21 }),
      );
      expect(request.payment_method_id).toBeUndefined();
    });

    describe('la tienda no llega a la dirección', () => {
      const uncovered = async (whatsapp?: typeof waOn) => {
        await render([line()], { whatsapp, authenticated: true });
        cmp.selected_delivery.set('home');
        cmp.shipping_coverage.set('none');
        await settle();
      };
      const offer = () => query('[data-testid="checkout-coverage-fallback"]');

      it('con WhatsApp activo ofrece pedir igual y acordar el envío; crea un solo pedido con envío por asignar', async () => {
        await uncovered(waOn);
        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        const open = spyOn(window, 'open');
        expect(offer()).not.toBeNull();
        cmp.offerCoverageFallback();
        expect(cmp.show_whatsapp_fallback_modal()).toBeTrue();
        expect(cmp.whatsapp_fallback_reason()).toBe('coverage');

        spyOn(cmp, 'hasDeliveryAddress' as never).and.returnValue(true as never);
        spyOn(cmp, 'resolveShippingAddressForRequest' as never).and.returnValue({ shipping_address_id: 8 } as never);
        cmp.onWhatsappFallbackConfirm();
        cmp.onWhatsappFallbackConfirm();
        expect(checkoutSpy).toHaveBeenCalledTimes(1);
        expect(checkoutSpy.calls.mostRecent().args[0]).toEqual(
          jasmine.objectContaining({ pending_shipping_assignment: true, shipping_address_id: 8 }),
        );
        expect(cmp.showOrderSuccessOverlay()).toBeTrue();
        expect(open).not.toHaveBeenCalled();
      });

      it('con un servicio con cita: sin horario no lo ofrece; con horario, la cita viaja en el pedido', async () => {
        await render([line(), service(true)], { whatsapp: waOn, authenticated: true });
        cmp.selected_delivery.set('home');
        cmp.shipping_coverage.set('none');
        await settle();
        expect(offer()).toBeNull();

        const booking = { product_id: 10, date: '2027-01-10', start_time: '10:00', end_time: '10:30' };
        cmp.bookingSelections.set(new Map([['10:base', booking]]));
        await settle();
        expect(offer()).not.toBeNull();

        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        spyOn(cmp, 'hasDeliveryAddress' as never).and.returnValue(true as never);
        spyOn(cmp, 'resolveShippingAddressForRequest' as never).and.returnValue({ shipping_address_id: 8 } as never);
        cmp.onWhatsappFallbackConfirm();
        expect(checkoutSpy.calls.mostRecent().args[0].bookings).toEqual([booking]);
      });

      it('sin WhatsApp activo no lo ofrece', async () => {
        await uncovered();
        expect(offer()).toBeNull();
      });
    });
  });

  describe('la tarifa cambió mientras pagaba', () => {
    const PRIMARY = {
      id: 7, address_line1: 'Calle Principal 1', address_line2: null,
      city: 'Bogotá', state_province: 'Cundinamarca', country_code: 'CO',
      phone_number: '3000000001', is_primary: true, type: 'shipping',
      latitude: 4.65, longitude: -74.05,
    };
    const CHOSEN = {
      id: 8, address_line1: 'Carrera Elegida 99', address_line2: 'Apto 2',
      city: 'Chía', state_province: 'Cundinamarca', country_code: 'CO',
      phone_number: '3000000002', is_primary: false, type: 'shipping',
      latitude: 4.86, longitude: -74.03,
    };
    let refreshQuote: jasmine.Spy;
    const quoteKey = () =>
      (cmp as unknown as { shipping_quote_key: { (): string | null; set(v: string | null): void } })
        .shipping_quote_key;
    const addressKey = () =>
      (cmp as unknown as { currentAddressKey: () => string | null }).currentAddressKey();

    const setup = async () => {
      await render([line()], { authenticated: true });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      refreshQuote = spyOn(cmp, 'refreshShippingQuote' as never).and.resolveTo(undefined as never);
      cmp.addresses.set([PRIMARY, CHOSEN] as never);
      cmp.use_new_address.set(false);
      cmp.selected_address_id.set(CHOSEN.id);
      cmp.selected_delivery.set('home');
      cmp.selected_shipping_method_id = 2;
      cmp.selected_shipping_option_id = 21;
      // La tarifa elegida es la de ESTA dirección (ya cotizada).
      quoteKey().set(addressKey());
      await settle();
    };
    const rejection = (error_code: string, details?: object) =>
      throwError(() => new HttpErrorResponse({
        status: 400,
        error: { error_code, details, message: 'La tarifa de envío seleccionada ya no cubre tu dirección' },
      }));
    /** La cotización real, con las opciones que da la tienda. */
    const quoteWith = (options: object[]) => {
      refreshQuote.and.callThrough();
      return spyOn(TestBed.inject(CartService), 'getShippingEstimates').and.returnValue(of(options));
    };
    const option = (id: number, cost: number) => ({
      id, cost, method_id: id === 21 ? 2 : 3, method_type: 'delivery', method_name: `Envío ${id}`,
    });
    const atConfirm = async () => {
      await setup();
      cmp.selected_payment_method_id.set(3);
      cmp.step.set(cmp.confirmStep);
      cmp.shipping_cost.set(5000);
    };
    /** La tienda ahora ofrece otra tarifa. */
    const newRate = async (key: string) => {
      expect(cmp.selected_shipping_option_id).toBeNull();
      expect(cmp.is_submitting()).toBeTrue();
      cmp.selected_shipping_method_id = 3;
      cmp.selected_shipping_option_id = 33;
      cmp.shipping_cost.set(9000);
      quoteKey().set(key);
    };

    it('recotiza sola, muestra el pago con el envío nuevo y la siguiente confirmación lo lleva', async () => {
      await atConfirm();
      refreshQuote.and.callFake(newRate);
      checkoutSpy.and.returnValue(rejection('ECOM_CHECKOUT_003'));
      cmp.placeOrder();
      await settle();

      expect(refreshQuote).toHaveBeenCalledOnceWith(addressKey() as never);
      expect(cmp.step()).toBe(cmp.paymentStep);
      expect(cmp.shipping_cost()).toBe(9000);
      expect(cmp.is_submitting()).toBeFalse();
      expect(cmp.error_message()).toContain('El envío cambió mientras pagabas');

      cmp.placeOrder();
      expect(checkoutSpy.calls.mostRecent().args[0].shipping_rate_id).toBe(33);
    });

    it('solo subió el costo: conserva la tarifa elegida, muestra el valor nuevo y la siguiente confirmación lo lleva', async () => {
      await atConfirm();
      quoteWith([option(33, 4000), option(21, 9000)]);
      checkoutSpy.and.returnValue(rejection('ECOM_CHECKOUT_003', {
        shipping_rate_id: 21, shipping_cost: 9000, products_gross: 10000,
      }));
      cmp.placeOrder();
      expect(checkoutSpy.calls.mostRecent().args[0].quoted_shipping_cost).toBe(5000);
      await settle();

      expect(cmp.selected_shipping_option_id).toBe(21);
      expect(cmp.shipping_cost()).toBe(9000);
      expect(cmp.step()).toBe(cmp.paymentStep);
      expect(cmp.error_message()).toContain('El envío cambió mientras pagabas');

      cmp.selected_payment_method_id.set(3);
      await wait(0);
      cmp.placeOrder();
      expect(checkoutSpy.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ shipping_rate_id: 21, quoted_shipping_cost: 9000 }),
      );
    });

    it('carrito con precio viejo: recotiza con el valor vigente y no repite el rechazo', async () => {
      await atConfirm();
      cmp.shipping_cost.set(0);
      // La cotización sigue diciendo «gratis»: manda lo que el servidor cobra.
      const estimates = quoteWith([option(21, 0)]);
      checkoutSpy.and.returnValue(rejection('ECOM_CHECKOUT_003', {
        shipping_rate_id: 21, shipping_cost: 9000, products_gross: 48000,
      }));
      cmp.placeOrder();
      await settle();

      expect(estimates.calls.mostRecent().args[1]).toBe(48000);
      expect(cmp.shipping_cost()).toBe(9000);
      expect(cmp.shipping_options()[0].cost).toBe(9000);
      cmp.selected_payment_method_id.set(3);
      await wait(0);
      cmp.placeOrder();
      expect(checkoutSpy.calls.mostRecent().args[0].quoted_shipping_cost).toBe(9000);
    });

    it('misma tarifa al mismo costo: no dice que el envío cambió', async () => {
      await atConfirm();
      quoteWith([option(21, 5000)]);
      checkoutSpy.and.returnValue(rejection('ECOM_CHECKOUT_003'));
      cmp.placeOrder();
      await settle();
      expect(cmp.error_message()).toContain('No pudimos confirmar este envío');
      expect(cmp.error_message()).not.toContain('El envío cambió');
    });

    it('si ya no hay envío a esa dirección, vuelve a la entrega y lo dice', async () => {
      await atConfirm();
      refreshQuote.and.callFake(async () => cmp.shipping_coverage.set('none'));
      checkoutSpy.and.returnValue(rejection('ECOM_CHECKOUT_003'));
      cmp.placeOrder();
      await settle();
      expect(cmp.step()).toBe(1);
      expect(cmp.error_message()).toContain('No hay envío a domicilio para esta dirección');
    });

    it('un rechazo por otra cosa no recotiza ni mueve al comprador', async () => {
      await atConfirm();
      checkoutSpy.and.returnValue(rejection('ECOM_CART_003'));
      cmp.placeOrder();
      await settle();
      expect(refreshQuote).not.toHaveBeenCalled();
      expect(cmp.step()).toBe(cmp.confirmStep);
      expect(cmp.selected_shipping_option_id).toBe(21);
    });
  });

  describe('celular angosto', () => {
    const frame = window.frameElement as HTMLElement | null;
    const frameWidth = frame?.style.width ?? '';
    afterEach(() => {
      if (frame) frame.style.width = frameWidth;
    });

    for (const width of [360, 390]) {
      for (const atConfirm of [false, true]) {
        const mode = atConfirm ? 'Confirmar' : 'Continuar';
        it(`a ${width} px con «${mode}» ni el total ni el botón principal se cortan`, async () => {
          if (!frame) {
            pending('Karma no corre en iframe: no se puede fijar el ancho');
            return;
          }
          frame.style.width = `${width}px`;
          await render([line()], { atConfirm });
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          const total = query('.cart-bar__total')!;
          const button = cta();
          expect(window.innerWidth).toBe(width);
          expect(text(button)).toContain(mode);
          expect(total.scrollWidth).toBeLessThanOrEqual(total.clientWidth);
          expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
          for (const node of [button, total]) {
            expect(node.getBoundingClientRect().right).toBeLessThanOrEqual(
              bar().getBoundingClientRect().right + 0.5,
            );
          }
        });
      }
    }
  });
});
