import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';

import { WithholdingConceptFormModalComponent } from './withholding-concept-form-modal.component';
import { WithholdingTaxService } from '../services/withholding-tax.service';
import { ToastService } from '../../../../../shared/components';
import { WithholdingConcept } from '../interfaces/withholding.interface';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { AccountCodeSelectComponent } from '../../products/components/account-code-select.component';
import { AccountMappingDefaultsService } from '../../../../../shared/services/account-mapping-defaults.service';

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

  function setup(opts: { fail?: unknown; createResponse?: unknown; status?: string; renderTemplate?: boolean } = {}) {
    const service = {
      createConcept: jasmine.createSpy('createConcept').and.returnValue(of(opts.createResponse ?? {})),
      updateConcept: jasmine
        .createSpy('updateConcept')
        .and.returnValue(opts.fail ? throwError(() => opts.fail) : of({})),
    };
    const toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      warning: jasmine.createSpy('warning'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: WithholdingTaxService, useValue: service },
        { provide: ToastService, useValue: toast },
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: TenantFacade,
          useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null },
        },
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () =>
              of([
                { mapping_key: 'withholding.practiced.retefuente_payable', account_code: '236540', effective_account_code: '236540', effective_account_name: 'Compras', account_status: opts.status },
                { mapping_key: 'withholding.practiced.reteiva_payable', account_code: '236705', effective_account_code: '236705', effective_account_name: 'Retención de IVA' },
              ]),
          },
        },
      ],
    });
    if (!opts.renderTemplate) {
      TestBed.overrideComponent(WithholdingConceptFormModalComponent, {
        set: { template: '', imports: [] },
      });
    }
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

  it('r5 H8: al cambiar el tipo se limpia la cuenta de otra rama y se conserva la de la misma', () => {
    const { fixture, component } = setup();
    openWith(fixture, null);
    component.form.patchValue({ withholding_type: 'retefuente', account_code: '236525' });
    component.form.controls.withholding_type.setValue('reteiva');
    expect(component.form.controls.account_code.value).toBeNull();
    component.form.patchValue({ account_code: '236705' });
    component.form.controls.withholding_type.setValue('reteiva');
    expect(component.form.controls.account_code.value).toBe('236705');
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

  it('si la cuenta del sistema no corresponde en el plan, avisa sin bloquear: el concepto se guardó', () => {
    const notice =
      'La cuenta del sistema no corresponde en tu plan; este concepto usará el mapeo de retención (revisa Mapeos)';
    const { fixture, component, toast } = setup({
      createResponse: { success: true, data: { id: 1, account_notice: notice } },
    });
    openWith(fixture, null);
    component.form.patchValue({ code: 'RF-04', name: 'Servicios', rate: 4 });
    component.onSave();
    expect(toast.success).toHaveBeenCalledWith('Concepto creado exitosamente');
    expect(toast.warning).toHaveBeenCalledOnceWith(notice);
    expect(component.isOpen()).toBeFalse();
  });

  it('sin aviso del backend no muestra advertencia', () => {
    const { fixture, component, toast } = setup();
    openWith(fixture, null);
    component.form.patchValue({ code: 'RF-05', name: 'Honorarios', rate: 10 });
    component.onSave();
    expect(toast.warning).not.toHaveBeenCalled();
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

  /** QUI-1245 — plantilla real: misma cuenta por defecto y mismo aviso que en organización. */
  describe('QUI-1245: cuenta por defecto según el tipo', () => {
    const inherited = (fixture: ReturnType<typeof setup>['fixture']) =>
      (
        fixture.debugElement.query(By.directive(AccountCodeSelectComponent))
          .componentInstance as AccountCodeSelectComponent
      ).inheritedAccount();
    const alertText = (fixture: ReturnType<typeof setup>['fixture']) =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('p.text-error[role="alert"]')
        ?.textContent?.trim();

    it('dice qué cuenta usará el motor y cambia con el tipo de retención', () => {
      const { fixture, component } = setup({ renderTemplate: true });
      openWith(fixture, null);
      expect(inherited(fixture)).toEqual({ code: '236540', name: 'Compras' });
      component.form.controls.withholding_type.setValue('reteiva');
      fixture.detectChanges();
      expect(inherited(fixture)).toEqual({ code: '236705', name: 'Retención de IVA' });
      expect(alertText(fixture)).toBeUndefined();
    });

    it('si la cuenta por defecto no sirve, no la ofrece y avisa en rojo solo en ese tipo', () => {
      const { fixture, component } = setup({ renderTemplate: true, status: 'not_postable' });
      openWith(fixture, null);
      expect(inherited(fixture)).toBeNull();
      expect(alertText(fixture)).toBe(
        'La cuenta por defecto no sirve: los asientos irán a Partidas por clasificar. Corrígela en Mapeos.',
      );
      component.form.controls.withholding_type.setValue('reteiva');
      fixture.detectChanges();
      expect(alertText(fixture)).toBeUndefined();
    });
  });
});
