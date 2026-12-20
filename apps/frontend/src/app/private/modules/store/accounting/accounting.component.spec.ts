import { TestBed } from '@angular/core/testing';
import { Component, NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { AccountingComponent } from './accounting.component';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../core/services/plan-paywall.service';
import { VexiUiHostRegistry } from '../../../../core/services/vexi-ui-host.registry';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import type { EmissionPending } from '../../../../core/models/fiscal-pending.model';
import {
  FISCAL_NOTICE_COPY,
  FiscalModuleNoticeComponent,
} from '../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import type { FiscalArea, FiscalStatusBlock } from '../../../../core/models/fiscal-status.model';

@Component({ standalone: true, template: '' })
class BlankPage {}

/**
 * F4-R1, F4-R6, F4-R7, F4-R13 (R4, R5, R7 · DT-19): the automatic accounting
 * notice sits in the accounting shell on every tab (not only «Flujos»), keeps
 * the old `data-testid` as alias, and the setup band goes under it.
 */
describe('AccountingComponent — aviso de contabilidad automática y banda (F4)', () => {
  const autoAccounting = signal<boolean | null>(false);
  const state = signal('INACTIVE');
  const emissionPending = signal<EmissionPending>({});
  const ensureFresh = jasmine.createSpy('ensureFresh').and.resolveTo();

  async function render(url: string): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [AccountingComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', component: BlankPage }]),
        { provide: Store, useValue: { dispatch: () => {}, select: () => of([]) } },
        { provide: VexiUiHostRegistry, useValue: { register: () => {}, unregister: () => {} } },
        {
          provide: AccessGateService,
          useValue: { planSwitch: (key: string) => (key === 'auto_accounting_enabled' ? autoAccounting() : null) },
        },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        { provide: FiscalPendingService, useValue: { emissionPending, ensureFresh } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => true,
            hasAnyRole: () => false,
            hasPermission: () => false,
            selectedAppType: () => 'STORE_ADMIN',
            fiscalStatus: () => {
              const value = { state: state(), wizard: { completed_steps: [] } };
              return { invoicing: value, accounting: value, payroll: value } as unknown as FiscalStatusBlock;
            },
            activeFiscalAreas: signal<FiscalArea[]>([]),
          },
        },
      ],
    });
    TestBed.overrideComponent(AccountingComponent, {
      set: { imports: [FiscalModuleNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    await TestBed.inject(Router).navigateByUrl(url);
    const fixture = TestBed.createComponent(AccountingComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    TestBed.resetTestingModule();
    autoAccounting.set(false);
    state.set('INACTIVE');
    emissionPending.set({});
    ensureFresh.calls.reset();
  });

  it('sin el interruptor: aviso R4 en todas las pestañas, con el alias del data-testid', async () => {
    for (const tab of ['chart-of-accounts', 'journal-entries', 'configuration/flows', 'cartera', 'taxes']) {
      TestBed.resetTestingModule();
      const host = await render(`/admin/accounting/${tab}`);
      const alias = host.querySelector('[data-testid="auto-accounting-plan-banner"]') as HTMLElement;
      expect(alias).withContext(tab).not.toBeNull();
      expect(alias.textContent).withContext(tab).toContain(
        'Vendix puede generar registros contables automáticos, pero tu plan no tiene esta funcionalidad',
      );
      expect(alias.textContent).withContext(tab).toContain(FISCAL_NOTICE_COPY.auto_accounting.body);
      expect(alias.textContent).withContext(tab).toContain('Ver planes y mejorar');
      // One notice, never duplicated.
      expect(host.querySelectorAll('[data-testid="fiscal-module-notice"]').length).withContext(tab).toBe(1);
    }
  });

  it('banda de configuración debajo del aviso de plan (F4-R13)', async () => {
    const host = await render('/admin/accounting/chart-of-accounts');
    const notice = host.querySelector('[data-testid="fiscal-module-notice"]')!;
    const band = host.querySelector('[data-testid="fiscal-setup-band"]') as HTMLElement;
    expect(band.textContent).toContain('Aún no has configurado la contabilidad');
    expect(notice.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.textContent).not.toContain('Ahora no');
  });

  it('R5: con el interruptor (o sin definir) y contabilidad activa no hay aviso ni banda', async () => {
    state.set('ACTIVE');
    for (const value of [true, null]) {
      autoAccounting.set(value);
      TestBed.resetTestingModule();
      const host = await render('/admin/accounting/journal-entries');
      expect(host.querySelector('[data-testid="auto-accounting-plan-banner"]')).withContext(String(value)).toBeNull();
      expect(host.querySelector('app-fiscal-module-notice *')).withContext(String(value)).toBeNull();
      expect(host.querySelector('router-outlet')).withContext(String(value)).not.toBeNull();
    }
  });

  it('F5-R15: contabilidad activa con pendientes: una sola banda con lo que falta, bajo el aviso', async () => {
    state.set('ACTIVE');
    emissionPending.set({
      accounting: [
        {
          key: 'chart',
          label: 'Plan de cuentas',
          family: 'accounting',
          blocks_emission: false,
          action_route: '/admin/accounting/chart-of-accounts',
        },
      ],
    });
    const host = await render('/admin/accounting/journal-entries');
    expect(ensureFresh).toHaveBeenCalledWith('store', null);
    expect(host.querySelector('[data-testid="fiscal-setup-band"]')).toBeNull();
    const pending = host.querySelector('[data-testid="fiscal-setup-notice"]') as HTMLElement;
    expect(pending.textContent).toContain('Falta: Plan de cuentas.');
    // P3-1: nothing here blocks emission, so it does not say emission fails.
    expect(pending.textContent).toContain('Te falta completar la configuración fiscal');
    const notice = host.querySelector('[data-testid="fiscal-module-notice"]')!;
    expect(notice.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('H12: la pestaña «Contabilización automática» tiene un nombre corto de verdad', async () => {
    await render('/admin/accounting/journal-entries');
    const tab = TestBed.createComponent(AccountingComponent)
      .componentInstance.tabs()
      .find((t) => t.id === 'configuration')!;
    expect(tab.label).toBe('Contabilización automática');
    expect(tab.shortLabel).toBe('Automática');
  });
});
