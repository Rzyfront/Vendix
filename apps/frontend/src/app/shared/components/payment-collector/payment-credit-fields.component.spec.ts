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

/** V3 — la vista previa muestra lo mismo que guarda el servidor (`installment-schedule-calculator.ts`). */
describe('PaymentCreditFieldsComponent — vista previa de cuotas', () => {
  const preview = (
    financeBase: number,
    frequency: 'weekly' | 'biweekly' | 'monthly',
    firstDate: string,
    numInstallments = 3,
    interest?: { rate: number; type: 'simple' | 'compound' },
  ) => {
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
    fixture.componentRef.setInput('financeBase', financeBase);
    fixture.detectChanges();
    const fields = fixture.componentInstance;
    fields.setFrequency(frequency);
    fields.onFirstDate(firstDate);
    fields.onNumInstallments(String(numInstallments));
    if (interest) {
      fields.onInterestRate(String(interest.rate));
      fields.setInterestType(interest.type);
    }
    return fields;
  };
  const cents = (rows: { amount: number }[]) =>
    rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);

  it('mensual: 24-ene, 24-feb y 24-mar, y las cuotas suman la deuda', () => {
    const fields = preview(11900, 'monthly', '2027-01-24');
    expect(fields.installmentsPreview()).toEqual([
      { amount: 3966.66, due_date: '2027-01-24' },
      { amount: 3966.66, due_date: '2027-02-24' },
      { amount: 3966.68, due_date: '2027-03-24' },
    ]);
    expect(cents(fields.installmentsPreview())).toBe(1190000);
    // Con centavos en alguna cuota se muestran, para que lo que se ve sume la deuda.
    expect(fields.previewDecimals()).toBe(2);
  });

  // Mismos casos y resultados que `installment-schedule-calculator.spec.ts` del servidor.
  for (const [frequency, first, dates] of [
    ['monthly', '2027-01-31', ['2027-01-31', '2027-03-03', '2027-03-31']],
    ['monthly', '2028-01-31', ['2028-01-31', '2028-03-02', '2028-03-31']],
    ['monthly', '2026-11-30', ['2026-11-30', '2026-12-30', '2027-01-30']],
    ['biweekly', '2027-01-24', ['2027-01-24', '2027-02-08', '2027-02-23']],
    ['weekly', '2027-01-24', ['2027-01-24', '2027-01-31', '2027-02-07']],
  ] as const) {
    it(`${frequency} desde ${first}: las mismas fechas que guarda el servidor`, () => {
      const rows = preview(9000, frequency, first).installmentsPreview();
      expect(rows.map((row) => row.due_date)).toEqual([...dates]);
    });
  }

  it('sin centavos en las cuotas se muestran los valores como siempre', () => {
    expect(preview(9000, 'monthly', '2027-01-24').previewDecimals()).toBeUndefined();
  });

  it('con interés simple y compuesto reparte igual que el servidor', () => {
    expect(
      preview(10000, 'monthly', '2027-01-24', 3, { rate: 24, type: 'simple' })
        .installmentsPreview()
        .map((row) => row.amount),
    ).toEqual([3533.33, 3533.33, 3533.34]);
    TestBed.resetTestingModule();
    expect(
      preview(10000, 'monthly', '2027-01-24', 3, { rate: 24, type: 'compound' })
        .installmentsPreview()
        .map((row) => row.amount),
    ).toEqual([3537.36, 3537.36, 3537.36]);
  });
});
