import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';

import { FiscalDefaultTaxesStepComponent } from './fiscal-default-taxes-step.component';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';

describe('FiscalDefaultTaxesStepComponent (legacy withholding filter)', () => {
  let http: { post: jasmine.Spy };
  let wizard: any;

  function create(): any {
    http = { post: jasmine.createSpy('post').and.returnValue(of({ data: { count: 0 } })) };
    wizard = {
      userScope: signal('store'),
      lastStatus: signal(null),
      prefill: signal(null),
      fiscalContextKey: signal(null),
      storeQuery: () => '',
      storeContext: () => ({}),
      commitStep: jasmine.createSpy('commitStep').and.resolveTo(),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: http },
        { provide: FiscalActivationWizardService, useValue: wizard },
      ],
    });
    return TestBed.runInInjectionContext(
      () => new FiscalDefaultTaxesStepComponent(),
    );
  }

  const cat = (name: string, tax_type: string | null, rate: number | null = 0.19) =>
    ({ name, tax_type, rate }) as any;

  it('does not forward withholding/reteiva/reteica/ica categories (C3)', () => {
    const cmp = create();

    const value = cmp.toTaxesFormValue({
      total_categories: 5,
      total_rates: 5,
      categories: [
        cat('IVA 19%', 'iva'),
        cat('Retención en la fuente', 'withholding', 0.025),
        cat('ReteIVA', 'reteiva', 0.15),
        cat('ReteICA', 'reteica', 0.0069),
        cat('ICA Bogotá', 'ica', 0.00966),
      ],
    });

    expect(value.taxes.map((t: any) => t.name)).toEqual(['IVA 19%']);
    expect(value.taxes[0].type).toBe('VAT');
    expect(value.taxes[0].percentage).toBe(19);
  });

  it('maps typed categories and keeps untyped rows as sales taxes, even «rete…» names (H7)', () => {
    const cmp = create();

    const value = cmp.toTaxesFormValue({
      total_categories: 4,
      total_rates: 4,
      categories: [
        cat('Impoconsumo 8%', 'inc', 0.08),
        cat('Retefuente 2.5%', null, 0.025),
        cat('Retención X', null, 0.19),
      ],
    });

    expect(value.taxes).toEqual([
      { name: 'Impoconsumo 8%', percentage: 8, type: 'INC' },
      { name: 'Retefuente 2.5%', percentage: 2.5, type: 'VAT' },
      { name: 'Retención X', percentage: 19, type: 'VAT' },
    ]);
  });

  it('H2: una categoría sin tipo con nombre ICA no se reenvía como IVA; «Electrónica» sí es IVA', () => {
    const cmp = create();

    const value = cmp.toTaxesFormValue({
      total_categories: 3,
      total_rates: 3,
      categories: [
        cat('ICA Bogotá', null, 0.0096),
        cat('Industria y Comercio Cali', null, 0.007),
        cat('Electrónica 19%', null, 0.19),
      ],
    });

    expect(value.taxes).toEqual([{ name: 'Electrónica 19%', percentage: 19, type: 'VAT' }]);
  });

  it('guessType: untyped names resolve to VAT/INC, never null (H7)', () => {
    const cmp = create();

    expect(cmp.guessType('IVA 19%')).toBe('VAT');
    expect(cmp.guessType('Impoconsumo')).toBe('INC');
    expect(cmp.guessType('ICA Medellín')).toBe('VAT');
    expect(cmp.guessType('Retención en la fuente')).toBe('VAT');
  });

  describe('H3: salesCount ignores legacy withholding rows', () => {
    async function withPrefill(categories: any[]): Promise<any> {
      const cmp = create();
      wizard.prefill.set({
        default_taxes: {
          total_categories: categories.length,
          total_rates: categories.length,
          categories,
        },
      });
      await cmp.loadInitial();
      // The template is not rendered here: stub the form child.
      cmp.form = () => ({
        markAllTouched: () => undefined,
        getValue: () => ({ mode: 'defaults', taxes: [] }),
      });
      return cmp;
    }

    it('only legacy withholdings: salesCount 0, no overwrite warning, force=false', async () => {
      const cmp = await withPrefill([
        cat('Retención en la fuente', 'withholding', 0.025),
        cat('ReteIVA', 'reteiva', 0.15),
      ]);

      expect(cmp.salesCount()).toBe(0);
      expect(cmp.initial().mode).toBe('defaults');

      const result = await cmp.submit();

      expect(cmp.confirmForceOpen()).toBeFalse();
      expect(http.post).toHaveBeenCalledTimes(1);
      expect(http.post.calls.mostRecent().args[1].force).toBeFalse();
      expect(result).not.toBeNull();
      expect(wizard.commitStep).toHaveBeenCalled();
    });

    it('untyped row named «Retención X» counts in salesCount like the backend (H7)', async () => {
      const cmp = await withPrefill([
        cat('Retención X', null, 0.19),
        cat('Retención en la fuente', 'withholding', 0.025),
      ]);

      expect(cmp.salesCount()).toBe(1);

      const pending = cmp.submit();
      await Promise.resolve();
      expect(cmp.confirmForceOpen()).toBeTrue();
      cmp.onCancelForce();
      expect(await pending).toBeNull();
    });

    it('one sales tax: salesCount 1 and the overwrite warning opens', async () => {
      const cmp = await withPrefill([
        cat('IVA 19%', 'iva'),
        cat('Retención en la fuente', 'withholding', 0.025),
      ]);

      expect(cmp.salesCount()).toBe(1);

      const pending = cmp.submit();
      await Promise.resolve();
      expect(cmp.confirmForceOpen()).toBeTrue();

      cmp.onCancelForce();
      expect(await pending).toBeNull();
      expect(http.post).not.toHaveBeenCalled();
    });

    it('inherited config with only legacy withholdings does not count as complete', async () => {
      const cmp = await withPrefill([
        cat('Retención en la fuente', 'withholding', 0.025),
      ]);
      wizard.lastStatus.set({ fiscal_scope: 'ORGANIZATION' });

      expect(cmp.readOnlyForStore()).toBeTrue();
      expect(await cmp.submit()).toBeNull();
      expect(cmp.localError()).toContain('todavía no tiene impuestos');
      expect(wizard.commitStep).not.toHaveBeenCalled();
    });
  });
});
