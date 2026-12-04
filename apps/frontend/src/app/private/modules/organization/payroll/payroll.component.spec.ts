import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { OrgPayrollComponent } from './payroll.component';
import { OrgPayrollService } from './services/org-payroll.service';
import { OrgFiscalPlanNoticeComponent } from '../shared/components/org-fiscal-plan-notice.component';
import { OrgStorePlan, OrgStorePlanService } from '../shared/services/org-store-plan.service';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { ApiErrorService } from '../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';

/**
 * F6-R6 / F6-R5 — shell de Nómina de la organización: aviso de plan con el
 * plan de la tienda elegida y envío de `store_id` solo cuando hay tienda.
 */
describe('OrgPayrollComponent — aviso de plan y alcance (F6)', () => {
  let fixture: ComponentFixture<OrgPayrollComponent>;
  let service: jasmine.SpyObj<OrgPayrollService>;
  const stores = signal<readonly OrgStorePlan[]>([]);

  const plan = (id: number, name: string, emission: boolean): OrgStorePlan => ({
    store_id: id,
    store_name: name,
    current_plan: { code: 'p', name: 'Plan', cycle: null },
    switches: { electronic_emission_enabled: emission },
  });

  function setup(fiscalScope: 'ORGANIZATION' | 'STORE', storeParam?: string) {
    stores.set([plan(1, 'Norte', false), plan(2, 'Sur', true)]);
    const ok = of({ success: true, data: [] }) as never;
    service = jasmine.createSpyObj<OrgPayrollService>('OrgPayrollService', [
      'getSummary',
      'getByEmployee',
      'getProvisions',
      'getSettings',
    ]);
    service.getSummary.and.returnValue(ok);
    service.getByEmployee.and.returnValue(ok);
    service.getProvisions.and.returnValue(ok);
    service.getSettings.and.returnValue(of({ success: true, data: null }) as never);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: OrgPayrollService, useValue: service },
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
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, m: string) => m } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(convertToParamMap(storeParam ? { store_id: storeParam } : {})),
          },
        },
      ],
    });
    TestBed.overrideComponent(OrgPayrollComponent, {
      set: { imports: [OrgFiscalPlanNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    fixture = TestBed.createComponent(OrgPayrollComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('ORGANIZATION: tienda sin emisión → aviso que la nombra y envía store_id', () => {
    setup('ORGANIZATION', '1');
    expect(text()).toContain('Norte');
    expect(text()).toContain('nómina electrónica');
    expect(service.getSummary).toHaveBeenCalledWith(jasmine.objectContaining({ store_id: 1 }));
  });

  it('F4-R9: monta la banda de configuración de payroll debajo del aviso de plan', () => {
    setup('ORGANIZATION', '1');
    const host = (fixture).nativeElement as HTMLElement;
    const plan = host.querySelector('app-org-fiscal-plan-notice')!;
    const band = host.querySelector('app-org-fiscal-setup-notice')!;
    expect(band).not.toBeNull();
    expect(band.getAttribute('area')).toBe('payroll');
    expect(plan.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ORGANIZATION: tienda con emisión → ningún aviso', () => {
    setup('ORGANIZATION', '2');
    expect(text()).not.toContain('nómina electrónica');
  });

  it('ORGANIZATION: «Todos (consolidado)» → aviso con las tiendas sin emisión y sin store_id', () => {
    setup('ORGANIZATION');
    expect(text()).toContain('Norte');
    expect(text()).not.toContain('Sur');
    const query = service.getSummary.calls.mostRecent().args[0] as Record<string, unknown>;
    expect('store_id' in query).toBeFalse();
  });

  it('STORE: sin tienda elegida no consulta; con tienda envía store_id', () => {
    setup('STORE');
    expect(service.getSummary).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    setup('STORE', '2');
    expect(service.getSummary).toHaveBeenCalledWith(jasmine.objectContaining({ store_id: 2 }));
    expect(text()).not.toContain('nómina electrónica');
  });
});
