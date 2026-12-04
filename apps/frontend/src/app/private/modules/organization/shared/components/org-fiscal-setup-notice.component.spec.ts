import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';

import { OrgFiscalSetupNoticeComponent } from './org-fiscal-setup-notice.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { FiscalActivationWizardService } from '../../../../../core/services/fiscal-activation-wizard.service';
import type { FiscalStatusBlock } from '../../../../../core/models/fiscal-status.model';
import { FiscalPendingService } from '../../../../../core/services/fiscal-pending.service';
import type { EmissionPending } from '../../../../../core/models/fiscal-pending.model';

function block(state: string): FiscalStatusBlock {
  const value = { state, wizard: { completed_steps: [] } };
  return { invoicing: value, accounting: value, payroll: value } as unknown as FiscalStatusBlock;
}

/**
 * F4-R9 (R7, R9 · DT-66): the organization panel shows the setup band with
 * the entity status (fiscal_scope ORGANIZATION) or with the status of the
 * store chosen in the selector (STORE); nothing without a chosen store.
 */
describe('OrgFiscalSetupNoticeComponent (F4-R9)', () => {
  const scope = signal<'STORE' | 'ORGANIZATION'>('ORGANIZATION');
  const entity = signal<FiscalStatusBlock | null>(block('INACTIVE'));
  const lastStatus = signal<unknown>(null);
  const emissionPending = signal<EmissionPending>({});
  const ensureFresh = jasmine.createSpy('ensureFresh').and.resolveTo();
  let loadStatus: jasmine.Spy;

  function render(storeId: number | null): HTMLElement {
    loadStatus = jasmine.createSpy('loadStatus').and.resolveTo(undefined);
    TestBed.configureTestingModule({
      imports: [OrgFiscalSetupNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope: scope,
            fiscalStatus: entity,
            activeFiscalAreas: signal([]),
            isOwner: () => true,
            hasAnyRole: () => false,
            hasPermission: () => false,
            selectedAppType: () => 'ORG_ADMIN',
          },
        },
        { provide: AccessGateService, useValue: { planSwitch: () => null } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        {
          provide: FiscalActivationWizardService,
          useValue: { lastStatus, loading: signal(false), loadStatus },
        },
        { provide: FiscalPendingService, useValue: { emissionPending, ensureFresh } },
      ],
    });
    const fixture = TestBed.createComponent(OrgFiscalSetupNoticeComponent);
    fixture.componentRef.setInput('area', 'invoicing');
    fixture.componentRef.setInput('storeId', storeId);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const band = (host: HTMLElement) => host.querySelector('[data-testid="fiscal-setup-band"]') as HTMLElement | null;

  beforeEach(() => {
    TestBed.resetTestingModule();
    scope.set('ORGANIZATION');
    entity.set(block('INACTIVE'));
    lastStatus.set(null);
    emissionPending.set({});
    ensureFresh.calls.reset();
  });

  it('ORGANIZATION: usa el estado de la entidad y no pide el de las tiendas', () => {
    const host = render(null);
    expect(band(host)?.textContent).toContain('Aún no has configurado la facturación electrónica');
    expect(band(host)?.textContent).toContain('Empezar configuración asistida');
    expect(loadStatus).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    entity.set(block('ACTIVE'));
    expect(band(render(null))).toBeNull();
  });

  it('STORE: usa el estado de la tienda elegida, sin ids en el texto', () => {
    scope.set('STORE');
    entity.set(block('ACTIVE')); // the entity status must not decide
    lastStatus.set({
      store_statuses: [
        { store_id: 11, store_name: 'Norte', fiscal_status: block('INACTIVE') },
        { store_id: 12, store_name: 'Sur', fiscal_status: block('ACTIVE') },
      ],
    });
    const north = render(11);
    expect(band(north)?.textContent).toContain('Aún no has configurado la facturación electrónica');
    expect(north.textContent).not.toContain('11');
    TestBed.resetTestingModule();
    expect(band(render(12))).toBeNull();
  });

  it('STORE sin tienda elegida o sin estado cargado: nada, y pide el estado una vez', () => {
    scope.set('STORE');
    expect(band(render(null))).toBeNull();
    expect(loadStatus).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();
    expect(band(render(11))).toBeNull();
  });

  it('F5-R15: tienda elegida ya activa con pendientes: la misma banda los muestra, del checklist de la organización', () => {
    scope.set('STORE');
    lastStatus.set({
      store_statuses: [{ store_id: 12, store_name: 'Sur', fiscal_status: block('ACTIVE') }],
    });
    emissionPending.set({
      invoicing: [
        {
          key: 'certificate',
          label: 'Certificado digital',
          family: 'invoicing',
          blocks_emission: true,
          action_route: '/admin/invoicing/activation',
        },
      ],
    });
    const host = render(12);
    expect(ensureFresh).toHaveBeenCalledWith('organization', 12);
    expect(band(host)).toBeNull();
    expect(host.querySelector('[data-testid="fiscal-setup-notice"]')?.textContent).toContain(
      'Falta: Certificado digital.',
    );
  });
});
