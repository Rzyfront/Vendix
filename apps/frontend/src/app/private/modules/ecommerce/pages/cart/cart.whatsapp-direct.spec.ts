import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreSettingsService } from '../../../store/settings/general/services/store-settings.service';
import { CartService } from '../../services/cart.service';
import { CheckoutService } from '../../services/checkout.service';
import { StoreUiService } from '../../services/store-ui.service';
import { CartComponent } from './cart.component';

/**
 * Como comprador con sesión en la página del carrito, al tocar «Finalizar por
 * WhatsApp» quiero que el pedido se cree y se abra el chat de la tienda con
 * el pedido escrito, sin pasar por el checkout; si la tienda exige cuenta y
 * no la tengo, quiero que me pida iniciar sesión.
 */
describe('CartComponent — «Finalizar por WhatsApp» directo', () => {
  let fixture: ComponentFixture<CartComponent>;
  let el: HTMLElement;
  let whatsappCheckout: jasmine.Spy;
  let openLoginModal: jasmine.Spy;

  const cart = {
    id: 1,
    currency: 'COP',
    subtotal: 1000,
    total: 1000,
    item_count: 1,
    items: [
      {
        id: 1,
        line_key: '10:0:0',
        product_id: 10,
        product_variant_id: null,
        quantity: 1,
        unit_price: 1000,
        total_price: 1000,
        product: { name: 'Pan', slug: 'pan', image_url: null, final_price: 1000, product_type: 'physical' },
      },
    ],
  };

  const render = async (opts: { authenticated: boolean; requireRegistration?: boolean }) => {
    whatsappCheckout = jasmine.createSpy('whatsappCheckout').and.returnValue(
      of({
        success: true,
        data: {
          order_id: 8,
          order_number: 'ORD-8',
          total: 1000,
          state: 'pending_payment',
          message: 'ok',
          items: [{ name: 'Pan', variant_sku: null, quantity: 1, unit_price: 1000, total_price: 1000 }],
          customer: { first_name: 'Ana', last_name: '', phone: null, address: null },
        },
      }),
    );
    openLoginModal = jasmine.createSpy('openLoginModal');
    TestBed.configureTestingModule({
      imports: [CartComponent],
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
            hasBookableServices: () => false,
            hasPhysicalItems: () => true,
            clearAllCart: () => undefined,
            getMaxQuantityPerItem: () => null,
            updateItemNotes: () => of(null),
          },
        },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated$: of(opts.authenticated),
            isAuthenticated: () => opts.authenticated,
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
                    whatsapp_checkout: true,
                    whatsapp_number: '3001234567',
                    require_registration: opts.requireRegistration === true,
                  },
                },
              },
            }),
            getCurrentStore: () => null,
            getCurrentTenantConfig: () => null,
          },
        },
        { provide: StoreSettingsService, useValue: { getSettings: () => of({ data: {} }) } },
        {
          provide: CheckoutService,
          useValue: { whatsappCheckout, getDeliveryOptions: () => of({ success: true, data: [] }) },
        },
        {
          provide: StoreUiService,
          useValue: {
            openLoginModal,
            registerWhatsappDirect: () => () => undefined,
            // PR #2011 r6 m2: el «en curso» de la orden vive en el servicio.
            whatsappOrderInFlight: inFlight,
            setWhatsappOrderInFlight: () => undefined,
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
    fixture = TestBed.createComponent(CartComponent);
    el = fixture.nativeElement as HTMLElement;
    spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    fixture.detectChanges();
    await fixture.whenStable();
  };

  const inFlight = signal(false);
  beforeEach(() => inFlight.set(false));

  const waButton = () =>
    el.querySelector<HTMLButtonElement>('[data-testid="cart-whatsapp"] button');

  it('con sesión: crea la orden, copia el pedido y abre wa.me de la tienda', async () => {
    await render({ authenticated: true });
    const writeText = jasmine.createSpy('writeText').and.resolveTo();
    spyOnProperty(navigator, 'clipboard', 'get').and.returnValue({ writeText } as unknown as Clipboard);
    const openSpy = spyOn(window, 'open').and.returnValue({} as Window);

    waButton()!.click();
    await fixture.whenStable();

    expect(whatsappCheckout).toHaveBeenCalledTimes(1);
    expect(whatsappCheckout.calls.mostRecent().args[0].items).toEqual([
      jasmine.objectContaining({ product_id: 10, quantity: 1 }),
    ]);
    const url = String(openSpy.calls.mostRecent().args[0]);
    expect(url.startsWith('https://wa.me/3001234567?text=')).toBeTrue();
    const message = decodeURIComponent(url.split('?text=')[1]);
    expect(writeText).toHaveBeenCalledOnceWith(message);
    expect(message.startsWith('Hola, soy *Ana*!')).toBeTrue();
    expect(message).toContain('*Pedido:* ORD-8');
    // r3 M2: sin dirección ni tarifa el total no se presenta como final.
    expect(message).toContain('*Envío:* por definir con la tienda');
    expect(message).toContain('*Total (sin envío):*');
    expect(message).not.toContain('*Total:*');
    expect(message).not.toContain('*Motivo:*');
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalledWith(['/checkout'], jasmine.anything());
  });

  it('el logo de WhatsApp va en el slot de ícono del botón, no dentro del texto', async () => {
    await render({ authenticated: true });
    const host = el.querySelector('[data-testid="cart-whatsapp"]')!;
    expect(host.querySelector('.btn-icon app-whatsapp-logo')).not.toBeNull();
    expect(host.querySelector('.btn-text app-whatsapp-logo')).toBeNull();
    expect(host.querySelector('.btn-text')!.textContent!.trim()).toBe('Finalizar por WhatsApp');
  });

  it('r8 n2 · con una orden por WhatsApp en vuelo (de otra instancia), el botón se ve ocupado y no crea otra', async () => {
    await render({ authenticated: true });
    inFlight.set(true);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(waButton()!.disabled).toBeTrue();
    waButton()!.click();
    await fixture.whenStable();
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });

  it('registro obligatorio sin sesión: abre el login y no crea la orden', async () => {
    await render({ authenticated: false, requireRegistration: true });
    waButton()!.click();
    await fixture.whenStable();
    expect(openLoginModal).toHaveBeenCalled();
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });
});
