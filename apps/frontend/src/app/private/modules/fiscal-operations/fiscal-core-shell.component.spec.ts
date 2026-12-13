import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ActivatedRoute, Router, provideRouter } from '@angular/router';

import { FiscalCoreShellComponent } from './fiscal-core-shell.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import type { FiscalArea } from '../../../core/models/fiscal-status.model';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';
import { FiscalPendingService } from '../../../core/services/fiscal-pending.service';
import type { EmissionPending } from '../../../core/models/fiscal-pending.model';
import {
  FISCAL_SETUP_COPY,
  FiscalModuleNoticeComponent,
} from '../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';

/**
 * F3-R4 (R2, R6 · Q33/DT-66): Operación fiscal always shows its tabs. Without
 * any active area a light band offers the setup above them: always shown, with
 * no way to dismiss it and no modal. The organization panel keeps today's
 * activation panel until F6.
 */
describe('FiscalCoreShellComponent — pestañas siempre, banda de configuración (F3-R4)', () => {
  const activeAreas = signal<FiscalArea[]>([]);
  const pendingStub = {
    emissionPending: signal<EmissionPending>({}),
    ensureFresh: jasmine.createSpy('ensureFresh').and.resolveTo(),
  };
  let owner: boolean;
  let permissions: string[];

  function render(scope: 'store' | 'organization' = 'store'): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            fiscalStatus: signal(null),
            activeFiscalAreas: activeAreas,
            isOwner: () => owner,
            hasAnyRole: () => false,
            hasPermission: (permission: string) => permissions.includes(permission),
            selectedAppType: () => 'STORE_ADMIN',
          },
        },
        { provide: AccessGateService, useValue: { planSwitch: () => null } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        { provide: FiscalPendingService, useValue: pendingStub },
        {
          provide: ActivatedRoute,
          useValue: { pathFromRoot: [{ snapshot: { data: { fiscalApiScope: scope } } }] },
        },
      ],
    });
    // JIT render with only the real setup band (F4 moved it into the common
    // notice component); the rest of the children are out of this test.
    TestBed.overrideComponent(FiscalCoreShellComponent, {
      set: { imports: [FiscalModuleNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(FiscalCoreShellComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    activeAreas.set([]);
    pendingStub.emissionPending.set({});
    pendingStub.ensureFresh.calls.reset();
    owner = true;
    permissions = [];
  });

  it('sin áreas activas: banda arriba de las pestañas, sin ventana emergente ni «Ahora no»', () => {
    const host = render();
    const band = host.querySelector('[data-testid="fiscal-setup-band"]');
    const header = host.querySelector('app-sticky-header');
    expect(band).not.toBeNull();
    expect(header).not.toBeNull();
    // The band goes before the tabs header and never replaces the module.
    expect(band!.compareDocumentPosition(header!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelector('router-outlet')).not.toBeNull();
    expect(host.querySelector('app-fiscal-management-panel')).toBeNull();
    expect(host.querySelector('app-modal')).toBeNull();
    expect(host.textContent).not.toContain('Ahora no');
    expect(host.querySelectorAll('app-alert-banner button').length).toBe(0);
    // F4 moved the band into the common component without changing its text.
    expect(band!.textContent).toContain('Tu configuración fiscal está pendiente');
    expect(band!.textContent).toContain(
      'Puedes entrar y revisar todos los módulos. Para emitir documentos electrónicos y llevar la contabilidad automática, completa la configuración fiscal.',
    );
    expect(FISCAL_SETUP_COPY.fiscal.heading).toBe('Tu configuración fiscal está pendiente');
    expect(host.querySelectorAll('button').length).toBe(0);
    // Not activated: nothing to ask the checklist for yet.
    expect(pendingStub.ensureFresh).not.toHaveBeenCalled();
  });

  it('F5-R15: la banda se pinta también con un área activa (ahí muestra los pendientes)', () => {
    activeAreas.set(['invoicing']);
    const host = render();
    // Not activated is over: no F3 band...
    expect(host.querySelector('[data-testid="fiscal-setup-band"]')).toBeNull();
    // ...but the same component stays mounted to show what is still pending.
    expect(host.querySelector('app-fiscal-module-notice')).not.toBeNull();
    expect(pendingStub.ensureFresh).toHaveBeenCalledWith('store', null);
    expect(host.querySelector('[data-testid="fiscal-setup-notice"]')).toBeNull();
    expect(host.querySelector('app-sticky-header')).not.toBeNull();
  });

  it('F5-R15: área activa con pendientes: «Así no va a funcionar la emisión» arriba de las pestañas', () => {
    activeAreas.set(['accounting']);
    pendingStub.emissionPending.set({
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
    const host = render();
    const notice = host.querySelector('[data-testid="fiscal-setup-notice"]');
    expect(notice?.textContent).toContain('Así no va a funcionar la emisión');
    expect(notice?.textContent).toContain('Falta: Certificado digital.');
    expect(host.querySelectorAll('[data-testid="fiscal-setup-band"], [data-testid="fiscal-setup-notice"]').length).toBe(1);
  });

  it('panel de organización sin áreas activas: el panel de activación de hoy (sin cambios hasta F6)', () => {
    const host = render('organization');
    expect(host.querySelector('app-fiscal-management-panel')).not.toBeNull();
    expect(host.querySelector('app-sticky-header')).toBeNull();
    expect(host.querySelector('app-fiscal-module-notice')).toBeNull();
  });

  it('plataforma: sin banda (siempre opera)', () => {
    const host = render('platform' as 'store');
    expect(host.querySelector('app-fiscal-module-notice')).toBeNull();
  });
  // --- C6 / C4 (Parte C) ------------------------------------------------------

  function shellComponent(scope: 'store' | 'organization' | 'platform' = 'store'): FiscalCoreShellComponent {
    render(scope as 'store');
    return TestBed.createComponent(FiscalCoreShellComponent).componentInstance;
  }

  it('C6: «Configuración fiscal» aparece para quien gestiona lo fiscal', () => {
    activeAreas.set(['invoicing']);
    const actions = shellComponent().headerActions();
    const button = actions.find((a) => a.id === 'fiscal-settings');
    expect(button?.label).toBe('Configuración fiscal');
    expect(button?.icon).toBe('list-checks');
  });

  it('C6: sin permiso de gestión fiscal no aparece', () => {
    owner = false;
    const actions = shellComponent().headerActions();
    expect(actions.some((a) => a.id === 'fiscal-settings')).toBeFalse();
  });

  it('C6: en plataforma no aparece', () => {
    const actions = shellComponent('platform').headerActions();
    expect(actions.some((a) => a.id === 'fiscal-settings')).toBeFalse();
  });

  it('C6: el botón lleva a /admin/fiscal/activation', () => {
    const component = shellComponent();
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    component.onActionClicked('fiscal-settings');
    expect(navigate).toHaveBeenCalledWith('/admin/fiscal/activation');
  });

  it('C4: las pestañas usan los textos en lenguaje claro', () => {
    const labels = shellComponent().stickyHeaderTabs().map((t) => t.label);
    expect(labels).toEqual([
      'Resumen',
      'Datos de la empresa',
      'Calendario de impuestos',
      'Declaraciones por presentar',
      'Cierre del mes',
      'Historial y soportes',
      'Tarifas y topes del año',
    ]);
  });
});
