import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { MembershipsService } from '../../services';
import { RenewMembershipModalComponent } from './renew-membership-modal.component';

describe('RenewMembershipModalComponent · monto sugerido', () => {
  function create(plan: object) {
    const renew = jasmine.createSpy('renew').and.returnValue(of({ renewed: true }));
    TestBed.configureTestingModule({
      imports: [RenewMembershipModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: MembershipsService, useValue: { renew } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success']) },
      ],
    });
    TestBed.overrideComponent(RenewMembershipModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(RenewMembershipModalComponent);
    fixture.componentRef.setInput('membership', { id: 7, plan, period_end: '2027-01-15T10:00:00.000Z' });
    return { modal: fixture.componentInstance, renew };
  }

  it('sin impuesto sugiere el precio del plan', () => {
    const { modal } = create({ name: 'Mensual', price: '100000.00' });
    expect(modal.planPrice()).toBe(100000);
    expect(modal.planTax()).toBeNull();
  });

  it('con impuesto sugiere el total', () => {
    const { modal } = create({
      name: 'Mensual',
      price: '100000.00',
      tax_breakdown: { name: 'IVA 19%', base: 100000, tax: 19000, total: 119000 },
    });
    expect(modal.planPrice()).toBe(119000);
  });

  it('cobra el monto que quedó en la ventana, también el escrito a mano', () => {
    const { modal, renew } = create({ price: '100000.00' });
    modal.onCollectorSubmit({ storePaymentMethodId: 1, amount: 80000 } as never);
    expect(renew).toHaveBeenCalledWith(7, {
      store_payment_method_id: 1,
      amount: 80000,
      expected_period_end: '2027-01-15T10:00:00.000Z',
    });
  });
});

describe('RenewMembershipModalComponent · desglose del cobro', () => {
  it('sigue al monto escrito a mano y vuelve al del plan al borrarlo', async () => {
    TestBed.configureTestingModule({
      imports: [RenewMembershipModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: MembershipsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => Promise.resolve(),
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(RenewMembershipModalComponent);
    fixture.componentRef.setInput('membership', {
      id: 7,
      plan: {
        name: 'Mensual',
        price: '100000.00',
        tax_breakdown: {
          name: 'IVA 19%',
          rate_percent: 19,
          is_inclusive: false,
          base: 100000,
          tax: 19000,
          total: 119000,
        },
      },
    });
    fixture.componentRef.setInput('open', true);
    await fixture.whenStable();

    const summary = () =>
      document
        .querySelector('[data-testid="plan-tax-summary"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    const type = async (value: string) => {
      const field = document.querySelector<HTMLInputElement>(
        'input[placeholder="Usar monto sugerido"]',
      )!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await fixture.whenStable();
    };

    expect(summary()).toBe('$100000 + IVA 19% $19000 = $119000');
    await type('95200');
    expect(summary()).toBe('$80000 + IVA 19% $15200 = $95200');
    await type('');
    expect(summary()).toBe('$100000 + IVA 19% $19000 = $119000');
  });
});
