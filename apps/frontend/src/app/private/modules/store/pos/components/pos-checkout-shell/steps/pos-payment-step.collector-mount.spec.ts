import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { of } from 'rxjs';

import { PosPaymentStepComponent } from './pos-payment-step.component';
import { PaymentCollectorComponent } from '../../../../../../../shared/components/payment-collector/payment-collector.component';
import type { PaymentSubmit } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import {
  PaymentMethodType,
  type PaymentMethod,
} from '../../../../../../../shared/models/payment-method.model';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { WompiService } from '../../../../../../../shared/services/wompi.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { PosPaymentService } from '../../../services/pos-payment.service';
import { PosWalletService } from '../../../services/pos-wallet.service';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';
import { PosCartService } from '../../../services/pos-cart.service';
import { PosCashRegisterService } from '../../../services/pos-cash-register.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { SerialNumbersService } from '../../../../serial-numbers/services/serial-numbers.service';
import { SaleTicketAutoPrintService } from '../../../services/sale-ticket-auto-print.service';

/**
 * Hotfix release 1209 — «Cobrar $X» no abría el checkout del POS:
 * `NG0950 … at amount … at effectiveBase`.
 *
 * Monta el paso de Cobro con el collector REAL (los demás specs del paso
 * llaman métodos sobre el prototipo y nunca renderizan, por eso no lo vieron).
 * Los effects de un componente corren antes de que su plantilla asigne los
 * inputs de sus hijos: el effect que publica el CTA no puede leer del
 * collector nada que dependa de `amount` en ese primer pase.
 */
describe('PosPaymentStepComponent — montaje con el collector real (hotfix NG0950)', () => {
  const cash: PaymentMethod = {
    id: '1',
    type: PaymentMethodType.CASH,
    name: 'Efectivo',
    icon: 'cash',
    enabled: true,
  };

  const currencyMock = {
    format: (amount: number | string | null | undefined) =>
      `$${(Number(amount) || 0).toLocaleString('es-CO')}`,
    loadCurrency: () => Promise.resolve(null),
    currencySymbol: signal('$'),
    currencyDecimals: signal(0),
    currencyFormatStyle: signal('dot_comma'),
    currentCurrency: signal({
      code: 'COP',
      symbol: '$',
      decimal_places: 0,
      position: 'before',
      format_style: 'dot_comma',
    }),
    resolution: signal('resolved'),
  };

  const settingsMock = {
    pos: signal(null),
    settings: signal(null),
    tipPolicy: signal<{ manualEnabled: boolean; suggested: { type: string; value: number } } | null>(null),
  };

  beforeEach(async () => {
    settingsMock.tipPolicy.set(null);
    await TestBed.configureTestingModule({
      imports: [PosPaymentStepComponent],
      providers: [
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve(), recoverLostCharge: () => <T>(charge$: T) => charge$ } },
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyMock },
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([cash]) } },
        { provide: StoreSettingsFacade, useValue: settingsMock },
        { provide: PosPaymentService, useValue: { getPaymentMethods: () => of([cash]) } },
        { provide: PosWalletService, useValue: {} },
        { provide: PosCartService, useValue: { couponChecking: () => false, couponBlocksCharge: () => false } },
        { provide: PosRestaurantIntegrationService, useValue: {} },
        { provide: PosCashRegisterService, useValue: { getActiveSessionSnapshot: () => null } },
        { provide: StoreOrdersService, useValue: {} },
        { provide: SerialNumbersService, useValue: {} },
        { provide: WompiService, useValue: {} },
        {
          provide: ToastService,
          useValue: { warning: () => {}, info: () => {}, error: () => {}, success: () => {}, show: () => {} },
        },
      ],
    })
      // Solo el bloque del collector, idéntico al de pos-payment-step.component.html:
      // los modales del paso no participan en el defecto y arrastran otros servicios.
      .overrideComponent(PosPaymentStepComponent, {
        set: {
          imports: [PaymentCollectorComponent],
          template: `
            <app-payment-collector
              context="pos"
              [layout]="'flat'"
              variant="pos-flat"
              [allowPartial]="partialAllowed()"
              [amount]="effectiveAmount()"
              [tipBase]="tipBase()"
              [paymentMethods]="paymentMethods()"
              [autoLoad]="false"
              [isProcessing]="isProcessing()"
              [initialMode]="defaultPaymentForm()"
              [showKeypad]="showOnscreenKeypad()"
              [customer]="collectorCustomer()"
              [requireCustomer]="!isAnonymous() && !isAlias()"
              [walletInfo]="collectorWalletInfo()"
              [tipPolicy]="tipPolicy()"
              [allowMultiTender]="true"
              [allowNoCharge]="allowNoCharge()"
              [allowZeroPayment]="allowZeroPayment()"
              [paymentResetKey]="paymentResetKey()"
            ></app-payment-collector>
          `,
        },
      })
      .compileComponents();
  });

  it('abre el Cobro sin NG0950 y publica «Cobrar» con el total del carrito', () => {
    const fixture = TestBed.createComponent(PosPaymentStepComponent);
    const published: { label: string }[] = [];
    fixture.componentInstance.ctaChange.subscribe((cta) => published.push(cta));
    fixture.componentRef.setInput('paymentMethods', [cash]);
    fixture.componentRef.setInput('isAnonymous', true);
    fixture.componentRef.setInput('cartState', {
      items: [{ itemType: 'service', product: { id: 1, name: 'Corte de Cabello Clásico' }, quantity: 1 }],
      summary: { subtotal: 25000, taxAmount: 0, discountAmount: 0, total: 25000 },
      customer: null,
    } as never);

    expect(() => fixture.detectChanges()).not.toThrow();
    fixture.detectChanges();

    expect(published.length).toBeGreaterThan(0);
    expect(published[published.length - 1].label).toContain('Cobrar');
    expect(published[published.length - 1].label).toContain('25.000');
  });

  it('con una reserva de servicio en el carrito abre el Cobro sin NG0950 y publica «Reservar y cobrar»', () => {
    const fixture = TestBed.createComponent(PosPaymentStepComponent);
    const published: { label: string; kind: string }[] = [];
    fixture.componentInstance.ctaChange.subscribe((cta) => published.push(cta));
    fixture.componentRef.setInput('paymentMethods', [cash]);
    fixture.componentRef.setInput('isAnonymous', true);
    fixture.componentRef.setInput('reservationContext', { hasBooking: true });
    fixture.componentRef.setInput('cartState', {
      items: [
        {
          itemType: 'service',
          product: { id: 1, name: 'Corte de Cabello Clásico' },
          quantity: 1,
          bookingDraft: { date: '2026-12-09', start_time: '10:00' },
        },
      ],
      summary: { subtotal: 25000, taxAmount: 0, discountAmount: 0, total: 25000 },
      customer: null,
    } as never);

    expect(() => fixture.detectChanges()).not.toThrow();
    fixture.detectChanges();

    const last = published[published.length - 1];
    expect(last.kind).toBe('reserve');
    expect(last.label).toContain('Reservar y cobrar');
    expect(last.label).toContain('25.000');
  });

  // Como cajero, quiero que la propina sugerida sea la que acepta el cobro.
  // 3 × $10.000 + IVA 19 % con $3.570 de descuento: la orden guarda $30.000 y $5.130 de IVA.
  describe('base de la propina sugerida del 10 %', () => {
    const promotion = { subtotal: 30000, taxAmount: 5130, discountAmount: 3000, grossBeforeDiscount: 35700, total: 32130 };
    // Al reabrir, el cupón no entra en los descuentos del carrito.
    const coupon = { subtotal: 30000, taxAmount: 5700, discountAmount: 0, grossBeforeDiscount: 35700, total: 35700 };
    const suggested = (cart: object, inputs: Record<string, unknown> = {}) => {
      settingsMock.tipPolicy.set({ manualEnabled: false, suggested: { type: 'percentage', value: 10 } });
      const fixture = TestBed.createComponent(PosPaymentStepComponent);
      fixture.componentRef.setInput('paymentMethods', [cash]);
      fixture.componentRef.setInput('isAnonymous', true);
      for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
      fixture.componentRef.setInput('cartState', {
        items: [{ itemType: 'product', product: { id: 1, name: 'Jabón' }, quantity: 3 }],
        customer: null,
        ...cart,
      } as never);
      fixture.detectChanges();
      fixture.detectChanges();
      return fixture.debugElement
        .query(By.directive(PaymentCollectorComponent))
        .componentInstance.suggestedTipAmount();
    };

    it('venta nueva: productos con IVA antes del descuento', () => {
      expect(suggested({ summary: promotion })).toBe(3570);
    });

    for (const [name, summary] of Object.entries({ cupón: coupon, promoción: promotion })) {
      it(`orden guardada con ${name}, editada o adoptada: subtotal + IVA guardados`, () => {
        const cart = { summary, linkedOrderId: 7, savedTipBase: 35130 };
        expect(suggested(cart, { editingOrderId: 7 })).toBe(3513);
        expect(suggested(cart)).toBe(3513);
      });
    }

    it('orden guardada que se cobra como domicilio: la base de la venta nueva', () => {
      const cart = { summary: promotion, linkedOrderId: 7, savedTipBase: 35130 };
      expect(suggested(cart, { editingOrderId: 7, checkoutIntent: 'delivery' })).toBe(3570);
    });

    it('sin los montos guardados, los deduce del total y el descuento', () => {
      expect(suggested({ summary: promotion, linkedOrderId: 7 }, { editingOrderId: 7 })).toBe(3513);
    });
  });

  // Como cajero, quiero finalizar la venta que un cupón deja en $0.
  // Producto de $12.000 (INC 8 % incluido) con cupón fijo de $12.000.
  describe('QUI-1528: el cupón cubre toda la venta', () => {
    const covered = { subtotal: 11111.11, taxAmount: 0, discountAmount: 11111.11, total: 0 };
    const card: PaymentMethod = { ...cash, id: '3', type: PaymentMethodType.CARD, name: 'Datáfono' };
    const wompi: PaymentMethod = { ...cash, id: '5', type: PaymentMethodType.WOMPI, name: 'Wompi' };

    const open = (options: {
      summary?: object;
      cart?: object;
      methods?: PaymentMethod[];
      inputs?: Record<string, unknown>;
    } = {}) => {
      const fixture = TestBed.createComponent(PosPaymentStepComponent);
      const published: { label: string; disabled: boolean; hint: string | null }[] = [];
      fixture.componentInstance.ctaChange.subscribe((cta) => published.push(cta));
      fixture.componentRef.setInput('paymentMethods', options.methods ?? [cash]);
      fixture.componentRef.setInput('isAnonymous', true);
      for (const [name, value] of Object.entries(options.inputs ?? {})) {
        fixture.componentRef.setInput(name, value);
      }
      fixture.componentRef.setInput('cartState', {
        items: [{ itemType: 'product', product: { id: 1, name: 'Salchipapa' }, quantity: 1 }],
        summary: options.summary ?? covered,
        customer: null,
        ...options.cart,
      } as never);
      fixture.detectChanges();
      fixture.detectChanges();
      const collector: PaymentCollectorComponent = fixture.debugElement
        .query(By.directive(PaymentCollectorComponent)).componentInstance;
      const submitted: PaymentSubmit[] = [];
      collector.submit.subscribe((payload) => submitted.push(payload));
      return { fixture, collector, submitted, cta: () => published[published.length - 1] };
    };

    it('no pide monto, ofrece «Finalizar venta» y registra el pago de $0 en efectivo', () => {
      const { fixture, collector, submitted, cta } = open({ methods: [wompi, card, cash] });

      expect(cta()).toEqual(jasmine.objectContaining({ label: 'Finalizar venta', disabled: false, hint: null }));
      expect(fixture.nativeElement.textContent).toContain('El descuento cubre toda la compra');
      expect(fixture.nativeElement.querySelector('.pf-mets')).toBeNull();

      collector.triggerSubmit();
      expect(submitted).toEqual([
        jasmine.objectContaining({
          storePaymentMethodId: 1, methodType: PaymentMethodType.CASH, method: cash, amount: 0, mode: 'contado',
        }),
      ]);
      // Con método: el servidor crea el pago que lleva el asiento del descuento.
      expect(submitted[0].noCharge).toBeUndefined();
      expect(submitted[0].amountReceived).toBeUndefined();
    });

    it('sin efectivo usa otro medio directo; una pasarela nunca se elige sola', () => {
      const direct = open({ methods: [wompi, card] });
      direct.collector.triggerSubmit();
      expect(direct.submitted[0].storePaymentMethodId).toBe(3);

      const onlyGateway = open({ methods: [wompi] });
      expect(onlyGateway.fixture.componentInstance.noCharge()).toBeFalse();
      expect(onlyGateway.cta()).toEqual(jasmine.objectContaining({
        disabled: true,
        hint: 'Para finalizar en $0, activa Efectivo u otro medio de pago directo en la tienda',
      }));
    });

    it('una mesa sin cuenta abierta también se finaliza', () => {
      expect(open({ inputs: { tableId: 4 } }).cta().label).toBe('Finalizar venta');
    });

    it('una reserva que queda en $0 no dice «cobrar»; con valor, sí', () => {
      const inputs = { reservationContext: { hasBooking: true } };
      expect(open({ inputs }).cta()).toEqual(
        jasmine.objectContaining({ label: 'Reservar y finalizar', disabled: false }),
      );
      const partial = { subtotal: 20000, taxAmount: 0, discountAmount: 12000, total: 8000 };
      expect(open({ inputs, summary: partial }).cta().label).toMatch(/^Reservar y cobrar .*8\.000/);
    });

    it('cupón parcial, domicilio, mesa con cuenta u orden guardada: el cobro de siempre', () => {
      const partial = { subtotal: 20000, taxAmount: 0, discountAmount: 12000, total: 8000 };
      expect(open({ summary: partial }).cta().label).toContain('8.000');
      for (const options of [
        { inputs: { checkoutIntent: 'delivery' } },
        { inputs: { tableId: 4, sessionId: 9 } },
        { inputs: { editingOrderId: 7 } },
        { cart: { linkedOrderId: 7 } },
      ]) {
        expect(open(options).fixture.componentInstance.noCharge()).toBeFalse();
      }
    });

    it('una orden guardada en $0 dice dónde cerrarla', () => {
      const saved = open({ cart: { linkedOrderId: 7 } });
      expect(saved.cta()).toEqual(jasmine.objectContaining({
        disabled: true,
        hint: 'La orden queda en $0: ciérrala con «Finalizar Orden» en su detalle',
      }));
      expect(open({ cart: { linkedOrderId: 7, hasUnsavedChanges: true } }).cta().hint).toContain('guárdala');

      const partial = { subtotal: 20000, taxAmount: 0, discountAmount: 12000, total: 8000 };
      for (const options of [
        { summary: partial, cart: { linkedOrderId: 7 } },
        { inputs: { tableId: 4, sessionId: 9 }, cart: { linkedOrderId: 7 } },
        { inputs: { checkoutIntent: 'delivery' }, cart: { linkedOrderId: 7 } },
      ]) {
        expect(open(options).cta().hint ?? '').not.toContain('Finalizar Orden');
      }
    });

    it('una mesa con cuenta abierta en $0 dice cómo cerrarla; sin guardar, no manda a cerrarla', () => {
      const inputs = { tableId: 4, sessionId: 9 };
      expect(open({ inputs, cart: { linkedOrderId: 7 } }).cta()).toEqual(jasmine.objectContaining({
        disabled: true,
        hint: 'La cuenta queda en $0: ciérrala con «Cerrar mesa» en Mesas',
      }));
      expect(open({ inputs, cart: { linkedOrderId: 7, hasUnsavedChanges: true } }).cta().hint).toContain('guárdala');
      expect(open({ inputs }).cta()).toEqual(jasmine.objectContaining({
        disabled: true,
        hint: 'La mesa tiene una cuenta abierta: no se puede finalizar en $0 desde aquí',
      }));

      const partial = { subtotal: 20000, taxAmount: 0, discountAmount: 12000, total: 8000 };
      expect(open({ inputs, summary: partial, cart: { linkedOrderId: 7 } }).cta().hint ?? '').not.toContain('$0');
    });

    it('QUI-1160: la venta «Sin costo» (sin descuento) sigue sin medio de pago', () => {
      const { fixture, collector, submitted } = open({
        summary: { subtotal: 0, taxAmount: 0, discountAmount: 0, total: 0 },
      });
      expect(fixture.nativeElement.textContent).toContain('Sin costo: no hay nada que cobrar.');
      collector.triggerSubmit();
      expect(submitted[0]).toEqual(jasmine.objectContaining({ noCharge: true, storePaymentMethodId: null }));
    });
  });

  it('QUI-1224: volver a «Se elige al cobrar» propone Efectivo; lo que el cajero escogió en el cobro se respeta', () => {
    const card: PaymentMethod = { ...cash, id: '3', type: PaymentMethodType.CARD, name: 'Datáfono' };
    const transfer: PaymentMethod = {
      ...cash, id: '4', type: PaymentMethodType.BANK_TRANSFER, name: 'Transferencia',
    };
    const fixture = TestBed.createComponent(PosPaymentStepComponent);
    const prefer = (id: string | null) => {
      fixture.componentRef.setInput('preferredMethodId', id);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    const selected = () => fixture.componentInstance.selectedMethodName();
    fixture.componentRef.setInput('paymentMethods', [cash, card, transfer]);
    fixture.componentRef.setInput('isAnonymous', true);
    fixture.componentRef.setInput('cartState', {
      items: [{ itemType: 'service', product: { id: 1, name: 'Corte' }, quantity: 1 }],
      summary: { subtotal: 25000, taxAmount: 0, discountAmount: 0, total: 25000 },
      customer: null,
    } as never);

    prefer('3');
    expect(selected()).toBe('Datáfono');
    prefer(null);
    expect(selected()).toBe('Efectivo');

    prefer('3');
    fixture.debugElement
      .query(By.directive(PaymentCollectorComponent))
      .componentInstance.selectMethod(transfer, { advance: false });
    prefer(null);
    expect(selected()).toBe('Transferencia');
  });
});
