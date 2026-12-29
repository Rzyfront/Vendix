import { provideZonelessChangeDetection, signal } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { Observable, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CountryService } from '../../../../../services/country.service';
import { AuthFacade, TenantFacade } from '../../../../../core/store';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AccountService } from '../../services/account.service';
import { Cart, CartItem, CartService } from '../../services/cart.service';
import { CheckoutService } from '../../services/checkout.service';
import { CheckoutComponent } from './checkout.component';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import {
  GUEST_CONTACT_STORAGE_KEY,
  GUEST_DRAFT_STORAGE_KEY,
  readGuestContact,
  readGuestDraft,
} from '../../utils/guest-contact-memory.util';
import { StoreUiService } from '../../services/store-ui.service';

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
        whatsapp_pitch?: string;
      };
      /** `?channel=` con el que se entra al checkout. */
      channel?: string;
      /** Nombre de la cuenta con sesión (`AuthFacade.userName`). */
      userName?: string | null;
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
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(
              convertToParamMap(opts.channel ? { channel: opts.channel } : {}),
            ),
          },
        },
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
            whatsappCheckout: whatsappCheckoutSpy,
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
            userName: () => opts.userName ?? null,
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
  let whatsappCheckoutSpy: jasmine.Spy;
  beforeEach(() => {
    spyOn(window, 'scrollTo');
    whatsappCheckoutSpy = jasmine.createSpy('whatsappCheckout').and.returnValue(
      of({
        success: true,
        data: {
          order_id: 77,
          order_number: 'ORD-0077',
          total: 3104000,
          shipping_cost: 5000,
          state: 'pending_payment',
          message: 'ok',
          items: [
            { name: 'Xbox Series X 1TB', variant_sku: null, quantity: 2, unit_price: 1549500, total_price: 3099000 },
          ],
        },
      }),
    );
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
  // Hotfix: «Continuar por WhatsApp» también dentro del checkout (#2009 solo
  // lo puso en la barra del carrito). Misma regla: activo Y con número.
  describe('«Continuar por WhatsApp»', () => {
    const waOn = { whatsapp_checkout: true, whatsapp_number: '3001234567' };
    const barWa = () =>
      query<HTMLButtonElement>('.cart-bar [data-testid="checkout-bar-whatsapp"]');
    const deskWa = () => query('.checkout-actions [data-testid="checkout-whatsapp"]');

    it('activo y con número: aparece en la barra y en la botonera en todos los pasos', async () => {
      await render([line()], { whatsapp: waOn });
      withShipping(0);
      for (const step of [1, cmp.paymentStep, cmp.confirmStep]) {
        cmp.step.set(step);
        await settle();
        expect(barWa()).withContext(`paso ${step}`).not.toBeNull();
        expect(barWa()!.getAttribute('aria-label')).toBe('Continuar por WhatsApp');
        expect(deskWa()).withContext(`paso ${step}`).not.toBeNull();
        expect(text(deskWa())).toContain('Continuar por WhatsApp');
        // El botón principal sigue ahí.
        expect(cta()).not.toBeNull();
      }
    });

    for (const [name, whatsapp] of [
      ['activo sin número', { whatsapp_checkout: true }],
      ['activo con el número en blanco', { whatsapp_checkout: true, whatsapp_number: '  ' }],
      ['con número pero sin activar', { whatsapp_checkout: false, whatsapp_number: '3001234567' }],
      ['sin configuración', undefined],
    ] as const) {
      it(`${name}: no aparece`, async () => {
        await render([line()], { whatsapp });
        expect(cmp.canSwitchToWhatsapp()).toBeFalse();
        expect(barWa()).toBeNull();
        expect(deskWa()).toBeNull();
        expect(text(el)).not.toContain('Continuar por WhatsApp');
      });
    }

    it('ya en el canal WhatsApp: no se duplica y «Confirmar» dice que va por WhatsApp', async () => {
      await render([line()], { whatsapp: waOn, channel: 'whatsapp', atConfirm: true });
      expect(barWa()).toBeNull();
      expect(deskWa()).toBeNull();
      expect(cta().getAttribute('aria-label')).toBe('Confirmar por WhatsApp');
    });

    // Botón principal de la botonera de escritorio (el que dice el rótulo).
    const deskConfirm = (label: string) =>
      Array.from(
        el.querySelectorAll<HTMLButtonElement>('.checkout-actions button'),
      ).find((button) => text(button).includes(label)) ?? null;

    it('«Confirmar por WhatsApp» lleva el logo de marca en la barra, su cajón y la botonera', async () => {
      await render([line()], { whatsapp: waOn, channel: 'whatsapp', atConfirm: true });
      query('.cart-bar__summary')!.click();
      await settle();
      const sheetCta = query<HTMLButtonElement>('[data-testid="order-sheet-cta"]');
      const desk = deskConfirm('Confirmar por WhatsApp');
      for (const [where, button] of [
        ['barra', cta()],
        ['cajón', sheetCta],
        ['escritorio', desk],
      ] as const) {
        expect(button).withContext(where).not.toBeNull();
        expect(button!.querySelector('app-whatsapp-logo svg'))
          .withContext(where)
          .not.toBeNull();
        expect(button!.querySelector('svg.lucide')).withContext(where).toBeNull();
      }
    });

    it('fuera del canal WhatsApp «Confirmar Pedido» sigue con su ícono de check', async () => {
      await render([line()], { whatsapp: waOn, atConfirm: true });
      const desk = deskConfirm('Confirmar Pedido');
      for (const button of [cta(), desk]) {
        expect(button).not.toBeNull();
        expect(button!.querySelector('app-whatsapp-logo')).toBeNull();
        expect(button!.querySelector('app-icon')).not.toBeNull();
      }
    });

    /** Línea con adiciones: no cabe en el pedido directo, sigue por el canal. */
    const withOptions = () => line({ options: { option_ids: [5] } });

    it('con adiciones, el aviso al cambiar de canal dice que el pedido se abrirá en WhatsApp', async () => {
      await render([withOptions()], { whatsapp: waOn });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      const success = spyOn(TestBed.inject(ToastService), 'success');
      cmp.continueViaWhatsapp();
      expect(success).toHaveBeenCalledWith(
        'Al confirmar, tu pedido se abrirá en WhatsApp.',
        'Continúas por WhatsApp',
        3000,
      );
    });

    describe('Wompi y el canal WhatsApp', () => {
      const methods = [
        { id: 3, name: 'Efectivo', type: 'cash' },
        { id: 8, name: 'Wompi', type: 'wompi', provider: 'wompi' },
      ];
      const notice = () => query('[data-testid="checkout-wompi-wa-notice"]');
      const wompiCard = () =>
        Array.from(el.querySelectorAll<HTMLElement>('.payment-card')).find((c) =>
          text(c).includes('Wompi'),
        );
      const atPayment = async () => {
        withShipping(5000);
        cmp.payment_methods.set(methods as never);
        cmp.step.set(cmp.paymentStep);
        await settle();
      };

      it('con Wompi elegido, «Continuar por WhatsApp» (pedido con adiciones) limpia la selección y muestra el aviso fijo, sin toast-callejón', async () => {
        await render([withOptions()], { whatsapp: waOn });
        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        const success = spyOn(TestBed.inject(ToastService), 'success');
        await atPayment();
        cmp.selectPaymentMethod(8);
        await settle();
        expect(cmp.isWompiPayment()).toBeTrue();
        expect(notice()).toBeNull();

        cmp.continueViaWhatsapp();
        await settle();

        expect(cmp.is_whatsapp_channel()).toBeTrue();
        expect(cmp.selected_payment_method_id()).toBeNull();
        expect(cmp.isWompiPayment()).toBeFalse();
        expect(text(notice())).toBe(
          'Para enviar tu pedido por WhatsApp elige otro método de pago.',
        );
        expect(success).toHaveBeenCalledOnceWith(
          'Al confirmar, tu pedido se abrirá en WhatsApp.',
          'Continúas por WhatsApp',
          3000,
        );
      });

      it('en canal WhatsApp la tarjeta de Wompi está deshabilitada y no se puede elegir', async () => {
        await render([line()], { whatsapp: waOn, channel: 'whatsapp' });
        await atPayment();
        const card = wompiCard()!;
        expect(card.classList).toContain('payment-card--disabled');
        expect(card.getAttribute('aria-disabled')).toBe('true');

        card.click();
        await settle();
        expect(cmp.selected_payment_method_id()).not.toBe(8);
        expect(cmp.isWompiPayment()).toBeFalse();
        expect(notice()).not.toBeNull();

        // Otro método sí se elige y el botón confirma por WhatsApp.
        cmp.selectPaymentMethod(3);
        cmp.step.set(cmp.confirmStep);
        await settle();
        expect(cmp.selected_payment_method_id()).toBe(3);
        expect(text(cta())).toContain('Confirmar por WhatsApp');
      });

      it('r3 m2 · canal WhatsApp con Wompi como ÚNICO método: se puede pagar con Wompi (no queda sin salida)', async () => {
        await render([line()], { whatsapp: waOn, channel: 'whatsapp' });
        withShipping(5000);
        cmp.payment_methods.set([methods[1]] as never);
        cmp.step.set(cmp.paymentStep);
        await settle();

        const card = wompiCard()!;
        expect(card.classList).not.toContain('payment-card--disabled');
        expect(notice()).toBeNull();
        expect(query('[data-testid="checkout-wompi-only-wa-notice"]')).not.toBeNull();
        card.click();
        await settle();
        expect(cmp.selected_payment_method_id()).toBe(8);
        expect(cmp.isWompiPayment()).toBeTrue();
        cmp.step.set(cmp.confirmStep);
        await settle();
        expect(cta().getAttribute('aria-label')).toBe('Pagar con Wompi');
      });

      it('fuera del canal WhatsApp Wompi sigue igual: elegible, sin aviso, «Pagar con Wompi»', async () => {
        await render([line()], { whatsapp: waOn });
        await atPayment();
        const card = wompiCard()!;
        expect(card.classList).not.toContain('payment-card--disabled');
        expect(card.getAttribute('aria-disabled')).toBeNull();
        card.click();
        await settle();
        expect(cmp.selected_payment_method_id()).toBe(8);
        expect(cmp.isWompiPayment()).toBeTrue();
        expect(notice()).toBeNull();
        cmp.step.set(cmp.confirmStep);
        await settle();
        expect(cta().getAttribute('aria-label')).toBe('Pagar con Wompi');
      });
    });

    it('al tocarla crea el pedido directo con lo ya llenado, copia el pedido y abre WhatsApp, sin pedir pago', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      const writeText = jasmine.createSpy('writeText').and.resolveTo();
      spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({ writeText } as unknown as Clipboard);
      const openSpy = spyOn(window, 'open').and.returnValue({} as Window);
      withShipping(5000);
      cmp.notes.set('Sin cebolla');
      cmp.step.set(cmp.paymentStep);
      await settle();

      barWa()!.click();
      await settle();

      expect(checkoutSpy).not.toHaveBeenCalled();
      expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
      const request = whatsappCheckoutSpy.calls.mostRecent().args[0];
      expect(request).toEqual(
        jasmine.objectContaining({
          shipping_method_id: 1,
          shipping_rate_id: 1,
          notes: 'Sin cebolla',
          items: [jasmine.objectContaining({ product_id: 10, quantity: 2 })],
        }),
      );
      expect(request.payment_method_id).toBeUndefined();
      expect(openSpy).toHaveBeenCalledTimes(1);
      const url = String(openSpy.calls.mostRecent().args[0]);
      expect(url.startsWith('https://wa.me/3001234567?text=')).toBeTrue();
      const message = decodeURIComponent(url.split('?text=')[1]);
      expect(writeText).toHaveBeenCalledOnceWith(message);
      expect(message).toContain('*Pedido:* ORD-0077');
      expect(message).toContain('*Entrega:* Recoger en tienda');
      expect(message).toContain('*Envío:* $5000');
      expect(message).toContain('*Total:* $3104000');
      // No cambia de canal: el pedido ya salió.
      expect(navigate).not.toHaveBeenCalledWith(
        [],
        jasmine.objectContaining({ queryParams: { channel: 'whatsapp' } }),
      );
    });

    it('E2E saludo · «Continuar por WhatsApp» con sesión saluda con el nombre de la cuenta', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true, userName: 'Carla Ruiz' });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
        writeText: () => Promise.resolve(),
      } as unknown as Clipboard);
      const openSpy = spyOn(window, 'open').and.returnValue({} as Window);
      withShipping(0);
      cmp.continueViaWhatsapp();
      await settle();

      const message = decodeURIComponent(String(openSpy.calls.mostRecent().args[0]).split('?text=')[1]);
      expect(message.startsWith('Hola, soy *Carla Ruiz*!')).toBeTrue();
    });

    it('E2E D1 · lo que el invitado escribe en «Tus datos» queda como borrador de la pestaña sin pulsar «Continuar»', async () => {
      sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
      await render([line()], { whatsapp: waOn });
      const form = cmp.guestForm();
      expect(form).toBeTruthy();
      form!.form.patchValue({ first_name: 'Sara', last_name: 'Ruiz', phone: '3005556677' });
      expect(readGuestDraft()).toEqual({ first_name: 'Sara', last_name: 'Ruiz', phone: '3005556677' });
      sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
    });

    it('r7 n3 · tienda sin WhatsApp: lo escrito en «Tus datos» no se guarda como borrador', async () => {
      sessionStorage.removeItem(GUEST_DRAFT_STORAGE_KEY);
      await render([line()], { whatsapp: { whatsapp_checkout: false, whatsapp_number: '' } });
      const form = cmp.guestForm();
      expect(form).toBeTruthy();
      form!.form.patchValue({ first_name: 'Sara', last_name: 'Ruiz', phone: '3005556677' });
      expect(sessionStorage.getItem(GUEST_DRAFT_STORAGE_KEY)).toBeNull();
    });

    it('invitado: usa los datos ya escritos para el pedido y el saludo', async () => {
      await render([line()], { whatsapp: waOn });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
        writeText: () => Promise.resolve(),
      } as unknown as Clipboard);
      const openSpy = spyOn(window, 'open').and.returnValue({} as Window);
      spyOn(cmp, 'collectGuestData').and.callFake(() => {
        (cmp as unknown as { guest_checkout_data: unknown }).guest_checkout_data = {
          first_name: 'Luis',
          last_name: 'Gómez',
          phone: '3001112233',
        };
        return true;
      });
      withShipping(0);
      cmp.continueViaWhatsapp();
      await settle();

      expect(whatsappCheckoutSpy.calls.mostRecent().args[0].guest_customer).toEqual(
        jasmine.objectContaining({ first_name: 'Luis', phone: '3001112233' }),
      );
      const message = decodeURIComponent(String(openSpy.calls.mostRecent().args[0]).split('?text=')[1]);
      expect(message.startsWith('Hola, soy *Luis Gómez*!')).toBeTrue();
    });

    it('el botón de escritorio hace lo mismo', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      spyOn(window, 'open').and.returnValue({} as Window);
      withShipping(0);
      (deskWa()!.querySelector('button') as HTMLButtonElement).click();
      await settle();
      expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
      expect(window.open).toHaveBeenCalled();
    });

    /**
     * r6 m2 — Como comprador que ya tocó WhatsApp y el pedido se está
     * creando, quiero que un segundo toque (en esta pantalla o en la barra
     * del carrito, aunque sea otra instancia) no cree otro pedido.
     */
    it('r6 m2 · con un pedido por WhatsApp en vuelo en otra instancia, el toque no crea otra orden', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      spyOn(window, 'open').and.returnValue({} as Window);
      withShipping(0);
      const storeUi = TestBed.inject(StoreUiService);
      storeUi.setWhatsappOrderInFlight(true);
      await settle();

      cmp.continueViaWhatsapp();
      barWa()!.click();
      await settle();
      expect(whatsappCheckoutSpy).not.toHaveBeenCalled();

      storeUi.setWhatsappOrderInFlight(false);
      cmp.continueViaWhatsapp();
      await settle();
      expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
    });

    it('r6 m2 · el pedido directo del checkout marca «en curso» en el servicio mientras vuela y lo libera al terminar', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      spyOn(window, 'open').and.returnValue({} as Window);
      const storeUi = TestBed.inject(StoreUiService);
      let respond!: () => void;
      whatsappCheckoutSpy.and.returnValue(
        new Observable((sub) => {
          respond = () => {
            sub.next({ success: true, data: { order_id: 77, order_number: 'ORD-0077', total: 0, items: [] } });
            sub.complete();
          };
        }),
      );
      withShipping(0);
      cmp.continueViaWhatsapp();
      await settle();
      expect(storeUi.whatsappOrderInFlight()).toBeTrue();
      expect(storeUi.whatsappDirectBusy()).toBeTrue();
      cmp.continueViaWhatsapp();
      expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);

      respond();
      await settle();
      expect(storeUi.whatsappOrderInFlight()).toBeFalse();
    });

    it('r6 m2 · si el pedido falla también se libera el «en curso»', async () => {
      await render([line()], { whatsapp: waOn, authenticated: true });
      whatsappCheckoutSpy.and.returnValue(throwError(() => ({ error: { message: 'falló' } })));
      withShipping(0);
      cmp.continueViaWhatsapp();
      await settle();
      expect(TestBed.inject(StoreUiService).whatsappOrderInFlight()).toBeFalse();
    });

    /**
     * r6 m3 — Como invitado en un equipo compartido, quiero que mis datos
     * solo se recuerden cuando de verdad hice un pedido en una tienda con
     * WhatsApp, no al avanzar del paso 1.
     */
    describe('r6 m3 · cuándo se recuerda el contacto del invitado', () => {
      beforeEach(() => localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY));
      afterEach(() => localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY));

      it('«Continuar» del paso 1 NO guarda los datos', async () => {
        await render([line()], { whatsapp: waOn });
        const form = cmp.guestForm()!;
        spyOn(form, 'validate').and.returnValue(true);
        spyOn(form, 'value').and.returnValue({ first_name: 'Ana', last_name: 'Paz', phone: '3001112233' });
        expect(cmp.collectGuestData()).toBeTrue();
        expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
      });

      it('al crear con éxito el pedido por WhatsApp sí se recuerdan', async () => {
        await render([line()], { whatsapp: waOn });
        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        spyOn(window, 'open').and.returnValue({} as Window);
        spyOn(cmp, 'collectGuestData').and.callFake(() => {
          (cmp as unknown as { guest_checkout_data: unknown }).guest_checkout_data = {
            first_name: 'Ana', last_name: 'Paz', phone: '3001112233',
          };
          return true;
        });
        withShipping(0);
        cmp.continueViaWhatsapp();
        await settle();
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        expect(readGuestContact()).toEqual(
          jasmine.objectContaining({ first_name: 'Ana', phone: '3001112233' }),
        );
      });

      it('si el pedido falla no se recuerda nada', async () => {
        await render([line()], { whatsapp: waOn });
        whatsappCheckoutSpy.and.returnValue(throwError(() => ({ error: { message: 'falló' } })));
        spyOn(cmp, 'collectGuestData').and.callFake(() => {
          (cmp as unknown as { guest_checkout_data: unknown }).guest_checkout_data = {
            first_name: 'Ana', last_name: 'Paz', phone: '3001112233',
          };
          return true;
        });
        withShipping(0);
        cmp.continueViaWhatsapp();
        await settle();
        expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
      });

      it('tienda sin WhatsApp: aunque el pedido salga, no se recuerda', async () => {
        await render([line()]);
        (cmp as unknown as { guest_checkout_data: unknown }).guest_checkout_data = {
          first_name: 'Ana', last_name: 'Paz', phone: '3001112233',
        };
        (cmp as unknown as { rememberGuestAfterOrder: () => void }).rememberGuestAfterOrder();
        expect(localStorage.getItem(GUEST_CONTACT_STORAGE_KEY)).toBeNull();
      });
    });

    it('r6 n2 · mientras se crea el pedido por WhatsApp, sus botones (barra y escritorio) muestran carga', async () => {
      await render([line()], { whatsapp: waOn });
      cmp.step.set(cmp.paymentStep);
      await settle();
      expect(barWa()!.getAttribute('aria-busy')).toBeNull();

      cmp.whatsapp_fallback_submitting.set(true);
      await settle();
      expect(barWa()!.getAttribute('aria-busy')).toBe('true');
      expect(barWa()!.disabled).toBeTrue();
      const desk = deskWa()!.querySelector('button') as HTMLButtonElement;
      expect(desk.disabled).toBeTrue();
      expect(desk.querySelector('svg.animate-spin')).withContext('escritorio en carga').not.toBeNull();

      // r8 n1: un «Confirmar Pedido» normal (pago) los deshabilita, pero sin
      // spinner: no es un pedido por WhatsApp.
      cmp.whatsapp_fallback_submitting.set(false);
      cmp.is_submitting.set(true);
      await settle();
      expect(barWa()!.getAttribute('aria-busy')).toBeNull();
      expect(barWa()!.disabled).toBeTrue();
      expect(deskWa()!.querySelector('svg.animate-spin')).toBeNull();

      // Una orden por WhatsApp en vuelo (de cualquier instancia) sí la muestra.
      cmp.is_submitting.set(false);
      TestBed.inject(StoreUiService).setWhatsappOrderInFlight(true);
      await settle();
      expect(barWa()!.getAttribute('aria-busy')).toBe('true');
      TestBed.inject(StoreUiService).setWhatsappOrderInFlight(false);
    });

    /**
     * PR #2011 r3 M1/M2 — Como comprador con sesión y dos direcciones
     * guardadas, quiero que «Continuar por WhatsApp» use la que elegí (no la
     * principal), y que si aún no hay tarifa de envío el pedido diga «Envío
     * por definir» en vez de un total que parezca final.
     */
    describe('dirección y envío del pedido directo (r3 M1/M2)', () => {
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
      let openSpy: jasmine.Spy;
      let refreshQuote: jasmine.Spy;
      const sentText = () =>
        decodeURIComponent(String(openSpy.calls.mostRecent().args[0]).split('?text=')[1]);
      const quoteKey = () =>
        (cmp as unknown as { shipping_quote_key: { (): string | null; set(v: string | null): void } })
          .shipping_quote_key;
      const addressKey = () =>
        (cmp as unknown as { currentAddressKey: () => string | null }).currentAddressKey();

      const setup = async (opts: { shipping: boolean }) => {
        await render([line()], { whatsapp: waOn, authenticated: true });
        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.resolve(),
        } as unknown as Clipboard);
        openSpy = spyOn(window, 'open').and.returnValue({} as Window);
        refreshQuote = spyOn(cmp, 'refreshShippingQuote' as never).and.resolveTo(undefined as never);
        cmp.addresses.set([PRIMARY, CHOSEN] as never);
        cmp.use_new_address.set(false);
        cmp.selected_address_id.set(CHOSEN.id);
        cmp.selected_delivery.set('home');
        if (opts.shipping) {
          cmp.selected_shipping_method_id = 2;
          cmp.selected_shipping_option_id = 21;
          // La tarifa elegida es la de ESTA dirección (ya cotizada).
          quoteKey().set(addressKey());
        } else {
          cmp.selected_shipping_method_id = null;
          cmp.selected_shipping_option_id = null;
        }
        await settle();
      };

      it('M1 · guardada NO principal: viaja su id (el servidor cotiza hasta ella) y el mensaje dice esa dirección', async () => {
        await setup({ shipping: true });
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        const request = whatsappCheckoutSpy.calls.mostRecent().args[0];
        expect(request.shipping_address_id).toBe(CHOSEN.id);
        expect(request.shipping_address).toBeUndefined();
        expect(request).toEqual(
          jasmine.objectContaining({ shipping_method_id: 2, shipping_rate_id: 21 }),
        );
        expect(sentText()).toContain('*Dirección:* Carrera Elegida 99, Apto 2, Chía');
        expect(sentText()).not.toContain('Calle Principal 1');
      });

      it('M2 · domicilio con dirección pero sin tarifa: orden con envío por asignar y «Total (sin envío)»', async () => {
        checkoutSpy.and.returnValue(
          of({
            success: true,
            data: {
              order_id: 99, order_number: 'ORD-0099', total: 3099000, shipping_cost: 0,
              state: 'pending_payment', items: [],
            },
          }),
        );
        await setup({ shipping: false });
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).toHaveBeenCalledTimes(1);
        const request = checkoutSpy.calls.mostRecent().args[0];
        expect(request).toEqual(
          jasmine.objectContaining({
            channel: 'whatsapp',
            pending_shipping_assignment: true,
            shipping_address_id: CHOSEN.id,
          }),
        );
        expect(request.payment_method_id).toBeUndefined();
        expect(request.shipping_rate_id).toBeUndefined();
        const message = sentText();
        expect(message).toContain('*Envío:* por definir con la tienda');
        expect(message).toContain('*Total (sin envío):* $3099000');
        expect(message).not.toContain('*Total:*');
        expect(message).not.toContain('*Motivo:*');
      });

      it('r4 m1 · la dirección cambió tras cotizar: recotiza ANTES de crear la orden y usa la tarifa nueva', async () => {
        await setup({ shipping: true });
        quoteKey().set('clave-de-otra-direccion');
        refreshQuote.and.callFake(async (key: string) => {
          // La nueva cotización elige otra tarifa para la dirección actual.
          cmp.selected_shipping_method_id = 3;
          cmp.selected_shipping_option_id = 33;
          quoteKey().set(key);
        });
        cmp.continueViaWhatsapp();
        await settle();

        expect(refreshQuote).toHaveBeenCalledOnceWith(addressKey() as never);
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        expect(whatsappCheckoutSpy.calls.mostRecent().args[0]).toEqual(
          jasmine.objectContaining({ shipping_method_id: 3, shipping_rate_id: 33 }),
        );
      });

      /**
       * QUI-1373 — Como comprador en línea, si la tienda cambia la tarifa mientras
       * pago, quiero ver el envío nuevo y confirmar, no un rechazo que se repite.
       */
      describe('la tarifa cambió mientras pagaba', () => {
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
          await setup({ shipping: true });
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

        it('el pedido directo por WhatsApp también recotiza, y la tarifa borrada cuenta igual', async () => {
          await setup({ shipping: true });
          refreshQuote.and.callFake(newRate);
          whatsappCheckoutSpy.and.returnValue(rejection('ORD_SHIP_RATE_MISMATCH_001'));
          cmp.shipping_cost.set(5000);
          cmp.continueViaWhatsapp();
          expect(whatsappCheckoutSpy.calls.mostRecent().args[0].quoted_shipping_cost).toBe(5000);
          await settle();
          expect(refreshQuote).toHaveBeenCalledTimes(1);
          expect(openSpy).not.toHaveBeenCalled();
          expect(cmp.error_message()).toContain('El envío cambió mientras pagabas');
        });
      });

      it('r4 m1 · cotización al día: no recotiza', async () => {
        await setup({ shipping: true });
        cmp.continueViaWhatsapp();
        await settle();
        expect(refreshQuote).not.toHaveBeenCalled();
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
      });

      it('r4 m1 · si la recotización falla: no crea la orden y lo dice', async () => {
        await setup({ shipping: true });
        quoteKey().set('clave-de-otra-direccion');
        refreshQuote.and.callFake(async () => cmp.shipping_quote_failed.set(true));
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.error_message()).toContain('No pudimos calcular el envío');
      });

      /**
       * r6 M1 — Como comprador en una tienda que cobra el domicilio por
       * distancia, si escribí la dirección pero no marqué el punto en el
       * mapa, al tocar «Continuar por WhatsApp» quiero que me pida marcar el
       * punto (como «Continuar»), en vez de crear un pedido con un envío
       * calculado sobre una ubicación aproximada.
       */
      const typeNewAddress = (coords: { latitude: number; longitude: number } | null) => {
        cmp.use_new_address.set(true);
        cmp.address_form.patchValue({
          address_line1: 'Carrera 7 # 3-40',
          phone_number: '3001234567',
          latitude: coords?.latitude ?? null,
          longitude: coords?.longitude ?? null,
        });
        (cmp as unknown as { bumpCoordsVersion: () => void }).bumpCoordsVersion();
      };

      it('r6 M1 · domicilio por distancia con dirección escrita sin punto: no cotiza, no crea la orden y pide marcar el punto', async () => {
        await setup({ shipping: false });
        typeNewAddress(null);
        cmp.step.set(cmp.paymentStep);
        await settle();
        expect(cmp.address_form.valid).withContext('dirección escrita completa').toBeTrue();
        expect(cmp.hasQuotableLocation()).toBeFalse();

        cmp.continueViaWhatsapp();
        await settle();

        expect(refreshQuote).not.toHaveBeenCalled();
        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.step()).toBe(1);
        expect(cmp.error_message()).toBe(
          'Necesitamos tu ubicación exacta para calcular el envío. Marca el punto en el mapa o usa tu ubicación automática.',
        );
        expect(cmp.mapHighlight()).toBeTrue();
      });

      it('r6 M1 · la misma dirección con el punto marcado: cotiza y crea la orden como siempre', async () => {
        await setup({ shipping: false });
        typeNewAddress({ latitude: 4.6, longitude: -74.08 });
        refreshQuote.and.callFake(async (key: string) => {
          cmp.selected_shipping_method_id = 2;
          cmp.selected_shipping_option_id = 21;
          quoteKey().set(key);
        });
        await settle();
        expect(cmp.hasQuotableLocation()).toBeTrue();

        cmp.continueViaWhatsapp();
        await settle();

        expect(refreshQuote).toHaveBeenCalledTimes(1);
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        const request = whatsappCheckoutSpy.calls.mostRecent().args[0];
        expect(request).toEqual(
          jasmine.objectContaining({ shipping_method_id: 2, shipping_rate_id: 21 }),
        );
        expect(request.shipping_address).toEqual(
          jasmine.objectContaining({ address_line1: 'Carrera 7 # 3-40' }),
        );
      });

      it('r6 M1 · tienda de tarifa fija: la dirección escrita sin punto sí cotiza (no pide el mapa)', async () => {
        await setup({ shipping: false });
        cmp.delivery_options.set([
          { method_id: 2, method_name: 'Domicilio', delivery_type: 'home_delivery', requires_location: false },
        ]);
        typeNewAddress(null);
        refreshQuote.and.callFake(async (key: string) => {
          cmp.selected_shipping_method_id = 2;
          cmp.selected_shipping_option_id = 21;
          quoteKey().set(key);
        });
        await settle();

        cmp.continueViaWhatsapp();
        await settle();

        expect(refreshQuote).toHaveBeenCalledTimes(1);
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
      });

      /**
       * r6 m1 — Como comprador que elige «Recoger», quiero que el pedido por
       * WhatsApp lleve la tarifa del retiro si la tienda la cobra, y que si
       * no se puede cargar el retiro me lo diga en vez de crear el pedido
       * sin ella.
       */
      it('r6 m1 · recoger sin método cotizado: cotiza el retiro (como «Continuar») y viaja su método y tarifa', async () => {
        await setup({ shipping: false });
        cmp.selected_delivery.set('pickup');
        cmp.selected_shipping_method_id = null;
        const pickupQuote = spyOn(cmp, 'preparePickupQuote' as never).and.callFake((async () => {
          cmp.selected_shipping_method_id = 5;
          cmp.selected_shipping_option_id = 55;
        }) as never);
        await settle();
        cmp.continueViaWhatsapp();
        await settle();

        expect(pickupQuote).toHaveBeenCalledTimes(1);
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        const request = whatsappCheckoutSpy.calls.mostRecent().args[0];
        expect(request).toEqual(
          jasmine.objectContaining({ shipping_method_id: 5, shipping_rate_id: 55 }),
        );
        expect(request.shipping_address_id).toBeUndefined();
      });

      it('r6 m1 · recoger y el retiro no se puede cargar: avisa y NO crea la orden', async () => {
        await setup({ shipping: false });
        cmp.selected_delivery.set('pickup');
        cmp.selected_shipping_method_id = null;
        cmp.delivery_options.set([
          { method_id: 5, method_name: 'Recoger', delivery_type: 'pickup' },
        ]);
        spyOn(cmp, 'preparePickupQuote' as never).and.callFake((async () => {
          cmp.error_message.set('No pudimos cargar el retiro en tienda. Intenta de nuevo.');
        }) as never);
        await settle();
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.step()).toBe(1);
        expect(cmp.error_message()).toBe('No pudimos cargar el retiro en tienda. Intenta de nuevo.');
      });

      for (const coverage of ['none', 'pickup_only'] as const) {
        it(`r5 m1 · domicilio sin cobertura (${coverage}): avisa y NO crea la orden`, async () => {
          await setup({ shipping: false });
          refreshQuote.and.callFake(async () => cmp.shipping_coverage.set(coverage));
          cmp.continueViaWhatsapp();
          await settle();

          expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
          expect(checkoutSpy).not.toHaveBeenCalled();
          expect(cmp.step()).toBe(1);
          expect(cmp.error_message()).toContain('Sin cobertura de envío a esa dirección');
        });
      }

      it('r5 n2 · recoger con la cotización del retiro en vuelo: la espera y viaja su tarifa', async () => {
        await setup({ shipping: false });
        cmp.selected_delivery.set('pickup');
        cmp.selected_shipping_method_id = null;
        let finish!: () => void;
        const internals = cmp as unknown as { shipping_fetch_promise: Promise<void> | null };
        internals.shipping_fetch_promise = new Promise<void>((resolve) => {
          finish = () => {
            cmp.selected_shipping_method_id = 5;
            cmp.selected_shipping_option_id = 55;
            cmp.loading_shipping.set(false);
            resolve();
          };
        });
        cmp.loading_shipping.set(true);
        await settle();
        cmp.continueViaWhatsapp();
        await settle();
        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();

        finish();
        await settle();
        expect(whatsappCheckoutSpy).toHaveBeenCalledTimes(1);
        expect(whatsappCheckoutSpy.calls.mostRecent().args[0]).toEqual(
          jasmine.objectContaining({ shipping_method_id: 5, shipping_rate_id: 55 }),
        );
      });

      it('M2 · domicilio sin dirección: no crea la orden y lleva a completar la dirección', async () => {
        await setup({ shipping: true });
        cmp.selected_address_id.set(null);
        cmp.step.set(cmp.paymentStep);
        await settle();
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.step()).toBe(1);
        expect(cmp.error_message()).not.toBe('');
      });

      it('M2 · ciudad sin resolver: aborta con el mismo mensaje que «Confirmar»', async () => {
        await setup({ shipping: true });
        const internals = cmp as unknown as {
          resolveShippingAddressForRequest: () => { unresolvedCityError: boolean };
        };
        spyOn(internals, 'resolveShippingAddressForRequest').and.returnValue({
          unresolvedCityError: true,
        });
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.error_message()).toBe(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      });

      it('sin modo de entrega elegido: lo pide antes de crear la orden', async () => {
        await setup({ shipping: false });
        cmp.selected_delivery.set(null);
        await settle();
        cmp.continueViaWhatsapp();
        await settle();

        expect(whatsappCheckoutSpy).not.toHaveBeenCalled();
        expect(checkoutSpy).not.toHaveBeenCalled();
        expect(cmp.error_message()).toBe('Elige cómo quieres recibir tu pedido.');
      });
    });

    it('los botones de WhatsApp muestran el logo de marca (no el ícono genérico)', async () => {
      await render([line()], { whatsapp: waOn });
      for (const button of [barWa()!, deskWa()!]) {
        const logo = button.querySelector('app-whatsapp-logo svg');
        expect(logo).not.toBeNull();
        expect(logo!.getAttribute('aria-hidden')).toBe('true');
        expect(button.querySelector('svg.lucide')).toBeNull();
      }
      expect(barWa()!.getAttribute('aria-label')).toBe('Continuar por WhatsApp');
    });

    describe('al confirmar por WhatsApp', () => {
      const order = {
        order_id: 99,
        order_number: 'ORD-1001',
        total: 3104000,
        shipping_cost: 5000,
        items: [
          { name: 'Xbox Series X 1TB', variant_sku: null, quantity: 2, total_price: 3099000 },
        ],
      };
      let openSpy: jasmine.Spy;
      let toast: ToastService;

      const confirmOrder = async (
        whatsapp: { whatsapp_checkout?: boolean; whatsapp_number?: string; whatsapp_pitch?: string } = waOn,
        setup?: () => void,
        userName: string | null = null,
      ) => {
        checkoutSpy.and.returnValue(of({ success: true, data: order }));
        await render([line()], { whatsapp, channel: 'whatsapp', authenticated: true, userName });
        spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
        toast = TestBed.inject(ToastService);
        spyOn(toast, 'success');
        spyOn(toast, 'warning');
        openSpy = spyOn(window, 'open').and.returnValue({} as Window);
        spyOn(cmp, 'canConfirmOrder' as never).and.returnValue(true as never);
        withShipping(5000);
        cmp.selected_payment_method_id.set(3);
        setup?.();
        cmp.step.set(cmp.confirmStep);
        await settle();
        cta().click();
        await settle();
      };
      const sentText = () => {
        const url = String(openSpy.calls.mostRecent().args[0]);
        return decodeURIComponent(url.split('?text=')[1]);
      };

      it('crea la orden por WhatsApp, copia el pedido y abre wa.me al número de la tienda con el mismo texto', async () => {
        const writeText = jasmine.createSpy('writeText').and.resolveTo();
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({ writeText } as unknown as Clipboard);
        await confirmOrder();

        expect(checkoutSpy).toHaveBeenCalledTimes(1);
        expect(checkoutSpy.calls.mostRecent().args[0]).toEqual(
          jasmine.objectContaining({ channel: 'whatsapp', payment_method_id: 3 }),
        );
        expect(openSpy).toHaveBeenCalledTimes(1);
        const [url, target] = openSpy.calls.mostRecent().args;
        expect(String(url).startsWith('https://wa.me/3001234567?text=')).toBeTrue();
        expect(target).toBe('_blank');

        const message = sentText();
        expect(writeText).toHaveBeenCalledOnceWith(message);
        expect(message.startsWith('Hola! Acabo de comprar en *la tienda* 🛒')).toBeTrue();
        expect(message).toContain('*Pedido:* ORD-1001');
        expect(message).toContain('  - Xbox Series X 1TB x2 — $3099000');
        expect(message).toContain('*Entrega:* Recoger en tienda');
        expect(message).toContain('*Envío:* $5000');
        expect(message).toContain('*Total:* $3104000');
        expect(toast.success).toHaveBeenCalledWith(jasmine.any(String), 'Pedido copiado');
      });

      it('con «Pitch recomendado» configurado, el mensaje del pedido NO lo usa y empieza con el saludo del cliente', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.resolve(),
        } as unknown as Clipboard);
        const pitch = 'Hola, bienvenido a {tienda} 🛍️ pide por {web}';
        await confirmOrder({ ...waOn, whatsapp_pitch: pitch });
        const message = sentText();
        expect(message).not.toContain('bienvenido');
        expect(message.startsWith('Hola! Acabo de comprar en')).toBeTrue();
      });

      it('E2E saludo · con sesión y nombre en la cuenta saluda con el nombre, como el botón directo', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.resolve(),
        } as unknown as Clipboard);
        await confirmOrder(waOn, undefined, 'Carla Ruiz');
        expect(sentText().startsWith('Hola, soy *Carla Ruiz*! Acabo de comprar en *la tienda* 🛒')).toBeTrue();
      });

      it('si el portapapeles falla, igual abre WhatsApp con el texto (sin «Pedido copiado»)', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.reject(new Error('NotAllowedError')),
        } as unknown as Clipboard);
        spyOn(document, 'execCommand').and.returnValue(false);
        await confirmOrder();
        expect(openSpy).toHaveBeenCalledTimes(1);
        expect(sentText()).toContain('*Pedido:* ORD-1001');
        expect(toast.success).not.toHaveBeenCalledWith(jasmine.any(String), 'Pedido copiado');
      });

      it('sin Clipboard API copia con execCommand de forma síncrona antes de abrir WhatsApp', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue(
          undefined as unknown as Clipboard,
        );
        let opensAtCopy = -1;
        let copied = '';
        spyOn(document, 'execCommand').and.callFake(() => {
          opensAtCopy = openSpy.calls.count();
          copied = (document.activeElement as HTMLTextAreaElement | null)?.value ?? '';
          return true;
        });
        await confirmOrder();
        expect(document.execCommand).toHaveBeenCalledOnceWith('copy');
        expect(opensAtCopy).toBe(0);
        expect(openSpy).toHaveBeenCalledTimes(1);
        expect(copied).toBe(sentText());
      });

      it('el mensaje lleva el teléfono del comprador cuando lo hay', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.resolve(),
        } as unknown as Clipboard);
        await confirmOrder(waOn, () => {
          cmp.use_new_address.set(false);
          cmp.addresses.set([
            { id: 7, address_line1: 'Calle 10', city: 'Bogotá', phone_number: '3109876543' } as never,
          ]);
          cmp.selected_address_id.set(7);
        });
        const message = sentText();
        expect(message).toContain('*Teléfono:* 3109876543');
        expect(message.indexOf('*Teléfono:*')).toBeLessThan(message.indexOf('*Entrega:*'));
      });

      it('sin teléfono del comprador el mensaje no lleva la línea', async () => {
        spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({
          writeText: () => Promise.resolve(),
        } as unknown as Clipboard);
        await confirmOrder();
        expect(sentText()).not.toContain('*Teléfono:*');
      });

      it('a domicilio el mensaje lleva la dirección de entrega', async () => {
        await render([line()], { whatsapp: waOn, channel: 'whatsapp', authenticated: true });
        cmp.selected_delivery.set('home');
        cmp.use_new_address.set(false);
        cmp.addresses.set([
          {
            id: 7,
            address_line1: 'Calle 10 # 5-20',
            address_line2: 'Apto 301',
            city: 'Bogotá',
            state_province: 'Cundinamarca',
          } as never,
        ]);
        cmp.selected_address_id.set(7);
        const lines = (cmp as unknown as { whatsappDeliveryLines: () => string[] })
          .whatsappDeliveryLines();
        expect(lines).toEqual([
          '*Entrega:* Domicilio',
          '*Dirección:* Calle 10 # 5-20, Apto 301, Bogotá, Cundinamarca',
        ]);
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
            await render([line()], { whatsapp: waOn, atConfirm });
            await new Promise<void>((r) => requestAnimationFrame(() => r()));
            const total = query('.cart-bar__total')!;
            const button = cta();
            expect(window.innerWidth).toBe(width);
            expect(barWa()).not.toBeNull();
            expect(text(button)).toContain(mode);
            expect(total.scrollWidth).toBeLessThanOrEqual(total.clientWidth);
            expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
            for (const node of [button, barWa()!, total]) {
              expect(node.getBoundingClientRect().right).toBeLessThanOrEqual(
                bar().getBoundingClientRect().right + 0.5,
              );
            }
          });
        }
      }
    });
  });
});
