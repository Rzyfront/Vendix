import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, RouterModule } from '@angular/router';
import { of } from 'rxjs';

import { OrgAccountingComponent } from './accounting.component';
import { OrgFiscalPlanNoticeComponent } from '../shared/components/org-fiscal-plan-notice.component';
import { OrgStorePlan, OrgStorePlanService } from '../shared/services/org-store-plan.service';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';

/**
 * F6-R6 / F6-R5 — shell de Contabilidad de la organización: aviso de plan con
 * el plan de la tienda elegida; «Todos (consolidado)» (F6-P1 A) solo en
 * ORGANIZATION; en STORE siempre hay una tienda antes de cargar las pestañas.
 */
describe('OrgAccountingComponent — aviso de plan y alcance (F6)', () => {
  let fixture: ComponentFixture<OrgAccountingComponent>;
  const stores = signal<readonly OrgStorePlan[]>([]);

  const plan = (id: number, name: string, autoAccounting: boolean): OrgStorePlan => ({
    store_id: id,
    store_name: name,
    current_plan: { code: 'p', name: 'Plan', cycle: null },
    switches: { auto_accounting_enabled: autoAccounting },
  });

  function setup(fiscalScope: 'ORGANIZATION' | 'STORE') {
    stores.set([plan(1, 'Norte', false), plan(2, 'Sur', true)]);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: OrgStorePlanService,
          useValue: {
            stores,
            ensureLoaded: () => undefined,
            switchFor: (id: number, key: string) =>
              (stores().find((s) => s.store_id === id)?.switches as Record<string, boolean>)?.[key] ??
              null,
          },
        },
        { provide: AccessGateService, useValue: { planSwitch: () => null } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => undefined } },
        { provide: AuthFacade, useValue: { fiscalScope: () => fiscalScope } },
        { provide: FiscalPendingService, useValue: { emissionPending: signal({}), ensureFresh: () => Promise.resolve() } },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({})) },
        },
      ],
    });
    TestBed.overrideComponent(OrgAccountingComponent, {
      set: { imports: [RouterModule, OrgFiscalPlanNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    fixture = TestBed.createComponent(OrgAccountingComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const outlet = () => (fixture.nativeElement as HTMLElement).querySelector('router-outlet');
  function choose(storeId: number | null) {
    fixture.componentInstance.selectedStoreId.set(storeId);
    fixture.detectChanges();
  }

  it('ORGANIZATION: tienda sin el interruptor → aviso que la nombra', () => {
    setup('ORGANIZATION');
    choose(1);
    expect(text()).toContain('Norte');
    expect(text()).toContain('registros contables automáticos');
  });

  it('F4-R9: monta la banda de configuración de accounting debajo del aviso de plan', () => {
    setup('ORGANIZATION');
    choose(1);
    const host = (fixture).nativeElement as HTMLElement;
    const plan = host.querySelector('app-org-fiscal-plan-notice')!;
    const band = host.querySelector('app-org-fiscal-setup-notice')!;
    expect(band).not.toBeNull();
    expect(band.getAttribute('area')).toBe('accounting');
    expect(plan.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ORGANIZATION: tienda con el interruptor → ningún aviso', () => {
    setup('ORGANIZATION');
    choose(2);
    expect(text()).not.toContain('registros contables automáticos');
  });

  it('ORGANIZATION: «Todos (consolidado)» → un aviso que nombra solo las tiendas sin el interruptor', () => {
    setup('ORGANIZATION');
    choose(null);
    expect(text()).toContain('Norte');
    expect(text()).not.toContain('Sur');
    expect(outlet()).not.toBeNull();
  });

  it('ORGANIZATION: «Todos» con todas las tiendas con el interruptor → ningún aviso', () => {
    setup('ORGANIZATION');
    stores.set([plan(1, 'Norte', true), plan(2, 'Sur', true)]);
    choose(null);
    expect(text()).not.toContain('registros contables automáticos');
  });

  it('STORE: no carga las pestañas hasta que hay una tienda elegida', () => {
    setup('STORE');
    expect(outlet()).toBeNull();
    choose(2);
    expect(outlet()).not.toBeNull();
    expect(text()).not.toContain('registros contables automáticos');
  });

  it('C4 (Parte C): las pestañas usan los mismos nombres sin jerga que la tienda', () => {
    setup('ORGANIZATION');
    const labels = Object.fromEntries(
      fixture.componentInstance.tabs().map((tab) => [tab.id, tab.label]),
    );
    expect(labels['chart-of-accounts']).toBe('Catálogo de cuentas (PUC)');
    expect(labels['journal-entries']).toBe('Movimientos contables');
    expect(labels['fiscal-periods']).toBe('Meses contables');
    expect(labels['configuration']).toBe('Contabilización automática');
  });

  it('H12: la pestaña «Contabilización automática» tiene un nombre corto de verdad', () => {
    setup('ORGANIZATION');
    const tab = fixture.componentInstance.tabs().find((t) => t.id === 'configuration')!;
    expect(tab.shortLabel).toBe('Automática');
  });
});
