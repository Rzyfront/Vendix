import { TestBed } from '@angular/core/testing';
import { ComponentRef, provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';

import { ActivationCompanyStepComponent } from './activation-company-step.component';
import { FiscalOperationsService } from '../../../../../fiscal-operations/services/fiscal-operations.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';

/** C7: Activación › Empresa muestra los avisos del backend al guardar el NIT. */
describe('ActivationCompanyStepComponent.save (C7)', () => {
  const message = 'Cambiaste el NIT con la DIAN activa: el certificado es del NIT anterior.';
  const toast = {
    success: jasmine.createSpy('success'),
    warning: jasmine.createSpy('warning'),
    error: jasmine.createSpy('error'),
  };
  const patchSpy = jasmine.createSpy('patchFiscalDataSettings');

  function create() {
    // El constructor llama load() antes de que exista el input requerido.
    spyOn(ActivationCompanyStepComponent.prototype, 'load');
    const fixture = TestBed.createComponent(ActivationCompanyStepComponent);
    (fixture.componentRef as ComponentRef<ActivationCompanyStepComponent>).setInput('context', {
      scope: 'store',
      readOnly: false,
      readOnlyReason: null,
      legalDataComplete: false,
    });
    const component = fixture.componentInstance;
    (component as any).legalForm = () => ({
      markAllTouched: () => undefined,
      describeProblems: () => [],
      getValue: () => ({ nit: '900123456', legal_name: 'Mi tienda' }),
    });
    component.valid.set(true);
    return component;
  }

  beforeEach(() => {
    [toast.success, toast.warning, toast.error, patchSpy].forEach((s) => s.calls.reset());
    TestBed.configureTestingModule({
      imports: [ActivationCompanyStepComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: toast },
        {
          provide: FiscalOperationsService,
          useValue: {
            getResponsibilitiesCatalog: () => of({ data: null }),
            getFiscalDataSettings: () => of({ data: { fiscal_data: null } }),
            patchFiscalDataSettings: patchSpy,
          },
        },
      ],
    });
    TestBed.overrideComponent(ActivationCompanyStepComponent, {
      set: { template: '', imports: [] },
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('si el PATCH devuelve warnings los muestra como aviso (toast warning)', () => {
    patchSpy.and.returnValue(
      of({ data: {}, warnings: [{ code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN', message }] }),
    );
    create().save();

    expect(toast.success).toHaveBeenCalledWith('Datos de la empresa guardados');
    expect(toast.warning).toHaveBeenCalledOnceWith(message);
  });

  it('sin warnings no muestra ningún aviso', () => {
    patchSpy.and.returnValue(of({ data: {} }));
    create().save();

    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
