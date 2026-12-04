import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router } from '@angular/router';

import { OrgFiscalPlanNoticeComponent } from './org-fiscal-plan-notice.component';
import { OrgStorePlan, OrgStorePlanService } from '../services/org-store-plan.service';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';

/** F6-R6 (R5, R9 · DT-73; F6-P1 A): notice with the plan of the chosen store. */
describe('OrgFiscalPlanNoticeComponent', () => {
  const NORTE: OrgStorePlan = {
    store_id: 11,
    store_name: 'Norte',
    current_plan: { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' },
    switches: { electronic_emission_enabled: false, auto_accounting_enabled: true },
  };
  const SUR: OrgStorePlan = {
    store_id: 12,
    store_name: 'Sur',
    current_plan: { code: 'empresarial-pro', name: 'Empresarial Pro', cycle: 'monthly' },
    switches: { electronic_emission_enabled: true, auto_accounting_enabled: true },
  };
  let http: HttpTestingController;
  let navigate: jasmine.Spy;

  function render(storeId: number | null, family = 'invoicing', plans: OrgStorePlan[] = [NORTE, SUR]) {
    navigate = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [OrgFiscalPlanNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AccessGateService, useValue: { planSwitch: () => null } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => undefined } },
        { provide: Router, useValue: { navigateByUrl: navigate } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(OrgFiscalPlanNoticeComponent);
    fixture.componentRef.setInput('family', family);
    fixture.componentRef.setInput('storeId', storeId);
    fixture.detectChanges();
    http.expectOne((req) => req.url.endsWith('/organization/access-gate/stores')).flush({ data: plans });
    fixture.detectChanges();
    return fixture;
  }

  const text = (fixture: { nativeElement: HTMLElement }) => fixture.nativeElement.textContent ?? '';
  const notice = (fixture: { nativeElement: HTMLElement }) =>
    fixture.nativeElement.querySelector('[data-testid="fiscal-module-notice"]');

  afterEach(() => TestBed.resetTestingModule());

  it('Norte (plan sin facturación electrónica) → aviso que la nombra, con «Ver planes y mejorar» a su suscripción', () => {
    const fixture = render(11);
    expect(text(fixture)).toContain('No puedes emitir facturas porque tu plan no tiene facturación electrónica');
    expect(text(fixture)).toContain('Tienda: Norte');
    expect(text(fixture)).not.toContain('11');
    (fixture.nativeElement.querySelector('[data-testid="fiscal-module-notice-upgrade"] button') as HTMLButtonElement).click();
    expect(navigate).toHaveBeenCalledWith('/admin/subscriptions/stores/11');
  });

  it('R5: Sur (plan con emisión) → ningún aviso', () => {
    expect(notice(render(12))).toBeNull();
  });

  it('F6-P1 A: «Todos (consolidado)» → un aviso que nombra solo las tiendas sin emisión', () => {
    const fixture = render(null, 'invoicing', [NORTE, SUR, { ...NORTE, store_id: 13, store_name: 'Centro' }]);
    expect(text(fixture)).toContain('Norte y Centro no pueden emitir porque su plan no tiene facturación electrónica');
    expect(text(fixture)).not.toContain('Sur');
  });

  it('F6-P1 A: «Todos» con todas las tiendas con emisión → ningún aviso', () => {
    expect(notice(render(null, 'invoicing', [SUR]))).toBeNull();
  });

  it('contabilidad automática se evalúa con su propio interruptor', () => {
    expect(notice(render(11, 'auto_accounting'))).toBeNull();
  });

  it('si el plan de las tiendas no carga, no pinta nada (nunca restringe)', () => {
    navigate = jasmine.createSpy('navigateByUrl');
    TestBed.configureTestingModule({
      imports: [OrgFiscalPlanNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AccessGateService, useValue: { planSwitch: () => null } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => undefined } },
        { provide: Router, useValue: { navigateByUrl: navigate } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(OrgFiscalPlanNoticeComponent);
    fixture.componentRef.setInput('family', 'invoicing');
    fixture.componentRef.setInput('storeId', 11);
    fixture.detectChanges();
    http
      .expectOne((req) => req.url.endsWith('/organization/access-gate/stores'))
      .flush('boom', { status: 500, statusText: 'Server Error' });
    fixture.detectChanges();
    expect(notice(fixture)).toBeNull();
    expect(TestBed.inject(OrgStorePlanService).stores()).toEqual([]);
  });

  it('P2-3: al volver al módulo tras mejorar el plan, relee los planes y el aviso desaparece sin recargar', () => {
    const before = render(11);
    expect(notice(before)).not.toBeNull();
    before.destroy();

    // Return from «Ver planes y mejorar»: the shell mounts the notice again.
    const after = TestBed.createComponent(OrgFiscalPlanNoticeComponent);
    after.componentRef.setInput('family', 'invoicing');
    after.componentRef.setInput('storeId', 11);
    after.detectChanges();
    http
      .expectOne((req) => req.url.endsWith('/organization/access-gate/stores'))
      .flush({ data: [{ ...NORTE, switches: { electronic_emission_enabled: true } }, SUR] });
    after.detectChanges();
    expect(notice(after)).toBeNull();
  });

  it('P2-3: varios avisos montados a la vez comparten una sola lectura', () => {
    const fixture = render(11);
    const service = TestBed.inject(OrgStorePlanService);
    service.ensureLoaded();
    service.ensureLoaded();
    const pending = http.match((req) => req.url.endsWith('/organization/access-gate/stores'));
    expect(pending.length).toBe(1);
    pending[0].flush({ data: [NORTE, SUR] });
    // While refreshing, the last known plans stay (no flicker).
    expect(notice(fixture)).not.toBeNull();
  });
});
