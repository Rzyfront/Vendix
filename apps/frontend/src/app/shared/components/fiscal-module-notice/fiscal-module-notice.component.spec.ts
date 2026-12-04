import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';

import {
  FISCAL_NOTICE_COPY,
  FISCAL_NOTICE_DIAN_EVENTS_LINE,
  FISCAL_NOTICE_NEUTRAL_LINE,
  FISCAL_NOTICE_PAYROLL_NEUTRAL_LINE,
  FISCAL_SETUP_COPY,
  FiscalModuleNoticeComponent,
  FiscalSetupArea,
  FiscalNoticeFamily,
  joinStoreNames,
} from './fiscal-module-notice.component';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import type { FiscalArea, FiscalStatusBlock } from '../../../core/models/fiscal-status.model';

/** Session stub shared by both describes (owner, permissions, fiscal status). */
const session = {
  owner: signal(true),
  permissions: signal<string[]>([]),
  status: signal<FiscalStatusBlock | null>(null),
  active: signal<FiscalArea[]>([]),
};
const authStub = {
  isOwner: () => session.owner(),
  hasAnyRole: () => false,
  hasPermission: (permission: string) => session.permissions().includes(permission),
  selectedAppType: () => 'STORE_ADMIN',
  fiscalStatus: session.status,
  activeFiscalAreas: session.active,
};

function statusWith(
  states: Partial<Record<FiscalArea, string>>,
  completed: string[] = [],
): FiscalStatusBlock {
  const block = {} as Record<FiscalArea, unknown>;
  for (const area of ['invoicing', 'accounting', 'payroll'] as FiscalArea[]) {
    block[area] = {
      state: states[area] ?? 'INACTIVE',
      wizard: { completed_steps: completed },
    };
  }
  return block as unknown as FiscalStatusBlock;
}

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
        { provide: AuthFacade, useValue: authStub },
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
    const families: FiscalNoticeFamily[] = ['invoicing', 'support_document', 'payroll', 'auto_accounting', 'pos'];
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
    for (const family of ['invoicing', 'support_document', 'pos'] as FiscalNoticeFamily[]) {
      TestBed.resetTestingModule();
      expect(text(render({ family, enabled: false }))).withContext(family).toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    }
    TestBed.resetTestingModule();
    expect(text(render({ family: 'auto_accounting', enabled: false }))).not.toContain(
      FISCAL_NOTICE_NEUTRAL_LINE,
    );
  });

  it('P-F4.1 A: Nómina lleva la línea neutra con las palabras de nómina, no la de facturar', () => {
    const payroll = text(render({ family: 'payroll', enabled: false }));
    expect(payroll).toContain(
      'Si estás obligado a la nómina electrónica, necesitas transmitirla con un plan que la incluya o con tu proveedor actual.',
    );
    expect(payroll).toContain(FISCAL_NOTICE_PAYROLL_NEUTRAL_LINE);
    expect(payroll).not.toContain(FISCAL_NOTICE_NEUTRAL_LINE);
  });

  it('S4: textos literales de Documentos soporte y del cobro del POS', () => {
    const support = text(render({ family: 'support_document', enabled: false }));
    expect(support).toContain('No puedes emitir documentos soporte porque tu plan no tiene facturación electrónica');
    expect(support).toContain('Puedes registrar tus compras y dejar todo configurado. Para emitirlos a la DIAN, mejora tu plan.');
    TestBed.resetTestingModule();
    const pos = text(render({ family: 'pos', enabled: false }));
    expect(pos).toContain('Tu plan no tiene facturación electrónica');
    expect(pos).toContain('Tus ventas se registran normal, pero sin documento electrónico.');
  });

  it('P-F4.3 A: Buzón de facturas solo dice lo que el plan frena, sin el aviso de emisión', () => {
    const received = text(render({ family: 'received_documents', enabled: false, includesDianEvents: true }));
    expect(received).toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    expect(received.split(FISCAL_NOTICE_DIAN_EVENTS_LINE).length).toBe(2); // once, not twice
    expect(received).not.toContain(FISCAL_NOTICE_COPY.invoicing.title);
    expect(received).not.toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    expect(received).toContain('Ver planes y mejorar');
  });

  it('R2, R8: ninguna variante tiene botón de cerrar ni «Ahora no»', () => {
    const fixture = render({ family: 'invoicing', enabled: false });
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('button').length).toBe(1); // «Ver planes y mejorar» only
    expect(text(fixture)).not.toContain('Ahora no');
    expect(host.querySelector('app-modal')).toBeNull();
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

/** F4-R7, F4-R8 (R7, R8 · DT-66): the light setup band. */
describe('FiscalModuleNoticeComponent (kind setup)', () => {
  function render(area: FiscalSetupArea, status?: FiscalStatusBlock | null) {
    TestBed.configureTestingModule({
      imports: [FiscalModuleNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AccessGateService, useValue: { planSwitch: () => false } },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        { provide: AuthFacade, useValue: authStub },
      ],
    });
    const fixture = TestBed.createComponent(FiscalModuleNoticeComponent);
    fixture.componentRef.setInput('kind', 'setup');
    fixture.componentRef.setInput('area', area);
    if (status !== undefined) fixture.componentRef.setInput('status', status);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const band = (host: HTMLElement) => host.querySelector('[data-testid="fiscal-setup-band"]') as HTMLElement | null;

  beforeEach(() => {
    TestBed.resetTestingModule();
    session.owner.set(true);
    session.permissions.set([]);
    session.status.set(statusWith({}));
    session.active.set([]);
  });

  it('área sin activar: título, cuerpo y «Empezar configuración asistida» al asistente', () => {
    const cases: Array<[FiscalSetupArea, string]> = [
      ['invoicing', 'Aún no has configurado la facturación electrónica'],
      ['accounting', 'Aún no has configurado la contabilidad'],
      ['payroll', 'Aún no has configurado la nómina'],
      ['taxes', 'Aún no has configurado los impuestos'],
    ];
    for (const [area, heading] of cases) {
      TestBed.resetTestingModule();
      const host = render(area);
      expect(band(host)?.textContent).withContext(area).toContain(heading);
      expect(band(host)?.textContent).withContext(area).toContain(
        'Te guiamos paso a paso. Puedes usar el módulo mientras tanto.',
      );
      const link = host.querySelector('[data-testid="fiscal-setup-band-start"]') as HTMLAnchorElement;
      expect(link.textContent).withContext(area).toContain('Empezar configuración asistida');
      expect(link.getAttribute('href')).withContext(area).toBe('/admin/fiscal/wizard');
      // Never dismissible, never a modal (R8 · DT-66).
      expect(host.querySelectorAll('button').length).withContext(area).toBe(0);
      expect(host.querySelector('app-modal')).withContext(area).toBeNull();
      expect(host.textContent).withContext(area).not.toContain('Ahora no');
    }
  });

  it('sin permiso de gestión fiscal: a quién pedírselo, sin botones (paso 10)', () => {
    session.owner.set(false);
    const host = render('invoicing');
    expect(band(host)?.textContent).toContain(
      'La facturación electrónica aún no está configurada. Pídele al administrador que la configure.',
    );
    expect(host.querySelector('a, button')).toBeNull();
    TestBed.resetTestingModule();
    session.permissions.set(['store:settings:fiscal_status:write']);
    expect(render('invoicing').querySelector('[data-testid="fiscal-setup-band-start"]')).not.toBeNull();
  });

  it('área ACTIVE o LOCKED: no pinta nada (R5)', () => {
    for (const state of ['ACTIVE', 'LOCKED']) {
      session.status.set(statusWith({ invoicing: state, accounting: state, payroll: state }));
      for (const area of ['invoicing', 'accounting', 'payroll'] as FiscalArea[]) {
        TestBed.resetTestingModule();
        const host = render(area);
        expect(host.querySelector('*')).withContext(`${area} ${state}`).toBeNull();
      }
    }
    TestBed.resetTestingModule();
    session.status.set(statusWith({}));
    session.active.set(['payroll']);
    expect(band(render('payroll'))).toBeNull();
  });

  it('impuestos: la banda se va cuando el paso de impuestos está hecho', () => {
    session.status.set(statusWith({}, ['default_taxes']));
    expect(band(render('taxes'))).toBeNull();
    TestBed.resetTestingModule();
    session.status.set(statusWith({ invoicing: 'ACTIVE' }));
    expect(band(render('taxes'))).toBeNull();
  });

  it('estado sin cargar: no pinta nada, salvo Operación fiscal (regla de F3)', () => {
    session.status.set(null);
    expect(band(render('invoicing'))).toBeNull();
    TestBed.resetTestingModule();
    expect(band(render('fiscal'))?.textContent).toContain('Tu configuración fiscal está pendiente');
  });

  it('Operación fiscal conserva el texto de F3 palabra por palabra', () => {
    let host = render('fiscal');
    expect(band(host)?.textContent).toContain(FISCAL_SETUP_COPY.fiscal.body);
    expect(host.textContent).toContain('Abrir el asistente fiscal');
    TestBed.resetTestingModule();
    session.owner.set(false);
    host = render('fiscal');
    expect(host.textContent).not.toContain('Abrir el asistente fiscal');
    expect(host.textContent).toContain('Pídele al propietario de la tienda que la complete.');
  });

  it('`status` de la organización manda sobre el de la sesión; null no pinta', () => {
    session.status.set(statusWith({ invoicing: 'ACTIVE' }));
    expect(band(render('invoicing', statusWith({})))).not.toBeNull();
    TestBed.resetTestingModule();
    session.status.set(statusWith({}));
    expect(band(render('invoicing', statusWith({ invoicing: 'ACTIVE' })))).toBeNull();
    TestBed.resetTestingModule();
    expect(band(render('invoicing', null))).toBeNull();
  });

  it('kind plan nunca pinta la banda y kind setup nunca pinta el aviso de plan', () => {
    const host = render('invoicing');
    expect(host.querySelector('[data-testid="fiscal-module-notice"]')).toBeNull();
    expect(host.textContent).not.toContain('Ver planes y mejorar');
  });
});
