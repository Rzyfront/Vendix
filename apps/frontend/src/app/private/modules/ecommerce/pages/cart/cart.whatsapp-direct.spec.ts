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
 * QUI-1543 · Como comprador en el carrito, quiero un solo camino para pedir,
 * para no elegir entre dos botones que hacen lo mismo de forma distinta.
 */
describe('CartComponent — un solo camino para pedir', () => {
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

  it('con WhatsApp activo no ofrece pedir por WhatsApp y el botón principal lleva a la compra', async () => {
    await render({ authenticated: true });
    expect(el.querySelector('[data-testid="cart-whatsapp"]')).toBeNull();
    expect(el.textContent).not.toContain('WhatsApp');
    fixture.componentInstance.proceedToCheckout();
    expect(TestBed.inject(Router).navigate).toHaveBeenCalledWith(['/checkout']);
    expect(whatsappCheckout).not.toHaveBeenCalled();
  });

  it('registro obligatorio sin sesión: abre el login', async () => {
    await render({ authenticated: false, requireRegistration: true });
    fixture.componentInstance.proceedToCheckout();
    expect(openLoginModal).toHaveBeenCalled();
  });
});
