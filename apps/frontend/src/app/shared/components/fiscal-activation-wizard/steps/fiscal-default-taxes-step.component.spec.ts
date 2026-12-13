import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';

import { FiscalDefaultTaxesStepComponent } from './fiscal-default-taxes-step.component';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';

describe('FiscalDefaultTaxesStepComponent (legacy withholding filter)', () => {
  function create(): any {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: {} },
        {
          provide: FiscalActivationWizardService,
          useValue: {
            userScope: signal('store'),
            lastStatus: signal(null),
            prefill: signal(null),
            fiscalContextKey: signal(null),
          },
        },
      ],
    });
    return TestBed.runInInjectionContext(
      () => new FiscalDefaultTaxesStepComponent(),
    );
  }

  const cat = (name: string, tax_type: string | null, rate: number | null = 0.19) =>
    ({ name, tax_type, rate }) as any;

  it('does not forward withholding/reteiva/reteica categories', () => {
    const cmp = create();

    const value = cmp.toTaxesFormValue({
      total_categories: 4,
      total_rates: 4,
      categories: [
        cat('IVA 19%', 'iva'),
        cat('Retención en la fuente', 'withholding', 0.025),
        cat('ReteIVA', 'reteiva', 0.15),
        cat('ReteICA', 'reteica', 0.0069),
      ],
    });

    expect(value.taxes.map((t: any) => t.name)).toEqual(['IVA 19%']);
    expect(value.taxes[0].type).toBe('VAT');
    expect(value.taxes[0].percentage).toBe(19);
  });

  it('maps typed categories and drops untyped names that start with «rete»', () => {
    const cmp = create();

    const value = cmp.toTaxesFormValue({
      total_categories: 4,
      total_rates: 4,
      categories: [
        cat('Impoconsumo 8%', 'inc', 0.08),
        cat('ICA Bogotá', 'ica', 0.00966),
        cat('Retefuente 2.5%', null, 0.025),
        cat('Reteica Bogotá', null, 0.01),
      ],
    });

    expect(value.taxes).toEqual([
      { name: 'Impoconsumo 8%', percentage: 8, type: 'INC' },
      { name: 'ICA Bogotá', percentage: 0.966, type: 'ICA' },
    ]);
  });

  it('guessType: untyped names resolve to VAT/INC/ICA, «rete…» to null', () => {
    const cmp = create();

    expect(cmp.guessType('IVA 19%')).toBe('VAT');
    expect(cmp.guessType('Impoconsumo')).toBe('INC');
    expect(cmp.guessType('ICA Medellín')).toBe('ICA');
    expect(cmp.guessType('Retención en la fuente')).toBeNull();
    expect(cmp.guessType('ReteIVA')).toBeNull();
  });
});
