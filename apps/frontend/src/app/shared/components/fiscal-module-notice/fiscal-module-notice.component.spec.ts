import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { Router } from '@angular/router';

import {
  FISCAL_NOTICE_COPY,
  FISCAL_NOTICE_DIAN_EVENTS_LINE,
  FISCAL_NOTICE_NEUTRAL_LINE,
  FiscalModuleNoticeComponent,
  FiscalNoticeFamily,
  joinStoreNames,
} from './fiscal-module-notice.component';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';

/** S4 plan notice (F6-R6; R5, R11 · DT-72, DT-82). */
describe('FiscalModuleNoticeComponent (S4 kind plan)', () => {
  const switches = signal<Record<string, boolean | null>>({});
  let paywall: jasmine.SpyObj<PlanPaywallService>;
  let navigate: jasmine.Spy;

  function render(inputs: Record<string, unknown>) {
    paywall = jasmine.createSpyObj<PlanPaywallService>('PlanPaywallService', ['goToPlans']);
    navigate = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [FiscalModuleNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccessGateService, useValue: { planSwitch: (key: string) => switches()[key] ?? null } },
        { provide: PlanPaywallService, useValue: paywall },
        { provide: Router, useValue: { navigateByUrl: navigate } },
      ],
    });
    const fixture = TestBed.createComponent(FiscalModuleNoticeComponent);
    fixture.componentRef.setInput('kind', 'plan');
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return fixture;
  }

  const text = (fixture: { nativeElement: HTMLElement }) => fixture.nativeElement.textContent ?? '';

  beforeEach(() => switches.set({}));

  it('interruptor false: pinta el título literal de Rafael y el cuerpo exactos por familia', () => {
    const families: FiscalNoticeFamily[] = ['invoicing', 'support_document', 'payroll', 'auto_accounting'];
    for (const family of families) {
      TestBed.resetTestingModule();
      const fixture = render({ family, enabled: false });
      expect(text(fixture)).withContext(family).toContain(FISCAL_NOTICE_COPY[family].title);
      expect(text(fixture)).withContext(family).toContain(FISCAL_NOTICE_COPY[family].body);
      expect(text(fixture)).withContext(family).toContain('Ver planes y mejorar');
    }
    expect(FISCAL_NOTICE_COPY.invoicing.title).toBe(
      'No puedes emitir facturas porque tu plan no tiene facturación electrónica',
    );
    expect(FISCAL_NOTICE_COPY.auto_accounting.title).toBe(
      'Vendix puede generar registros contables automáticos, pero tu plan no tiene esta funcionalidad',
    );
  });

  it('R5: con plan que incluye la emisión (true) o sin definir (null) no pinta nada', () => {
    for (const enabled of [true, null]) {
      TestBed.resetTestingModule();
      const fixture = render({ family: 'invoicing', enabled });
      expect(fixture.nativeElement.querySelector('[data-testid="fiscal-module-notice"]'))
        .withContext(String(enabled))
        .toBeNull();
    }
  });

  it('sin `enabled` lee el plan vigente de AccessGateService (panel de la tienda)', () => {
    switches.set({ auto_accounting_enabled: false });
    const fixture = render({ family: 'auto_accounting' });
    expect(text(fixture)).toContain(FISCAL_NOTICE_COPY.auto_accounting.title);
  });

  it('DT-82: la línea neutra va en las familias de emisión, no en contabilidad automática', () => {
    expect(text(render({ family: 'payroll', enabled: false }))).toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    TestBed.resetTestingModule();
    expect(text(render({ family: 'auto_accounting', enabled: false }))).not.toContain(
      FISCAL_NOTICE_NEUTRAL_LINE,
    );
  });

  it('R11 (DT-72): aceptar o rechazar documentos ya emitidos también pide el plan', () => {
    const fixture = render({ family: 'invoicing', enabled: false, includesDianEvents: true });
    expect(text(fixture)).toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
  });

  it('F6-R11: nombra la tienda elegida; en «Todos» nombra las tiendas sin emisión (F6-P1 A)', () => {
    const single = render({ family: 'invoicing', enabled: false, stores: ['Norte'] });
    expect(text(single)).toContain('Tienda: Norte');
    expect(text(single)).toContain(FISCAL_NOTICE_COPY.invoicing.title);
    TestBed.resetTestingModule();
    const all = render({ family: 'invoicing', enabled: false, stores: ['Norte', 'Sur'], consolidated: true });
    expect(text(all)).toContain('Norte y Sur no pueden emitir porque su plan no tiene facturación electrónica');
    expect(joinStoreNames(['Norte', 'Centro', 'Sur'])).toBe('Norte, Centro y Sur');
  });

  it('«Ver planes y mejorar» abre la ruta dada o el catálogo de planes', () => {
    const withRoute = render({ family: 'invoicing', enabled: false, upgradeRoute: '/admin/subscriptions/stores/3' });
    (withRoute.nativeElement.querySelector('[data-testid="fiscal-module-notice-upgrade"] button') as HTMLButtonElement).click();
    expect(navigate).toHaveBeenCalledWith('/admin/subscriptions/stores/3');
    expect(paywall.goToPlans).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const store = render({ family: 'invoicing', enabled: false });
    (store.nativeElement.querySelector('[data-testid="fiscal-module-notice-upgrade"] button') as HTMLButtonElement).click();
    expect(paywall.goToPlans).toHaveBeenCalled();
  });
});
