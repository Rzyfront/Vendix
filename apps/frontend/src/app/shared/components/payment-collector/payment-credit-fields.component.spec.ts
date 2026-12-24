import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { CurrencyFormatService } from '../../pipes/currency';
import { PaymentCreditFieldsComponent } from './payment-credit-fields.component';

/** QUI-1341 — la venta nueva abre con las condiciones de la que reemplaza. */
describe('PaymentCreditFieldsComponent — condiciones iniciales', () => {
  const open = (inputs: Record<string, unknown>) => {
    TestBed.configureTestingModule({
      imports: [PaymentCreditFieldsComponent],
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { currencySymbol: signal('$'), currencyDecimals: signal(0) },
        },
      ],
    });
    TestBed.overrideComponent(PaymentCreditFieldsComponent, {
      set: { template: '', templateUrl: undefined, imports: [] },
    });
    const fixture = TestBed.createComponent(PaymentCreditFieldsComponent);
    for (const [key, value] of Object.entries(inputs)) {
      fixture.componentRef.setInput(key, value);
    }
    fixture.detectChanges();
    return fixture;
  };

  it('usa cuotas, frecuencia e interés recibidos y se pueden cambiar', () => {
    const fixture = open({
      financeBase: 100,
      initialTerms: {
        type: 'installments',
        numInstallments: 6,
        frequency: 'biweekly',
        interestRate: 24,
        interestType: 'compound',
      },
    });
    const fields = fixture.componentInstance;
    expect(fields.terms()).toEqual(
      jasmine.objectContaining({
        type: 'installments',
        numInstallments: 6,
        frequency: 'biweekly',
        interestRate: 24,
        interestType: 'compound',
      }),
    );
    fields.setCreditType('free');
    fixture.detectChanges();
    expect(fields.terms()?.type).toBe('free');
  });

  it('sin condiciones previas abre como siempre', () => {
    expect(open({ financeBase: 100 }).componentInstance.terms()).toEqual(
      jasmine.objectContaining({
        type: 'installments',
        numInstallments: 3,
        frequency: 'monthly',
        interestRate: 0,
      }),
    );
  });

  it('la deuda libre obligada (contra entrega) manda sobre las condiciones previas', () => {
    const fields = open({
      financeBase: 100,
      initialCreditType: 'free',
      initialTerms: { type: 'installments', numInstallments: 6 },
    }).componentInstance;
    expect(fields.terms()?.type).toBe('free');
  });
});
