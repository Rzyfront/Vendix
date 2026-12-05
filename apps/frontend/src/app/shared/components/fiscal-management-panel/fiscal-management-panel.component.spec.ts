import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { FiscalManagementPanelComponent } from './fiscal-management-panel.component';
import { FiscalActivationWizardService } from '../../../core/services/fiscal-activation-wizard.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { StoreSettingsService } from '../../../private/modules/store/settings/general/services/store-settings.service';
import {
  FiscalArea,
  FiscalAreaStatus,
  FiscalStatusBlock,
} from '../../../core/models/fiscal-status.model';

/**
 * QUI-1079: the area card shows the pending wizard step with its Spanish
 * label («Paso pendiente: Validación»), never the internal key.
 */
describe('FiscalManagementPanelComponent · Paso pendiente', () => {
  const fiscalStatus = signal<FiscalStatusBlock | null>(null);

  function areaStatus(currentStep: string | null): FiscalAreaStatus {
    return {
      state: currentStep ? 'WIP' : 'INACTIVE',
      wizard: {
        selected_areas: [],
        step_sequence: [],
        current_step: currentStep as FiscalAreaStatus['wizard']['current_step'],
        completed_steps: [],
        step_refs: {},
        step_data: {},
        started_at: null,
        updated_at: null,
      },
      detector_signals: {},
      locked_reasons: [],
      activated_at: null,
      locked_at: null,
      updated_at: null,
    };
  }

  function render(steps: Partial<Record<FiscalArea, string | null>>): string[] {
    fiscalStatus.set({
      invoicing: areaStatus(steps.invoicing ?? null),
      accounting: areaStatus(steps.accounting ?? null),
      payroll: areaStatus(steps.payroll ?? null),
    });
    const fixture = TestBed.createComponent(FiscalManagementPanelComponent);
    fixture.detectChanges();
    const nodes = fixture.nativeElement.querySelectorAll(
      '[data-testid="pending-step"]',
    ) as NodeListOf<HTMLElement>;
    return Array.from(nodes).map((node) => node.textContent!.trim());
  }

  beforeEach(() => {
    fiscalStatus.set(null);
    const service = {
      effectiveFiscalStatus: fiscalStatus,
      lastStatus: signal(null),
      loading: signal(false),
      error: signal<string | null>(null),
      targetStoreId: signal<number | null>(null),
      userScope: signal<'store' | 'organization'>('store'),
      fiscalDataOwner: signal<'organization' | 'store'>('store'),
      loadStatus: jasmine.createSpy('loadStatus').and.resolveTo(undefined),
      restoreWizardFromCurrentStatus: jasmine.createSpy('restore'),
      checkIrreversibility: jasmine.createSpy('checkIrreversibility'),
      deactivate: jasmine.createSpy('deactivate'),
    };

    TestBed.configureTestingModule({
      imports: [FiscalManagementPanelComponent],
      providers: [
        provideRouter([]),
        { provide: FiscalActivationWizardService, useValue: service },
        { provide: AuthFacade, useValue: { activeFiscalAreas: () => [] } },
        {
          provide: StoreSettingsService,
          useValue: { getFiscalData: () => of({ data: null }) },
        },
      ],
    });
  });

  it('shows «Paso pendiente: Validación» for the validation step', () => {
    expect(render({ payroll: 'validation' })).toEqual([
      'Paso pendiente: Validación',
    ]);
  });

  it('translates any other known step (payroll_config)', () => {
    expect(render({ payroll: 'payroll_config' })).toEqual([
      'Paso pendiente: Nómina',
    ]);
  });

  it('humanizes an unknown step key instead of printing it raw', () => {
    const lines = render({ accounting: 'tax_review' });
    expect(lines).toEqual(['Paso pendiente: Tax review']);
    expect(lines[0]).not.toContain('tax_review');
  });

  it('hides the line when the area has no current_step', () => {
    expect(render({})).toEqual([]);
  });
});
