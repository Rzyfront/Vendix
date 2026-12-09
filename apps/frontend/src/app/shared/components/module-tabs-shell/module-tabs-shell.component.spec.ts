import { TestBed } from '@angular/core/testing';
import { Component, NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ActivatedRoute, Route, Router, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { ModuleTabsShellComponent } from './module-tabs-shell.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';
import { FiscalPendingService } from '../../../core/services/fiscal-pending.service';
import type { EmissionPending } from '../../../core/models/fiscal-pending.model';
import {
  FISCAL_NOTICE_COPY,
  FISCAL_NOTICE_DIAN_EVENTS_LINE,
  FISCAL_NOTICE_NEUTRAL_LINE,
  FiscalModuleNoticeComponent,
} from '../fiscal-module-notice/fiscal-module-notice.component';
import { invoicingRoutes } from '../../../private/modules/store/invoicing/invoicing.routes';
import { payrollRoutes } from '../../../private/modules/store/payroll/payroll.routes';
import type { FiscalArea, FiscalStatusBlock } from '../../../core/models/fiscal-status.model';

/**
 * F4-R1, F4-R5, F4-R7, F4-R13 (R2-R5, R7, R8): the store Facturación and
 * Nómina shells paint the plan notice and the setup band from their real route
 * data, never hide the module and never offer a way to dismiss either.
 */
describe('ModuleTabsShellComponent — aviso de plan y banda de configuración (F4)', async () => {
  const emission = signal<boolean | null>(false);
  const owner = signal(true);
  const status = signal<FiscalStatusBlock | null>(null);
  const emissionPending = signal<EmissionPending>({});
  const ensureFresh = jasmine.createSpy('ensureFresh').and.resolveTo();

  function block(state: string): FiscalStatusBlock {
    const value = { state, wizard: { completed_steps: [] } };
    return { invoicing: value, accounting: value, payroll: value } as unknown as FiscalStatusBlock;
  }

  function shellData(routes: Route[]): Record<string, unknown> {
    return routes.find((route) => route.component === ModuleTabsShellComponent)!.data!;
  }

  @Component({ standalone: true, template: '' })
  class BlankPage {}

  async function render(routes: Route[], url: string): Promise<HTMLElement> {
    const data = shellData(routes);
    TestBed.configureTestingModule({
      imports: [ModuleTabsShellComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', component: BlankPage }]),
        // After provideRouter, which provides the root ActivatedRoute.
        { provide: ActivatedRoute, useValue: { data: of(data), snapshot: { data } } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => owner(),
            hasPermission: () => false,
            hasAnyRole: () => false,
            selectedAppType: () => 'STORE_ADMIN',
            fiscalStatus: status,
            activeFiscalAreas: signal<FiscalArea[]>([]),
          },
        },
        {
          provide: AccessGateService,
          useValue: { planSwitch: (key: string) => (key === 'electronic_emission_enabled' ? emission() : null) },
        },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        { provide: FiscalPendingService, useValue: { emissionPending, ensureFresh } },
      ],
    });
    // The header and the routed page are out of this test: stub them away.
    TestBed.overrideComponent(ModuleTabsShellComponent, {
      set: { imports: [FiscalModuleNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    await TestBed.inject(Router).navigateByUrl(url);
    const fixture = TestBed.createComponent(ModuleTabsShellComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const plan = (host: HTMLElement) =>
    host.querySelector('[data-testid="fiscal-module-notice"]') as HTMLElement | null;
  const setup = (host: HTMLElement) =>
    host.querySelector('[data-testid="fiscal-setup-band"]') as HTMLElement | null;

  beforeEach(() => {
    TestBed.resetTestingModule();
    emission.set(false);
    owner.set(true);
    status.set(block('INACTIVE'));
    emissionPending.set({});
    ensureFresh.calls.reset();
  });

  it('Facturación sin emisión: aviso R3 con línea neutra y de la DIAN, y la banda debajo', async () => {
    const host = await render(invoicingRoutes, '/admin/invoicing/invoices');
    const notice = plan(host)!;
    expect(notice.textContent).toContain(FISCAL_NOTICE_COPY.invoicing.title);
    expect(notice.textContent).toContain(FISCAL_NOTICE_COPY.invoicing.body);
    expect(notice.textContent).toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    // F4-R5 / Q46: accepting or rejecting before the DIAN also needs the plan.
    expect(notice.textContent).toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    expect(notice.textContent).toContain('Ver planes y mejorar');
    const band = setup(host)!;
    expect(band.textContent).toContain('Aún no has configurado la facturación electrónica');
    // F4-R13: plan notice on top, setup band under it, the module after both.
    expect(notice.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(band.compareDocumentPosition(host.querySelector('router-outlet')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.textContent).not.toContain('Ahora no');
  });

  it('las pestañas de Facturación llevan el aviso (Resoluciones, DIAN, Perfiles, Solicitudes)', async () => {
    for (const tab of ['resolutions', 'dian-config', 'profiles', 'invoice-data-requests']) {
      TestBed.resetTestingModule();
      const host = await render(invoicingRoutes, `/admin/invoicing/${tab}`);
      expect(plan(host)?.textContent).withContext(tab).toContain(FISCAL_NOTICE_COPY.invoicing.title);
      expect(plan(host)?.textContent).withContext(tab).toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    }
  });

  it('Documentos soporte usa su propio texto', async () => {
    const host = await render(invoicingRoutes, '/admin/invoicing/support-documents');
    expect(plan(host)?.textContent).toContain(FISCAL_NOTICE_COPY.support_document.title);
    expect(plan(host)?.textContent).not.toContain(FISCAL_NOTICE_COPY.invoicing.title);
    expect(plan(host)?.textContent).not.toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
  });

  it('Buzón de facturas: sin aviso de emisión, solo lo que la DIAN pide (P-F4.3 A)', async () => {
    const host = await render(invoicingRoutes, '/admin/invoicing/received-documents');
    expect(plan(host)?.textContent).toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    expect(plan(host)?.textContent).not.toContain(FISCAL_NOTICE_COPY.invoicing.title);
  });

  it('Nómina: aviso de transmisión con la misma línea neutra (DT-82) y banda de nómina', async () => {
    const host = await render(payrollRoutes, '/admin/payroll/employees');
    expect(plan(host)?.textContent).toContain(FISCAL_NOTICE_COPY.payroll.title);
    expect(plan(host)?.textContent).toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    expect(plan(host)?.textContent).not.toContain(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    expect(setup(host)?.textContent).toContain('Aún no has configurado la nómina');
  });

  it('R5: plan con emisión y área activa: ni aviso ni banda, y el módulo igual', async () => {
    emission.set(true);
    status.set(block('ACTIVE'));
    for (const [routes, url] of [
      [invoicingRoutes, '/admin/invoicing/invoices'],
      [payrollRoutes, '/admin/payroll/runs'],
    ] as Array<[Route[], string]>) {
      TestBed.resetTestingModule();
      const host = await render(routes, url);
      expect(host.querySelector('app-fiscal-module-notice *')).withContext(url).toBeNull();
      expect(host.querySelector('router-outlet')).withContext(url).not.toBeNull();
      expect(host.querySelector('app-sticky-header')).withContext(url).not.toBeNull();
    }
  });

  it('F5-R15: área activa con pendientes: una sola banda con lo que falta, bajo el aviso de plan', async () => {
    status.set(block('ACTIVE'));
    emissionPending.set({
      invoicing: [
        { key: 'certificate', label: 'Certificado digital', family: 'invoicing', blocks_emission: true, action_route: '/admin/invoicing/activation' },
        { key: 'software', label: 'Software ID', family: 'invoicing', blocks_emission: true, action_route: '/admin/invoicing/activation' },
      ],
      payroll: [
        { key: 'payroll', label: 'Proveedor de nómina', family: 'payroll', blocks_emission: true, action_route: '/admin/invoicing/activation' },
      ],
    });
    const host = await render(invoicingRoutes, '/admin/invoicing/invoices');
    expect(ensureFresh).toHaveBeenCalledWith('store', null);
    expect(setup(host)).toBeNull();
    const pending = host.querySelector('[data-testid="fiscal-setup-notice"]') as HTMLElement;
    expect(pending.textContent).toContain('Así no va a funcionar la emisión');
    // Facturación only looks at its own families, never at payroll.
    expect(pending.textContent).toContain('Falta: Certificado digital, y 1 más.');
    expect(plan(host)!.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="fiscal-setup-band"], [data-testid="fiscal-setup-notice"]').length).toBe(1);
  });

  it('un módulo sin `moduleFiscalNotice` no monta avisos', async () => {
    const host = await render(
      [{ path: '', component: ModuleTabsShellComponent, data: { moduleTitle: 'Otro', moduleTabs: [] } }],
      '/admin/otro',
    );
    expect(host.querySelector('app-fiscal-module-notice')).toBeNull();
  });

  const backButtonShown = (host: HTMLElement) =>
    (host.querySelector('app-sticky-header') as unknown as { showBackButton: boolean }).showBackButton;

  it('la flecha atrás se muestra por defecto (fiscal, nómina y facturación no cambian)', async () => {
    const host = await render(
      [{ path: '', component: ModuleTabsShellComponent, data: { moduleTitle: 'Otro', moduleTabs: [] } }],
      '/admin/otro',
    );
    expect(backButtonShown(host)).toBeTrue();
  });

  it('`moduleShowBack: false` oculta la flecha atrás', async () => {
    const host = await render(
      [
        {
          path: '',
          component: ModuleTabsShellComponent,
          data: { moduleTitle: 'Plantillas', moduleTabs: [], moduleShowBack: false },
        },
      ],
      '/admin/settings/templates',
    );
    expect(backButtonShown(host)).toBeFalse();
  });
});
