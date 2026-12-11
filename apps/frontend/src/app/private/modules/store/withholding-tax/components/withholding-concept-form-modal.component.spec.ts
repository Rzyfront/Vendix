import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { WithholdingConceptFormModalComponent } from './withholding-concept-form-modal.component';
import { WithholdingTaxService } from '../services/withholding-tax.service';
import { ToastService } from '../../../../../shared/components';
import { WithholdingConcept } from '../interfaces/withholding.interface';

/**
 * C5 — el concepto de retención elige su cuenta con el selector del PUC
 * (solo la rama de su tipo: 2365, 2367 o 2368) y vaciarla al editar la devuelve al mapeo (null).
 */
describe('WithholdingConceptFormModalComponent · cuenta contable del concepto (C5)', () => {
  const concept: WithholdingConcept = {
    id: 9,
    code: 'RF-01',
    name: 'Compras generales',
    rate: 0.025,
    min_uvt_threshold: 27,
    applies_to: 'purchase',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
    account_code: '2365',
    is_active: true,
    created_at: '2026-01-01',
  };

  function setup(opts: { fail?: unknown } = {}) {
    const service = {
      createConcept: jasmine.createSpy('createConcept').and.returnValue(of({})),
      updateConcept: jasmine
        .createSpy('updateConcept')
        .and.returnValue(opts.fail ? throwError(() => opts.fail) : of({})),
    };
    const toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: WithholdingTaxService, useValue: service },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(WithholdingConceptFormModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(WithholdingConceptFormModalComponent);
    return { fixture, component: fixture.componentInstance, service, toast };
  }

  function openWith(fixture: ReturnType<typeof setup>['fixture'], value: WithholdingConcept | null) {
    fixture.componentRef.setInput('concept', value);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
  }

  it('el selector solo ofrece la rama de retención del tipo elegido (r5 H3)', () => {
    const { component } = setup();
    expect(component.withholdingAccountPrefixes()).toEqual(['2365']);
    component.form.controls.withholding_type.setValue('reteiva');
    expect(component.withholdingAccountPrefixes()).toEqual(['2367']);
    component.form.controls.withholding_type.setValue('reteica');
    expect(component.withholdingAccountPrefixes()).toEqual(['2368']);
  });

  it('crear con una subcuenta la envía; sin cuenta no envía el campo', () => {
    const { fixture, component, service } = setup();
    openWith(fixture, null);
    component.form.patchValue({ code: 'RF-02', name: 'Servicios', rate: 4, account_code: '236525' });
    component.onSave();
    expect(service.createConcept.calls.mostRecent().args[0].account_code).toBe('236525');

    component.isOpen.set(true);
    fixture.detectChanges();
    component.form.patchValue({ code: 'RF-03', name: 'Honorarios', rate: 10 });
    component.onSave();
    expect('account_code' in service.createConcept.calls.mostRecent().args[0]).toBeFalse();
  });

  it('editar y vaciar la cuenta envía null (vuelve al mapeo por defecto)', () => {
    const { fixture, component, service } = setup();
    openWith(fixture, concept);
    expect(component.form.getRawValue().account_code).toBe('2365');

    component.form.patchValue({ account_code: null });
    component.onSave();
    expect(service.updateConcept).toHaveBeenCalledWith(
      9,
      jasmine.objectContaining({ account_code: null }),
    );
  });

  it('si el backend rechaza la cuenta, muestra su mensaje y conserva el formulario', () => {
    const fail = new HttpErrorResponse({
      status: 422,
      error: {
        error_code: 'ACC_ENTITY_ACCOUNT_001',
        message:
          'El concepto de retención no se guardó: la cuenta 2365 es de agrupación y no acepta movimientos.',
      },
    });
    const { fixture, component, toast } = setup({ fail });
    openWith(fixture, concept);
    component.onSave();

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.calls.mostRecent().args[0]).toContain('agrupación');
    expect(component.isOpen()).toBeTrue();
    expect(component.saving()).toBeFalse();
  });
});
