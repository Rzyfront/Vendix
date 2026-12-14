import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { of } from 'rxjs';

import {
  FiscalLegalDataStepComponent,
  INHERITED_LEGAL_DATA_INCOMPLETE,
  legalDataWarnings,
} from './fiscal-legal-data-step.component';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import { FiscalOperationsService } from '../../../../private/modules/fiscal-operations/services/fiscal-operations.service';
import { ToastService } from '../../toast/toast.service';

/** F5-R12: avisos de Datos legales (no bloquean guardar ni continuar). */
describe('legalDataWarnings', () => {
  it('NIT con caracteres no válidos y sin régimen: los dos avisos, en ese orden', () => {
    expect(legalDataWarnings({ nit: '90012A456', tax_regime: undefined })).toEqual([
      'El NIT tiene caracteres no válidos',
      'Falta el régimen tributario',
    ]);
  });

  it('NIT con puntos, guion o espacios es válido', () => {
    expect(legalDataWarnings({ nit: '900.123.456-7', tax_regime: 'COMUN' })).toEqual([]);
    expect(legalDataWarnings({ nit: '900 123 456', tax_regime: 'COMUN' })).toEqual([]);
  });

  it('sin NIT avisa que falta; sin régimen avisa que falta', () => {
    expect(legalDataWarnings({ nit: '', tax_regime: 'COMUN' })).toEqual(['Falta el NIT']);
    expect(legalDataWarnings({ nit: '900123456' })).toEqual(['Falta el régimen tributario']);
  });

  it('sin valor todavía no hay avisos', () => {
    expect(legalDataWarnings(null)).toEqual([]);
  });
});

/** F5-R12 + fix P2-1: el submit real del paso (no solo la función pura). */
describe('FiscalLegalDataStepComponent.submit', () => {
  const userScope = signal<'store' | 'organization'>('store');
  const lastStatus = signal<{ fiscal_scope: string } | null>(null);
  const wizard = {
    userScope,
    lastStatus,
    fiscalContextKey: signal<string | null>(null),
    storeContext: () => ({}),
    prefill: () => null,
    hydrateWizardDraft: () => null,
    saveWizardDraft: jasmine.createSpy('saveWizardDraft'),
    commitStep: jasmine.createSpy('commitStep').and.resolveTo(undefined),
    setStepWarnings: jasmine.createSpy('setStepWarnings'),
    skipStep: jasmine.createSpy('skipStep'),
  };
  const toast = { warning: jasmine.createSpy('warning') };
  let http: HttpTestingController;

  /** Formulario inválido: sin NIT y sin régimen. */
  const invalidValue = { nit: '', legal_name: 'Mi tienda' } as any;

  function create(valid: boolean) {
    const fixture = TestBed.createComponent(FiscalLegalDataStepComponent);
    const component = fixture.componentInstance;
    // The real <app-legal-data-form> is stubbed: only its value matters here.
    (component as any).form = () => ({
      markAllTouched: jasmine.createSpy('markAllTouched'),
      getValue: () => invalidValue,
    });
    component.valid.set(valid);
    return component;
  }

  beforeEach(() => {
    userScope.set('store');
    lastStatus.set(null);
    [wizard.commitStep, wizard.setStepWarnings, wizard.skipStep, toast.warning].forEach(
      (spy) => spy.calls.reset(),
    );
    TestBed.configureTestingModule({
      imports: [FiscalLegalDataStepComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: FiscalActivationWizardService, useValue: wizard },
        {
          provide: FiscalOperationsService,
          useValue: { getResponsibilitiesCatalog: () => of({ data: null }) },
        },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(FiscalLegalDataStepComponent, {
      set: { template: '', imports: [] },
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });

  it('guarda con el formulario inválido: PATCH de fiscal-data, avisos y paso confirmado', async () => {
    const component = create(false);

    const pending = component.submit();
    const req = http.expectOne((r) => r.url.endsWith('/store/settings/fiscal-data'));
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual(jasmine.objectContaining({ nit: '', legal_name: 'Mi tienda' }));
    req.flush({ data: {} });
    const result = await pending;

    expect(result).not.toBeNull();
    expect(wizard.setStepWarnings).toHaveBeenCalledWith('legal_data', [
      'Falta el NIT',
      'Falta el régimen tributario',
    ]);
    expect(wizard.commitStep).toHaveBeenCalledTimes(1);
    expect(component.localError()).toBeNull();
  });

  it('C7: junto a los avisos locales fusiona los warnings del PATCH (NIT cambiado con DIAN activa)', async () => {
    const message = 'Cambiaste el NIT con la DIAN activa: el certificado es del NIT anterior.';
    const component = create(false);

    const pending = component.submit();
    const req = http.expectOne((r) => r.url.endsWith('/store/settings/fiscal-data'));
    req.flush({
      data: {},
      warnings: [{ code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN', message }],
    });
    await pending;

    expect(wizard.setStepWarnings).toHaveBeenCalledWith('legal_data', [
      'Falta el NIT',
      'Falta el régimen tributario',
      message,
    ]);
  });

  it('datos heredados de la organización incompletos: avanza con el aviso, sin guardar nada', async () => {
    lastStatus.set({ fiscal_scope: 'ORGANIZATION' });
    const component = create(false);

    const result = await component.submit();

    expect(result).not.toBeNull();
    expect(wizard.skipStep).toHaveBeenCalledTimes(1);
    expect(wizard.setStepWarnings).toHaveBeenCalledWith('legal_data', [
      'La organización aún no completó sus datos legales',
    ]);
    expect(toast.warning).toHaveBeenCalledWith(INHERITED_LEGAL_DATA_INCOMPLETE);
    expect(component.warnings()).toEqual([INHERITED_LEGAL_DATA_INCOMPLETE]);
    expect(component.localError()).toBeNull();
    expect(wizard.commitStep).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it('datos heredados completos: confirma el paso como antes, sin aviso', async () => {
    lastStatus.set({ fiscal_scope: 'ORGANIZATION' });
    const component = create(true);

    const result = await component.submit();

    expect(result?.ref).toEqual(jasmine.objectContaining({ scope: 'ORGANIZATION', inherited: true }));
    expect(wizard.commitStep).toHaveBeenCalledTimes(1);
    expect(wizard.skipStep).not.toHaveBeenCalled();
    expect(component.warnings()).toEqual([]);
  });
});
