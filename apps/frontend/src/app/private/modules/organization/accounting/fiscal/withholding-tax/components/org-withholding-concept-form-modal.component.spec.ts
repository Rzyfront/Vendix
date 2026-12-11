import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { OrgWithholdingConceptFormModalComponent } from './org-withholding-concept-form-modal.component';
import { OrgWithholdingConcept } from '../interfaces/org-withholding.interface';

/**
 * r8 H13 — Como contador de la organización, quiero elegir la cuenta del
 * concepto de retención con el selector del PUC (solo la rama de su tipo) y
 * poder quitarla, para que vuelva a la cuenta por defecto del mapeo.
 */
describe('OrgWithholdingConceptFormModalComponent · cuenta del concepto (r8 H13)', () => {
  const concept: OrgWithholdingConcept = {
    id: 9,
    code: 'RF-01',
    name: 'Honorarios',
    rate: 0.1,
    min_uvt_threshold: 0,
    applies_to: 'services',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
    account_code: '236515',
    is_active: true,
    created_at: '2026-01-01',
  };

  function setup(value: OrgWithholdingConcept | null) {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    TestBed.overrideComponent(OrgWithholdingConceptFormModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(OrgWithholdingConceptFormModalComponent);
    fixture.componentRef.setInput('concept', value);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    const emitted: unknown[] = [];
    fixture.componentInstance.save.subscribe((dto) => emitted.push(dto));
    return { component: fixture.componentInstance, emitted };
  }

  it('al vaciar la cuenta de un concepto existente envía null', () => {
    const { component, emitted } = setup(concept);
    expect(component.form.controls['account_code'].value).toBe('236515');
    component.form.controls['account_code'].setValue(null);
    component.onSubmit();
    expect((emitted[0] as { account_code?: string | null }).account_code).toBeNull();
  });

  it('al crear sin cuenta no la envía', () => {
    const { component, emitted } = setup(null);
    component.form.patchValue({ code: 'RF-02', name: 'Compras', rate_pct: 2.5 });
    component.onSubmit();
    expect('account_code' in (emitted[0] as object)).toBeFalse();
  });

  it('el selector solo ofrece la rama del tipo y cambiar el tipo quita una cuenta ajena', () => {
    const { component } = setup(concept);
    expect(component.withholdingAccountPrefixes()).toEqual(['2365']);
    component.form.controls['withholding_type'].setValue('reteiva');
    expect(component.withholdingAccountPrefixes()).toEqual(['2367']);
    expect(component.form.controls['account_code'].value).toBeNull();
  });
});
