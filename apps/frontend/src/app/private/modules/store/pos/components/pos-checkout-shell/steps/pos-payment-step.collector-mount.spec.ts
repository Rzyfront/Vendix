import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { of } from 'rxjs';

import { PosPaymentStepComponent } from './pos-payment-step.component';
import { PaymentCollectorComponent } from '../../../../../../../shared/components/payment-collector/payment-collector.component';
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
import { PosCartService } from '../../../services/pos-cart.service';
import { PosCashRegisterService } from '../../../services/pos-cash-register.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { SerialNumbersService } from '../../../../serial-numbers/services/serial-numbers.service';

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
    tipPolicy: signal(null),
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PosPaymentStepComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyMock },
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([cash]) } },
        { provide: StoreSettingsFacade, useValue: settingsMock },
        { provide: PosPaymentService, useValue: { getPaymentMethods: () => of([cash]) } },
        { provide: PosWalletService, useValue: {} },
        { provide: PosCartService, useValue: {} },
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
