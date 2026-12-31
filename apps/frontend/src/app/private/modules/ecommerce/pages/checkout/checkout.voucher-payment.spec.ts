import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormBuilder } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { NEVER, of } from 'rxjs';
import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { AccountService } from '../../services/account.service';
import { CartService } from '../../services/cart.service';
import { CatalogService } from '../../services/catalog.service';
import { CheckoutService, PaymentMethod } from '../../services/checkout.service';
import { CheckoutComponent } from './checkout.component';

/**
 * Datáfono (`voucher`) en la tienda en línea: se paga al recibir o al recoger,
 * así que no abre el modal, no pide comprobante y deja avanzar. La
 * transferencia conserva su modal y el soporte obligatorio.
 */
describe('CheckoutComponent — pago con datáfono', () => {
  const method = (id: number, type: string, extra: Partial<PaymentMethod> = {}) =>
    ({
      id,
      type,
      name: type,
      provider: 'internal',
      processing_mode: 'ONLINE',
      logo_url: null,
      min_amount: null,
      max_amount: null,
      ...extra,
    }) as PaymentMethod;
  const TRANSFER = 1;
  const VOUCHER = 2;

  let component: any;
  let checkout: jasmine.SpyObj<CheckoutService>;
  let onlyServices: boolean;

  beforeEach(() => {
    onlyServices = false;
    spyOn(window, 'scrollTo');
    checkout = jasmine.createSpyObj('CheckoutService', [
      'requiresPaymentReceiptFor',
      'getBankAccountsForMethod',
      'checkout',
    ]);
    // Tienda con «Soporte de pago obligatorio» activo (regla real del servicio).
    checkout.requiresPaymentReceiptFor.and.callFake(
      (type) => type === 'bank_transfer',
    );
    checkout.getBankAccountsForMethod.and.returnValue(of([]));
    checkout.checkout.and.returnValue(NEVER);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        FormBuilder,
        { provide: CheckoutService, useValue: checkout },
        {
          provide: CartService,
          useValue: {
            cart: signal(null),
            cart$: of(null),
            guestOrderAtAddi: () => null,
            hasOnlyServices: () => onlyServices,
            hasBookableServices: () => false,
            hasPhysicalItems: () => !onlyServices,
          },
        },
        { provide: AccountService, useValue: {} },
        { provide: CatalogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: ActivatedRoute, useValue: {} },
        { provide: CurrencyFormatService, useValue: {} },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['warning', 'error', 'success']),
        },
        {
          provide: AuthFacade,
          useValue: { isAuthenticated$: of(false), isAuthenticated: signal(false) },
        },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null } },
      ],
    });
    TestBed.overrideComponent(CheckoutComponent, {
      set: { template: '', imports: [], styles: [], styleUrls: [] },
    });
    component = TestBed.createComponent(CheckoutComponent).componentInstance;
    component.payment_methods.set([
      method(TRANSFER, 'bank_transfer'),
      method(VOUCHER, 'voucher'),
    ]);
    component.shipping_options.set([{ id: 1 }]);
    component.selected_shipping_method_id = 1;
    component.step.set(component.paymentStep);
  });

  it('elegir datáfono no abre el modal y deja avanzar aunque el soporte sea obligatorio', async () => {
    component.selectPaymentMethod(VOUCHER);
    expect(component.show_payment_instructions_modal()).toBeFalse();

    await component.nextStep();

    expect(component.show_payment_instructions_modal()).toBeFalse();
    expect(component.error_message()).toBe('');
    expect(component.step()).toBe(component.confirmStep);
  });

  it('con soporte obligatorio la transferencia abre el modal y no avanza sin archivo', async () => {
    component.selectPaymentMethod(TRANSFER);
    expect(component.show_payment_instructions_modal()).toBeTrue();
    component.onPaymentInstructionsConfirmed();

    await component.nextStep();

    expect(component.step()).toBe(component.paymentStep);
    expect(component.error_message()).toContain('Debes subir el soporte de pago');

    component.onReceiptFile(new File(['x'], 'pago.pdf'));
    await component.nextStep();
    expect(component.step()).toBe(component.confirmStep);
  });

  it('confirma con datáfono sin enviar archivo ni cuenta bancaria', () => {
    component.selectPaymentMethod(VOUCHER);
    // Restos de una transferencia anterior (p. ej. el método dejó de estar disponible).
    component.payment_receipt_file.set(new File(['x'], 'pago.pdf'));
    component.selected_bank_account_id.set(9);
    spyOn(component, 'collectGuestData').and.returnValue(true);
    spyOn(component, 'toGuestCustomer').and.returnValue({ first_name: 'Ana' });
    spyOn(component, 'resolveShippingAddressForRequest').and.returnValue({});

    component.placeOrder();

    expect(checkout.checkout).toHaveBeenCalledTimes(1);
    const [request, file] = checkout.checkout.calls.mostRecent().args;
    expect(request.payment_method_id).toBe(VOUCHER);
    expect(request.bank_account_id).toBeUndefined();
    expect(file).toBeNull();
  });

  it('el texto depende de la entrega', () => {
    component.selected_delivery.set('home');
    expect(component.voucherPaymentHint()).toBe('Pagas con datáfono al recibir tu pedido');
    component.selected_delivery.set('pickup');
    expect(component.voucherPaymentHint()).toBe('Pagas con datáfono al recoger en la tienda');
    component.selected_delivery.set(null);
    onlyServices = true;
    expect(component.voucherPaymentHint()).toBe('Pagas con datáfono al recibir el servicio');
  });

  it('muestra como información lo que el comerciante escribió para el datáfono', () => {
    expect(
      component.voucherInstructions(
        method(VOUCHER, 'voucher', {
          payment_instructions: {
            voucher_instructions: ' Solo tarjeta débito ',
            redemption_phone: '3001234567',
            notes: '  ',
          },
        }),
      ),
    ).toEqual(['Solo tarjeta débito', 'Teléfono: 3001234567']);
    expect(component.voucherInstructions(method(VOUCHER, 'voucher'))).toEqual([]);
  });
});
