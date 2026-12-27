import { PanelHistoryService } from '../../services/panel-history.service';
import { Component, NO_ERRORS_SCHEMA, computed, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';

import { FiscalActivationWizardComponent } from './fiscal-activation-wizard.component';
import { FiscalActivationWizardService } from '../../../core/services/fiscal-activation-wizard.service';
import {
  FiscalArea,
  FiscalWizardStepId,
  buildFiscalWizardSequence,
} from '../../../core/models/fiscal-status.model';

/** Paso de prueba: el contrato `FiscalWizardStepHost` sin formularios reales. */
class StepState {
  static valid = signal(true);
  static submitting = signal(false);
  static warnings = signal<string[]>([]);
  static submit = jasmine.createSpy('submit');
}

class StubStep {
  readonly valid = StepState.valid;
  readonly submitting = StepState.submitting;
  readonly warnings = StepState.warnings;
  submit = (...args: unknown[]) => StepState.submit(...args);
}

@Component({ selector: 'app-fiscal-area-selection-step', standalone: true, template: '' })
class StubAreas extends StubStep {
  readonly stepId: FiscalWizardStepId = 'area_selection';
}
@Component({ selector: 'app-fiscal-legal-data-step', standalone: true, template: '' })
class StubLegal extends StubStep {
  readonly stepId: FiscalWizardStepId = 'legal_data';
}
@Component({ selector: 'app-fiscal-default-taxes-step', standalone: true, template: '' })
class StubTaxes extends StubStep {
  readonly stepId: FiscalWizardStepId = 'default_taxes';
}
@Component({ selector: 'app-fiscal-validation-step', standalone: true, template: '' })
class StubValidation extends StubStep {
  readonly stepId: FiscalWizardStepId = 'validation';
}

/**
 * F5-R12 · R13: el asistente general es permisivo. «Continuar» y «Finalizar» solo
 * se deshabilitan mientras guarda; los avisos no bloquean; el stepper salta.
 */
describe('FiscalActivationWizardComponent (F5 asistente permisivo)', () => {
  let selectedAreas: ReturnType<typeof signal<FiscalArea[]>>;
  let currentStepIndex: ReturnType<typeof signal<number>>;
  let serviceSubmitting: ReturnType<typeof signal<boolean>>;
  let stepWarnings: ReturnType<typeof signal<Partial<Record<FiscalWizardStepId, string[]>>>>;
  let completed: ReturnType<typeof signal<FiscalWizardStepId[]>>;
  let service: Record<string, unknown>;
  let navigate: jasmine.Spy;

  function setup(query: Record<string, string> = {}) {
    selectedAreas = signal<FiscalArea[]>(['invoicing']);
    currentStepIndex = signal(1);
    serviceSubmitting = signal(false);
    stepWarnings = signal({});
    completed = signal<FiscalWizardStepId[]>([]);
    const stepSequence = computed(() => buildFiscalWizardSequence(selectedAreas()));
    service = {
      selectedAreas,
      currentStepIndex,
      stepSequence,
      currentStep: computed(() => stepSequence()[currentStepIndex()] ?? null),
      submitting: serviceSubmitting,
      stepWarnings,
      completedSteps: completed,
      realSatisfiedDataSteps: signal(new Set<FiscalWizardStepId>()),
      isDataStep: (step: FiscalWizardStepId) =>
        !['area_selection', 'validation'].includes(step),
      progressLabel: signal('1/4'),
      error: signal<string | null>(null),
      errorMissing: signal([]),
      fiscalDataOwner: signal<'organization' | 'store'>('store'),
      userScope: signal('store'),
      lastStatus: signal(null),
      targetStoreId: signal<number | null>(null),
      loadStatus: jasmine.createSpy('loadStatus').and.resolveTo(null),
      loadPrefill: jasmine.createSpy('loadPrefill').and.resolveTo(null),
      restoreWizardFromCurrentStatus: jasmine.createSpy('restore'),
      effectiveSatisfiedSteps: signal<FiscalWizardStepId[]>([]),
      skipStep: jasmine.createSpy('skipStep'),
      goToStep: jasmine.createSpy('goToStep'),
    };
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    StepState.valid.set(true);
    StepState.submitting.set(false);
    StepState.warnings.set([]);
    StepState.submit = jasmine.createSpy('submit').and.resolveTo({ ref: {} });

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: FiscalActivationWizardService, useValue: service },
        { provide: Router, useValue: { navigate } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: { get: (key: string) => query[key] ?? null } },
          },
        },
      ],
    });
    TestBed.overrideComponent(FiscalActivationWizardComponent, {
      set: {
        imports: [StubAreas, StubLegal, StubTaxes, StubValidation],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
    const fixture = TestBed.createComponent(FiscalActivationWizardComponent);
    fixture.detectChanges();
    return fixture;
  }

  const buttons = (fixture: { nativeElement: HTMLElement }) =>
    Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('footer button'),
    );
  const button = (fixture: { nativeElement: HTMLElement }, label: string) =>
    buttons(fixture).find((b) => b.textContent?.includes(label)) as HTMLButtonElement;

  it('«Continuar» queda habilitado aunque el formulario del paso sea inválido', () => {
    const fixture = setup();
    StepState.valid.set(false);
    fixture.detectChanges();
    expect(button(fixture, 'Continuar').disabled).toBeFalse();
  });

  it('con datos inválidos muestra arriba del paso el aviso con el texto exacto', () => {
    const fixture = setup();
    currentStepIndex.set(1); // legal_data (ngOnInit arranca en 0)
    StepState.warnings.set(['El NIT tiene caracteres no válidos', 'Falta el régimen tributario']);
    fixture.detectChanges();
    const banner = fixture.nativeElement.querySelector('[data-testid="fiscal-wizard-step-warnings"]');
    expect(banner).not.toBeNull();
    expect(banner.textContent.trim()).toBe(
      'Así no va a funcionar la emisión: El NIT tiene caracteres no válidos, Falta el régimen tributario',
    );
    // El aviso va antes del paso.
    const step = fixture.nativeElement.querySelector('app-fiscal-legal-data-step');
    expect(banner.compareDocumentPosition(step) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('sin avisos no pinta el aviso', () => {
    const fixture = setup();
    expect(fixture.nativeElement.querySelector('[data-testid="fiscal-wizard-step-warnings"]')).toBeNull();
  });

  it('se deshabilita solo mientras guarda (servicio o paso)', () => {
    const fixture = setup();
    serviceSubmitting.set(true);
    fixture.detectChanges();
    expect(button(fixture, 'Continuar').disabled).toBeTrue();
    serviceSubmitting.set(false);
    StepState.submitting.set(true);
    fixture.detectChanges();
    expect(button(fixture, 'Continuar').disabled).toBeTrue();
    StepState.submitting.set(false);
    fixture.detectChanges();
    expect(button(fixture, 'Continuar').disabled).toBeFalse();
  });

  it('el stepper deja saltar a cualquier paso', () => {
    const fixture = setup();
    const cmp = fixture.componentInstance;
    const last = (service['stepSequence'] as () => unknown[])().length - 1;
    for (let index = 0; index <= last; index++) {
      expect(cmp.canNavigateToStep(index)).withContext(String(index)).toBeTrue();
    }
    cmp.goToStep(last);
    expect(currentStepIndex()).toBe(last);
    cmp.goToStep(0);
    expect(currentStepIndex()).toBe(0);
    expect(cmp.canNavigateToStep(last + 1)).toBeFalse();
  });

  it('«Terminar» (último paso) queda habilitado con pendientes y navega a Operación fiscal', async () => {
    const fixture = setup();
    currentStepIndex.set((service['stepSequence'] as () => unknown[])().length - 1);
    StepState.valid.set(false);
    fixture.detectChanges();
    const finish = button(fixture, 'Finalizar activación');
    expect(finish.disabled).toBeFalse();
    const markFinished = spyOn(TestBed.inject(PanelHistoryService), 'finish');
    await fixture.componentInstance.finish();
    expect(StepState.submit).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/admin/fiscal']);
    expect(markFinished).toHaveBeenCalledBefore(navigate);
  });

  it('A1: sin áreas elegidas el botón de avanzar queda deshabilitado', () => {
    const fixture = setup();
    selectedAreas.set([]);
    currentStepIndex.set(0);
    fixture.detectChanges();
    expect(buttons(fixture).at(-1)!.disabled).toBeTrue();
  });

  it('un paso que no pudo guardar por estar incompleto deja continuar: avanza sin guardar', async () => {
    const fixture = setup();
    currentStepIndex.set(2); // default_taxes
    StepState.valid.set(false);
    StepState.submit = jasmine.createSpy('submit').and.resolveTo(null);
    fixture.detectChanges();
    await fixture.componentInstance.onNext();
    expect(service['skipStep']).toHaveBeenCalled();
  });

  it('un error real del backend (paso válido que devuelve null) no avanza', async () => {
    const fixture = setup();
    currentStepIndex.set(2);
    StepState.valid.set(true);
    StepState.submit = jasmine.createSpy('submit').and.resolveTo(null);
    fixture.detectChanges();
    await fixture.componentInstance.onNext();
    expect(service['skipStep']).not.toHaveBeenCalled();
  });

  it('el stepper marca «Con pendientes» el paso guardado con avisos, no «Hecho»', () => {
    const fixture = setup();
    currentStepIndex.set(2);
    stepWarnings.set({ legal_data: ['Falta el régimen tributario'] });
    completed.set(['legal_data']);
    fixture.detectChanges();
    const legal = fixture.componentInstance.wizardSteps().find((s) => s.label === 'Datos legales');
    expect(legal?.pending).toBeTrue();
    expect(legal?.completed).toBeFalse();
  });

  it('F5-R11: `?area=invoicing,accounting` preselecciona las áreas', () => {
    setup({ area: 'invoicing,accounting' });
    expect(selectedAreas()).toEqual(['invoicing', 'accounting']);
  });
});
