import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormBuilder } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { NEVER, of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { AccountService } from '../../services/account.service';
import { CartService } from '../../services/cart.service';
import { CatalogService } from '../../services/catalog.service';
import { CheckoutService } from '../../services/checkout.service';
import { CheckoutComponent } from './checkout.component';

/**
 * QUI-1492 — como cliente, quiero que un pedido que mi premio deja en $0 quede
 * confirmado de una vez, para no ver una ventana de pago que no puedo completar.
 */
describe('CheckoutComponent — premio que deja el pedido en $0', () => {
  let component: any;
  let checkout: jasmine.SpyObj<CheckoutService>;
  let cart: jasmine.SpyObj<CartService>;

  const answer = (data: object) =>
    checkout.checkout.and.returnValue(
      of({ success: true, data: { order_id: 7, order_number: 'L-7', state: 'pending_payment', ...data } }) as any,
    );

  beforeEach(() => {
    checkout = jasmine.createSpyObj('CheckoutService', [
      'checkout', 'prepareWompiPayment', 'startAddi', 'requiresPaymentReceiptFor', 'previewCouponDiscount',
    ]);
    checkout.requiresPaymentReceiptFor.and.returnValue(false);
    checkout.prepareWompiPayment.and.returnValue(NEVER);
    checkout.startAddi.and.returnValue(NEVER);
    cart = jasmine.createSpyObj(
      'CartService',
      ['guestOrderAtAddi', 'keepCartForAddi', 'hasOnlyServices', 'hasBookableServices', 'hasPhysicalItems'],
      {
        cart: signal({ items: [{ product_id: 1, quantity: 1, product: { product_type: 'prepared' } }] }) as any,
        cart$: of(null) as any,
      },
    );
    cart.guestOrderAtAddi.and.returnValue(null);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        FormBuilder,
        { provide: CheckoutService, useValue: checkout },
        { provide: CartService, useValue: cart },
        { provide: AccountService, useValue: {} },
        { provide: CatalogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: ActivatedRoute, useValue: {} },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['warning', 'error', 'success']) },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(true), isAuthenticated: signal(true) } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null } },
      ],
    });
    TestBed.overrideComponent(CheckoutComponent, {
      set: { template: '', imports: [], styles: [], styleUrls: [] },
    });
    // La carga inicial no hace falta aquí y pide servicios que no están.
    spyOn(CheckoutComponent.prototype, 'ngOnInit');
    component = TestBed.createComponent(CheckoutComponent).componentInstance;
    spyOn(component, 'collectGuestData').and.returnValue(true);
    spyOn(component, 'toGuestCustomer').and.returnValue(undefined);
    spyOn(component, 'resolveShippingAddressForRequest').and.returnValue({});
    spyOn(component, 'canPayWithAddi').and.returnValue(true);
    spyOn(component, 'completePlacedOrder');
  });

  const placeWithWompi = () => {
    component.payment_methods.set([{ id: 1, type: 'wompi', provider: 'wompi', name: 'Wompi' }]);
    component.selected_payment_method_id.set(1);
    component.isWompiPayment.set(true);
    // Cada llamada es una compra aparte: la anterior ya soltó el botón.
    component.is_submitting.set(false);
    component.wompiWidgetLoading.set(false);
    component.placeOrder();
  };

  it('con Wompi: confirma el pedido y no abre la ventana de pago', () => {
    answer({ total: 0, nothing_to_pay: true });
    placeWithWompi();
    expect(component.completePlacedOrder).toHaveBeenCalledTimes(1);
    expect(checkout.prepareWompiPayment).not.toHaveBeenCalled();
    expect(component.wompiWidgetLoading()).toBeFalse();
  });

  it('con Wompi: si queda saldo, o el $0 es de un cupón normal, sigue como antes', () => {
    for (const total of [8000, 0]) {
      checkout.prepareWompiPayment.calls.reset();
      answer({ total, nothing_to_pay: false });
      placeWithWompi();
      expect(checkout.prepareWompiPayment).toHaveBeenCalledTimes(1);
    }
    expect(component.completePlacedOrder).not.toHaveBeenCalled();
  });

  it('el premio viaja como cupón, con el enlace de la tarjeta; al quitarlo no queda nada', async () => {
    answer({ total: 8000 });
    component.useLoyaltyReward({ id: 'p1', label: 'Café gratis', coupon_code: 'PREMIO1', card_token: 'enlace-1' });
    placeWithWompi();
    expect(checkout.checkout.calls.mostRecent().args[0].coupon_code).toBe('PREMIO1');
    expect(checkout.checkout.calls.mostRecent().args[3]).toBe('enlace-1');
    answer({ total: 0, nothing_to_pay: true });
    await placeWithAddi();
    expect(checkout.checkout.calls.mostRecent().args[3]).toBe('enlace-1');
    component.useLoyaltyReward(null);
    placeWithWompi();
    expect(checkout.checkout.calls.mostRecent().args[0].coupon_code).toBeUndefined();
    expect(checkout.checkout.calls.mostRecent().args[3]).toBeUndefined();
  });

  it('al quitar el premio, una respuesta tardía no deja el total rebajado', () => {
    const preview = new Subject<any>();
    checkout.previewCouponDiscount.and.returnValue(preview);
    component.cart.set({ items: [{ product_id: 1, quantity: 1 }] });
    jasmine.clock().install();
    try {
      component.useLoyaltyReward({ id: 'p1', label: 'Café gratis', coupon_code: 'PREMIO1', card_token: null });
      TestBed.tick();
      jasmine.clock().tick(600);
      expect(checkout.previewCouponDiscount).toHaveBeenCalledTimes(1);
      component.useLoyaltyReward(null);
      TestBed.tick();
      preview.next({ data: { valid: true, discount_amount: 8000 } });
      expect(component.couponDiscount()).toBe(0);
      expect(component.couponPreviewLoading()).toBeFalse();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('un premio rechazado al confirmar se explica a quien compra', () => {
    const taken = new HttpErrorResponse({ status: 409, error: { error_code: 'LOYALTY_REWARD_TAKEN', message: '' } });
    expect(component.orderErrorText(taken)).toBe(
      'Este premio ya se usó o está apartado en otro pedido. Si no terminaste de pagarlo, se libera cuando ese pedido se cancele.',
    );
  });

  const placeWithAddi = async () => {
    component.addiCustomer.set({
      document_number: '1020304050', first_name: 'Ana', last_name: 'Prueba',
      email: 'ana@example.com', phone: '3001234567', city: 'Bogotá', address: 'Calle 1 # 2-3',
    });
    await component.payWithAddi({ payment_method_id: 2 }, 'pedido');
  };

  it('con Addi: confirma el pedido y no abre su página', async () => {
    answer({ total: 0, nothing_to_pay: true });
    await placeWithAddi();
    expect(component.completePlacedOrder).toHaveBeenCalledTimes(1);
    expect(checkout.startAddi).not.toHaveBeenCalled();
    expect(cart.keepCartForAddi).not.toHaveBeenCalled();
    expect(component.is_submitting()).toBeFalse();
  });
});
