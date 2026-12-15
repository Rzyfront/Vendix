import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { FiscalOperationsComponent } from './fiscal-operations.component';
import { FiscalOperationsService } from './services/fiscal-operations.service';
import { CurrencyFormatService } from '../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { DialogService } from '../../../shared/components/dialog/dialog.service';
import { ERROR_MESSAGES } from '../../../core/utils/error-messages';
import { OrganizationStoresService } from '../organization/stores/services/organization-stores.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';

/**
 * FQ2 (RQ2.9 · O-04) — generar obligaciones: el mensaje real del servidor con
 * su acción, nunca el texto fijo «No se pudieron generar las obligaciones».
 */
describe('FiscalOperationsComponent — errores de operación (FQ2 · O-04)', () => {
  let fixture: ComponentFixture<FiscalOperationsComponent>;
  let service: jasmine.SpyObj<FiscalOperationsService>;
  let toast: ToastService;

  const emptyList = of({ success: true, data: [], meta: { total: 0 } });

  /**
   * H10: panel_ui keys switched off for the user (e.g. the accountant has no
   * Nómina) and opt-out entries closed by URL. Same public API the URL guards use.
   */
  let blockedPanelKeys: string[] = [];
  let closedOptOutPrefixes: string[] = [];
  const keyForRoute = (url: string): string[] =>
    url.startsWith('/admin/payroll')
      ? ['payroll']
      : url.startsWith('/admin/invoicing')
        ? ['invoicing']
        : url.startsWith('/admin/cartera')
          ? ['cartera']
          : [];
  let stubOwner = true;
  let lastFiscalRouteScope: string | null = null;
  const menuFilterStub = {
    // Mirrors the real `MenuFilterService.canOpenFiscalRoute` over this stub's
    // primitives; the component must only delegate (H12, no duplicated logic).
    canOpenFiscalRoute: (route: string, scope: 'store' | 'organization'): boolean => {
      lastFiscalRouteScope = scope;
      if (scope === 'organization') {
        return stubOwner || !menuFilterStub.closedByOptOutPanel(route);
      }
      if (menuFilterStub.fiscalStageBlockForUrl()) return false;
      if (stubOwner) return true;
      if (menuFilterStub.closedByOptOutPanel(route)) return false;
      const keys = menuFilterStub.resolveKeysForRoute(route);
      return !keys.some((k) => blockedPanelKeys.includes(k));
    },
    currentMenuTree: () => [],
    closedByOptOutPanel: (url: string) => closedOptOutPrefixes.some((p) => url.startsWith(p)),
    fiscalStageBlockForUrl: () => null,
    resolveKeysForRoute: (url: string) => keyForRoute(url),
    routeAcceptsAnyKey: () => false,
    diagnoseModule: (key: string) =>
      blockedPanelKeys.includes(key)
        ? { visible: false, blockedBy: 'user_panel_ui', detail: '', fixPath: null }
        : { visible: true, blockedBy: null, detail: '', fixPath: null },
  };

  beforeEach(() => {
    lastFiscalRouteScope = null;
    blockedPanelKeys = [];
    closedOptOutPrefixes = [];
  });

  function setup(
    scope: 'store' | 'organization' | 'platform' = 'store',
    tab: 'obligations' | 'declarations' | 'close' = 'obligations',
    auth: { owner?: boolean; roles?: string[]; permissions?: string[] } = { owner: true },
  ) {
    stubOwner = !!auth.owner;
    service = jasmine.createSpyObj<FiscalOperationsService>('FiscalOperationsService', [
      'getOverview',
      'listObligations',
      'listDeclarations',
      'listCloseSessions',
      'listEvidence',
      'listHistory',
      'generateObligations',
      'createDeclarationDraft',
      'recalculateDeclaration',
      'voidDeclaration',
      'approveDeclaration',
      'getDeclarationLines',
      'attachObligationEvidence',
      'updateObligationStatus',
      'reopenCloseSession',
      'createCloseSession',
      'closeSession',
    ]);
    service.getOverview.and.returnValue(of({ success: true, data: {} }) as never);
    service.listObligations.and.returnValue(emptyList as never);
    service.listDeclarations.and.returnValue(emptyList as never);
    service.listCloseSessions.and.returnValue(emptyList as never);
    service.listEvidence.and.returnValue(emptyList as never);
    service.listHistory.and.returnValue(emptyList as never);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: FiscalOperationsService, useValue: service },
        { provide: MenuFilterService, useValue: menuFilterStub },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => !!auth.owner,
            hasAnyRole: (roles: string[]) => (auth.roles ?? []).some((r) => roles.includes(r)),
            userRoles: () => auth.roles ?? [],
            hasAnyPermission: (perms: string[]) =>
              (auth.permissions ?? []).some((p) => perms.includes(p)),
          },
        },
        {
          provide: OrganizationStoresService,
          useValue: {
            getAllStores: () => of([{ id: 7, name: 'Sede Norte' }]),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            data: of({ tab }),
            queryParamMap: of(convertToParamMap({})),
            pathFromRoot: [{ snapshot: { data: { fiscalApiScope: scope } } }],
          },
        },
      ],
    });
    toast = TestBed.inject(ToastService);
    fixture = TestBed.createComponent(FiscalOperationsComponent);
    fixture.detectChanges();
  }

  function banner(): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector('app-alert-banner');
  }

  it('un 409 con código muestra el texto del código y su acción en el banner', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              statusCode: 409,
              error_code: 'TAX_MANAGED_BY_ORGANIZATION_001',
              message: 'Conflict',
              details: {
                suggested_action: { label: 'Ir a la organización', route: '/admin/taxes' },
              },
            },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = banner();
    expect(el).not.toBeNull();
    expect(el!.textContent).toContain(ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001']);
    expect(el!.textContent).not.toContain('No se pudieron generar las obligaciones');
    const link = el!.querySelector('a') as HTMLAnchorElement;
    expect(link.textContent).toContain('Ir a la organización');
    expect(toast.toasts()[0].description).toContain(
      ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001'],
    );
  });

  it('un error sin nada presentable conserva el texto fijo de la acción', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 400, error: { message: 'Bad Request' } })),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain('No se pudieron generar las obligaciones');
  });

  it('un 500 muestra el número de soporte en el toast, que no se cierra solo', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 500,
            error: { statusCode: 500, error_code: 'SYS_INTERNAL_001', request_id: 'req-42' },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();

    const shown = toast.toasts()[0];
    expect(shown.description).toContain('req-42');
    expect(shown.duration).toBe(0);
  });

  it('una carga fallida muestra el mensaje real y nunca «Sin datos»', async () => {
    setup();
    service.listObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { statusCode: 409, error_code: 'SYS_IN_USE_001' },
          }),
      ),
    );
    fixture.componentInstance.reloadCurrentTab();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain(ERROR_MESSAGES['SYS_IN_USE_001']);
  });

  // --- FQ4 · RQ4.1 / RQ4.2 / RQ4.5 -----------------------------------------

  const html = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sin periodicidad muestra el punto bloqueante con su acción y ningún toast verde', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: false,
          items: [
            {
              key: 'vat_periodicity',
              label: 'Periodicidad del IVA',
              status: 'blocking',
              detail: 'Configura la periodicidad del IVA',
              action: {
                label: 'Configurar en Identidad fiscal',
                route: '/admin/fiscal/identity',
              },
            },
          ],
          obligations: [],
          created_count: 0,
          message: null,
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="generation-result"]')).not.toBeNull();
    expect(html()).toContain('Configura la periodicidad del IVA');
    const link = el.querySelector(
      '[data-testid="preflight-item"] a',
    ) as HTMLAnchorElement;
    expect(link.textContent).toContain('Configurar en Identidad fiscal');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
  });

  it('cero obligaciones creadas lo dice y no muestra un toast de éxito', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: true,
          items: [],
          obligations: [],
          created_count: 0,
          message: 'No hay obligaciones nuevas para diciembre de 2026',
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(html()).toContain('No hay obligaciones nuevas para diciembre de 2026');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
  });

  it('las obligaciones se crean con aviso de cuántas y las advertencias quedan visibles', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: true,
          items: [
            {
              key: 'simple_notice',
              label: 'Régimen Simple',
              status: 'warning',
              detail:
                'Las obligaciones del Régimen Simple aún no se calculan automáticamente',
            },
          ],
          obligations: [],
          created_count: 2,
          message: null,
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(html()).toContain('Se crearon 2 obligaciones');
    expect(html()).toContain('aún no se calculan automáticamente');
  });

  it('etiquetas en español: estados, tipos nuevos, fecha estimada y razón de bloqueo sin prefijo interno', () => {
    setup();
    const c = fixture.componentInstance;
    expect(c.statusLabel('voided')).toBe('Anulada');
    expect(c.statusLabel('cancelled')).toBe('Cancelada');
    expect(c.typeLabel('inc_return')).not.toBe('inc_return');
    expect(c.typeLabel('income_tax_return')).toBe('Declaración de renta');
    expect(c.typeLabel('simple_advance_payment')).toBe(
      'Anticipo bimestral del Régimen Simple',
    );
    expect(c.typeLabel('simple_annual_return')).toBe(
      'Declaración anual del Régimen Simple',
    );
    expect(c.declarationLabel('inc')).toBe('INC');
    expect(c.evidenceLabel('manual_support')).toBe('Soporte manual');
    expect(c.eventLabel('fiscal.declaration.voided')).toBe('Declaración anulada');

    const base = {
      id: 1,
      type: 'vat_return',
      status: 'pending',
      period_year: 2027,
      period_start: '',
      period_end: '',
      currency: 'COP',
    };
    expect(
      c.dueDateLabel({ ...base, due_date: '2027-03-10', due_date_verified: false }),
    ).toContain('Fecha estimada');
    expect(
      c.dueDateLabel({
        ...base,
        due_date: null,
        due_date_source: 'El vencimiento del ICA lo fija tu municipio',
      }),
    ).toBe('El vencimiento del ICA lo fija tu municipio');
    expect(
      c.obligationDetail({
        ...base,
        status: 'blocked',
        due_date: null,
        blocking_reason: '[CALENDAR_UNVERIFIED] Aún no tenemos el calendario de 2028',
      }),
    ).toBe('Aún no tenemos el calendario de 2028');
  });

  it('Declaraciones permite crear INC, retención de IVA y de ICA (textos C4)', async () => {
    setup('store', 'declarations');
    service.createDeclarationDraft.and.returnValue(of({ success: true, data: {} }) as never);
    await settle();

    const labels = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-button'),
    ).map((b) => b.textContent?.trim());
    expect(labels).toEqual(jasmine.arrayContaining(['Impuesto al consumo (INC)', 'Retención de IVA', 'Retención de ICA']));

    fixture.componentInstance.createDraft('inc');
    expect(service.createDeclarationDraft).toHaveBeenCalledWith(
      'store',
      jasmine.objectContaining({ declaration_type: 'inc' }),
    );
  });

  describe('advertencia de facturas recibidas sin calificar (TQ4.3 · paso 5)', () => {
    const draftWithWarning = {
      id: 31,
      declaration_type: 'vat',
      status: 'ready',
      period_year: 2026,
      period_month: 3,
      period_start: '2026-03-01',
      period_end: '2026-03-31',
      validation_summary: {
        errors: [],
        warnings: [
          {
            code: 'RECEIVED_VAT_QUALIFICATION_PENDING',
            message: '2 facturas recibidas quedaron fuera porque no están calificadas',
            items: [
              { document_number: 'FE-100', supplier_name: 'Proveedor Sur', supplier_nit: '900111111' },
              { document_number: 'FE-200', supplier_name: 'Proveedor Norte', supplier_nit: '900222222' },
            ],
          },
        ],
      },
    };
    const expectedItems = [
      'Factura FE-100 · Proveedor Sur · NIT 900111111',
      'Factura FE-200 · Proveedor Norte · NIT 900222222',
    ];
    const itemsIn = (root: Element | null) =>
      Array.from(root?.querySelectorAll('.declaration-warning-items li') ?? []).map((li) =>
        li.textContent?.trim(),
      );

    it('el detalle del borrador muestra la advertencia y la lista por número y proveedor, sin ids', async () => {
      setup('store', 'declarations');
      service.getDeclarationLines.and.returnValue(of({ success: true, data: [] }) as never);
      await settle();

      fixture.componentInstance.loadDeclarationLines(draftWithWarning as never);
      await settle();

      const root = fixture.nativeElement as HTMLElement;
      expect(root.textContent).toContain(
        '2 facturas recibidas quedaron fuera porque no están calificadas',
      );
      expect(itemsIn(root)).toEqual(expectedItems);
      expect(root.textContent).not.toContain('RECEIVED_VAT_QUALIFICATION_PENDING');
    });

    it('Aprobar con advertencias las muestra antes y solo aprueba al confirmar', async () => {
      setup('store', 'declarations');
      service.approveDeclaration.and.returnValue(of({ success: true, data: {} }) as never);
      await settle();
      const component = fixture.componentInstance;

      component.approveDeclaration(draftWithWarning as never);
      await settle();
      expect(service.approveDeclaration).not.toHaveBeenCalled();
      expect(component.approvalModalOpen()).toBe(true);
      expect(itemsIn(fixture.nativeElement as HTMLElement)).toEqual(expectedItems);

      component.confirmApproveDeclaration();
      expect(service.approveDeclaration).toHaveBeenCalledWith('store', 31);
      expect(component.approvalModalOpen()).toBe(false);
    });

    it('Aprobar sin advertencias aprueba directo, como antes', async () => {
      setup('store', 'declarations');
      service.approveDeclaration.and.returnValue(of({ success: true, data: {} }) as never);
      await settle();

      fixture.componentInstance.approveDeclaration({
        ...draftWithWarning,
        validation_summary: { errors: [], warnings: [] },
      } as never);
      expect(service.approveDeclaration).toHaveBeenCalledWith('store', 31);
      expect(fixture.componentInstance.approvalModalOpen()).toBe(false);
    });
  });

  it('Presentar sin radicado ni archivo no envía nada y lo pide', async () => {
    setup();
    fixture.componentInstance.submitObligation({ id: 5 } as never);
    fixture.componentInstance.confirmAction();

    expect(service.attachObligationEvidence).not.toHaveBeenCalled();
    expect(fixture.componentInstance.actionModalError()).toContain('radicado');
  });

  it('Presentar con radicado adjunta la evidencia con el radicado y presenta', async () => {
    setup();
    service.attachObligationEvidence.and.returnValue(
      of({ success: true, data: { id: 99 } }) as never,
    );
    service.updateObligationStatus.and.returnValue(of({ success: true, data: {} }) as never);

    fixture.componentInstance.submitObligation({ id: 5 } as never);
    fixture.componentInstance.actionFilingNumber.set('12345678');
    fixture.componentInstance.confirmAction();

    expect(service.attachObligationEvidence).toHaveBeenCalledWith(
      'store',
      5,
      jasmine.objectContaining({
        metadata: jasmine.objectContaining({ filing_number: '12345678' }),
      }),
    );
    expect(service.updateObligationStatus).toHaveBeenCalledWith(
      'store',
      5,
      'submitted',
      jasmine.objectContaining({ evidence_id: 99 }),
    );
  });

  it('FISCAL_STORE_REQUIRED_001 en la organización muestra el mensaje y pone el foco en el selector de tienda', async () => {
    setup('organization');
    await settle();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: {
              statusCode: 422,
              error_code: 'FISCAL_STORE_REQUIRED_001',
              details: { field: 'store_id' },
            },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(banner()!.textContent).toContain(ERROR_MESSAGES['FISCAL_STORE_REQUIRED_001']);
    const host = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="store-selector"]',
    ) as HTMLElement;
    expect(host).not.toBeNull();
    expect(host.contains(document.activeElement)).toBeTrue();
  });
  // --- C1 (Parte C) · pestaña Cierre -----------------------------------------

  const closeSession = (over: Record<string, unknown> = {}) => ({
    id: 5,
    status: 'closed',
    close_type: 'monthly',
    period_year: 2026,
    period_month: 10,
    period_start: '2026-10-01',
    period_end: '2026-10-31',
    checks: [
      { id: 1, check_key: 'dian_invoices', status: 'failed', severity: 'error', title: 'Facturas', blocking: true, fix_link_hint: 'dian_invoices' },
      { id: 2, check_key: 'journal_entries', status: 'passed', severity: 'error', title: 'Asientos', blocking: true, fix_link_hint: 'journal_entries' },
    ],
    ...over,
  });

  async function renderClose(
    scope: 'store' | 'organization' | 'platform',
    auth: { owner?: boolean; roles?: string[] },
    session: Record<string, unknown> | Record<string, unknown>[] = {},
  ): Promise<HTMLElement> {
    setup(scope, 'close', auth);
    const sessions = Array.isArray(session) ? session : [session];
    service.listCloseSessions.and.returnValue(
      of({ success: true, data: sessions.map((s) => closeSession(s)) }) as never,
    );
    fixture.componentInstance['loadCloseSessions']();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('Cierre: solo el control no verde trae «Ir a arreglar» con su ruta real', async () => {
    const host = await renderClose('store', { owner: true });
    const links = host.querySelectorAll('[data-testid="check-fix-link"]');
    expect(links.length).toBe(1);
    expect(links[0].textContent).toContain('Ir a arreglar');
    expect(links[0].getAttribute('href')).toBe('/admin/invoicing/invoices');
  });

  it('Cierre en plataforma: sin enlaces /admin', async () => {
    const host = await renderClose('platform', { owner: false });
    expect(host.querySelectorAll('[data-testid="check-fix-link"]').length).toBe(0);
  });

  it('Reabrir: visible para el dueño, oculto para quien no es owner/admin', async () => {
    let host = await renderClose('store', { owner: true });
    expect(host.querySelector('[data-testid="reopen-close"]')).not.toBeNull();
    TestBed.resetTestingModule();
    host = await renderClose('store', { owner: false, roles: ['manager'] });
    expect(host.querySelector('[data-testid="reopen-close"]')).toBeNull();
  });

  it('Reabrir: rol admin lo ve', async () => {
    const host = await renderClose('store', { owner: false, roles: ['admin'] });
    expect(host.querySelector('[data-testid="reopen-close"]')).not.toBeNull();
  });

  it('Cierre anual: avisa que es irreversible y deshabilita «Cerrar» a quien no es dueño ni admin', async () => {
    const host = await renderClose(
      'store',
      { owner: false, roles: ['accountant'] },
      { close_type: 'annual', status: 'approved' },
    );
    expect(host.querySelector('[data-testid="annual-close-warning"]')?.textContent).toContain(
      'El cierre del año es irreversible. Hazlo después de que la asamblea apruebe los estados financieros.',
    );
    expect(host.querySelector('[data-testid="annual-close-forbidden"]')?.textContent).toContain(
      'Solo el dueño o un administrador puede cerrar el año',
    );
    const close = host.querySelector('[data-testid="close-session"]') as HTMLElement;
    expect(close.querySelector('button')?.disabled).toBeTrue();
  });

  it('Cierre anual: el dueño ve el aviso, puede cerrar y no ve el texto de restricción', async () => {
    const host = await renderClose(
      'store',
      { owner: true },
      { close_type: 'annual', status: 'approved' },
    );
    expect(host.querySelector('[data-testid="annual-close-warning"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="annual-close-forbidden"]')).toBeNull();
    const close = host.querySelector('[data-testid="close-session"]') as HTMLElement;
    expect(close.querySelector('button')?.disabled).toBeFalse();
  });

  it('P1-2: en enero se crea desde la pantalla el cierre del año anterior (fecha de Colombia)', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2027-01-10T15:00:00.000Z'));
    try {
      setup('store', 'close');
    } finally {
      jasmine.clock().uninstall();
    }
    service.createCloseSession.and.returnValue(of({ success: true, data: {} }) as never);
    const host = fixture.nativeElement as HTMLElement;
    const component = fixture.componentInstance;
    expect(host.querySelector('[data-testid="close-year"]')).toBeNull();

    component.onCloseTypeChange('annual');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.querySelector('[data-testid="close-year"]')).not.toBeNull();
    expect(component.closeYearOptions.map((o) => o.value)).toEqual([2027, 2026, 2025, 2024, 2023]);

    component.createCloseSession();
    expect(service.createCloseSession).toHaveBeenCalledWith('store', {
      period_year: 2026,
      close_type: 'annual',
    });

    component.onCloseYearChange(2025);
    component.createCloseSession();
    expect(service.createCloseSession.calls.mostRecent().args[1].period_year).toBe(2025);
  });

  it('P1-2: cerrar el año pide confirmar que es irreversible; si se cancela no llama al servidor', async () => {
    const host = await renderClose(
      'store',
      { owner: true },
      { close_type: 'annual', status: 'approved' },
    );
    service.closeSession.and.returnValue(of({ success: true, data: {} }) as never);
    const confirm = spyOn(TestBed.inject(DialogService), 'confirm').and.resolveTo(false);
    const button = host.querySelector('[data-testid="close-session"] button') as HTMLButtonElement;

    button.click();
    await fixture.whenStable();
    expect(confirm.calls.mostRecent().args[0].message).toContain(
      'Cerrar el año 2026 es irreversible: no se puede reabrir',
    );
    expect(service.closeSession).not.toHaveBeenCalled();

    confirm.and.resolveTo(true);
    button.click();
    await fixture.whenStable();
    expect(service.closeSession).toHaveBeenCalledOnceWith('store', 5);
  });

  it('Cierre mensual: cierra directo, sin confirmación', async () => {
    await renderClose('store', { owner: true }, { close_type: 'monthly', status: 'approved' });
    service.closeSession.and.returnValue(of({ success: true, data: {} }) as never);
    const confirm = spyOn(TestBed.inject(DialogService), 'confirm');
    await fixture.componentInstance.closeFiscalSession(
      fixture.componentInstance.closeSessions()[0],
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(service.closeSession).toHaveBeenCalledOnceWith('store', 5);
  });

  it('Cierre mensual: sin aviso anual y el contador puede cerrar', async () => {
    const host = await renderClose(
      'store',
      { owner: false, roles: ['accountant'] },
      { close_type: 'monthly', status: 'approved' },
    );
    expect(host.querySelector('[data-testid="annual-close-warning"]')).toBeNull();
    expect(host.querySelector('[data-testid="annual-close-forbidden"]')).toBeNull();
    const close = host.querySelector('[data-testid="close-session"]') as HTMLElement;
    expect(close.querySelector('button')?.disabled).toBeFalse();
  });

  it('Año cerrado: sin botón y con el texto del art. 57', async () => {
    const host = await renderClose('store', { owner: true }, { close_type: 'annual' });
    expect(host.querySelector('[data-testid="reopen-close"]')).toBeNull();
    expect(host.querySelector('[data-testid="year-locked"]')?.textContent).toContain(
      'Año cerrado: no se puede reabrir (C. Comercio art. 57)',
    );
  });

  it('Cierre: controles aprobados a mano o que no aplican no traen «Ir a arreglar»', async () => {
    const host = await renderClose('store', { owner: true }, {
      checks: [
        { id: 1, check_key: 'dian_invoices', status: 'manually_overridden', severity: 'error', title: 'Facturas', blocking: true, fix_link_hint: 'dian_invoices' },
        { id: 2, check_key: 'payables', status: 'not_applicable', severity: 'warning', title: 'Cuentas por pagar', blocking: false, fix_link_hint: 'payables' },
        { id: 3, check_key: 'journal_entries', status: 'passed', severity: 'error', title: 'Asientos', blocking: true, fix_link_hint: 'journal_entries' },
        { id: 4, check_key: 'receivables', status: 'warning', severity: 'warning', title: 'Cartera', blocking: false, fix_link_hint: 'receivables' },
      ],
    });
    const links = host.querySelectorAll('[data-testid="check-fix-link"]');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('/admin/cartera/receivables');
  });

  it('Cierre en organización: nóminas va a /admin/payroll/nominas y sin pantalla no hay enlace', async () => {
    const host = await renderClose('organization', { owner: true }, {
      checks: [
        { id: 1, check_key: 'payroll_runs', status: 'failed', severity: 'error', title: 'Nóminas', blocking: true, fix_link_hint: 'payroll_runs' },
        { id: 2, check_key: 'bank_reconciliations', status: 'failed', severity: 'warning', title: 'Conciliaciones', blocking: false, fix_link_hint: 'bank_reconciliations' },
      ],
    });
    const links = host.querySelectorAll('[data-testid="check-fix-link"]');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('/admin/payroll/nominas');
  });

  it('Año cerrado: sus meses tampoco ofrecen «Reabrir» y muestran la insignia', async () => {
    const entity = { id: 3, legal_name: 'Tienda SAS' };
    const host = await renderClose('store', { owner: true }, [
      { id: 10, close_type: 'annual', period_month: null, accounting_entity: entity },
      { id: 11, close_type: 'monthly', period_month: 10, accounting_entity: entity },
    ]);
    expect(host.querySelector('[data-testid="reopen-close"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="year-locked"]').length).toBe(2);
    expect(host.querySelectorAll('[data-testid="year-locked-badge"]').length).toBe(2);
    expect(host.querySelector('[data-testid="year-locked-badge"]')?.textContent).toContain(
      'Año cerrado',
    );
    fixture.componentInstance.openReopenModal(
      closeSession({ id: 11, accounting_entity: entity }) as never,
    );
    expect(fixture.componentInstance.reopenModalOpen()).toBeFalse();
  });

  it('Año cerrado de otra entidad u otro año no bloquea el mes', async () => {
    const host = await renderClose('store', { owner: true }, [
      { id: 10, close_type: 'annual', period_year: 2025, period_month: null, accounting_entity: { id: 3 } },
      { id: 11, close_type: 'monthly', period_year: 2026, accounting_entity: { id: 3 } },
      { id: 12, close_type: 'annual', period_year: 2026, status: 'in_progress', period_month: null, accounting_entity: { id: 3 } },
    ]);
    expect(host.querySelectorAll('[data-testid="reopen-close"]').length).toBe(2);
    expect(host.querySelectorAll('[data-testid="year-locked"]').length).toBe(1);
  });

  it('H12: «Reabrir» usa el modal compartido (motivo de 20 caracteres o más)', async () => {
    await renderClose('store', { owner: true });
    const component = fixture.componentInstance;
    component.openReopenModal(closeSession() as never);
    fixture.detectChanges();
    await fixture.whenStable();
    const modal = (fixture.nativeElement as HTMLElement).querySelector(
      'vendix-reopen-period-modal',
    );
    expect(modal).not.toBeNull();
    expect(document.querySelector('[data-testid="reopen-counter"]')?.textContent).toContain(
      'Mínimo 20 caracteres',
    );
    const confirm = Array.from(document.querySelectorAll('button')).filter(
      (b) => b.textContent!.trim() === 'Reabrir mes',
    );
    expect(confirm.length).toBeGreaterThan(0);
    expect((confirm[confirm.length - 1] as HTMLButtonElement).disabled).toBeTrue();
  });

  it('Reabrir: motivo corto no llama al servidor', async () => {
    await renderClose('store', { owner: true });
    const component = fixture.componentInstance;
    component.openReopenModal(closeSession() as never);
    component.confirmReopen('muy corto');
    expect(component.reopenError()).toContain('al menos 20 caracteres');
    expect(service.reopenCloseSession).not.toHaveBeenCalled();
  });

  it('Reabrir: motivo válido llama al servidor con el motivo recortado y cierra el modal', async () => {
    await renderClose('store', { owner: true });
    service.reopenCloseSession.and.returnValue(of({ success: true, data: {} }) as never);
    const component = fixture.componentInstance;
    component.openReopenModal(closeSession() as never);
    const reason = '  Corrección de una factura mal contabilizada  ';
    component.confirmReopen(reason);
    expect(service.reopenCloseSession).toHaveBeenCalledWith('store', 5, reason.trim());
    expect(component.reopenModalOpen()).toBeFalse();
  });

  // --- H10 · «Ir a arreglar» solo hacia pantallas que la persona puede abrir --

  const payrollChecks = {
    checks: [
      { id: 1, check_key: 'payroll_runs', status: 'failed', severity: 'error', title: 'Nóminas', blocking: true, fix_link_hint: 'payroll_runs' },
      { id: 2, check_key: 'dian_invoices', status: 'failed', severity: 'error', title: 'Facturas', blocking: true, fix_link_hint: 'dian_invoices' },
    ],
  };

  it('H10: el contador sin Nómina no ve «Ir a arreglar» de nóminas, sino quién lo revisa', async () => {
    blockedPanelKeys = ['payroll'];
    const host = await renderClose('store', { owner: false, roles: ['accountant'] }, payrollChecks);
    const links = host.querySelectorAll('[data-testid="check-fix-link"]');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('/admin/invoicing/invoices');
    const owners = host.querySelectorAll('[data-testid="check-fix-owner"]');
    expect(owners.length).toBe(1);
    expect(owners[0].textContent!.trim()).toBe('Lo revisa quien gestiona nómina');
  });

  it('H10: en organización una entrada cerrada para el usuario tampoco trae enlace', async () => {
    closedOptOutPrefixes = ['/admin/payroll'];
    const host = await renderClose('organization', { owner: false, roles: ['accountant'] }, payrollChecks);
    const links = host.querySelectorAll('[data-testid="check-fix-link"]');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('/admin/invoicing/invoices');
    expect(host.querySelector('[data-testid="check-fix-owner"]')?.textContent).toContain(
      'Lo revisa quien gestiona nómina',
    );
  });

  it('H10: quien sí tiene Nómina conserva «Ir a arreglar»; el dueño también', async () => {
    let host = await renderClose('store', { owner: false, roles: ['admin'] }, payrollChecks);
    expect(host.querySelectorAll('[data-testid="check-fix-link"]').length).toBe(2);
    expect(host.querySelector('[data-testid="check-fix-owner"]')).toBeNull();
    TestBed.resetTestingModule();
    blockedPanelKeys = ['payroll'];
    host = await renderClose('store', { owner: true }, payrollChecks);
    expect(host.querySelectorAll('[data-testid="check-fix-link"]').length).toBe(2);
  });

  // --- C2 (Parte C) · exógena solo en Contabilidad ---------------------------

  it('Exógena: sin «Preparar», con vencimiento o texto del calendario DIAN y año en el enlace', () => {
    setup('store', 'obligations');
    const component = fixture.componentInstance;
    const item = {
      id: 9,
      type: 'exogenous_report',
      status: 'pending',
      period_year: 2026,
      period_month: null,
      due_date: null,
    } as never;
    expect(component.declarationTypeFor('exogenous_report')).toBeNull();
    expect(component.canPrepareDeclaration(item)).toBeFalse();
    expect(component.declarationTypeFor('vat_return')).toBe('vat');
    expect(component.dueDateLabel(item)).toBe('Consulta el vencimiento en el calendario DIAN');
    expect(component.exogenousRoute).toBe('/admin/accounting/taxes/exogenous');
    expect(component.exogenousQueryParams(item)).toEqual({ year: 2026 });
  });

  it('H12: canOpenFixRoute delega en MenuFilterService.canOpenFiscalRoute (tienda)', () => {
    setup('store', 'close', { owner: false });
    blockedPanelKeys = ['payroll'];
    const component = fixture.componentInstance;
    expect(component.canOpenFixRoute('/admin/payroll/runs')).toBeFalse();
    expect(lastFiscalRouteScope).toBe('store');
    expect(component.canOpenFixRoute('/admin/accounting/taxes')).toBeTrue();
  });

  it('H12: canOpenFixRoute pasa el alcance organización', () => {
    setup('organization', 'close', { owner: false });
    expect(fixture.componentInstance.canOpenFixRoute('/org/accounting')).toBeTrue();
    expect(lastFiscalRouteScope).toBe('organization');
  });

  it('H12: canOpenFixRoute trata plataforma como tienda', () => {
    setup('platform', 'close', { owner: false });
    fixture.componentInstance.canOpenFixRoute('/x');
    expect(lastFiscalRouteScope).toBe('store');
  });

  it('Exógena en organización con tienda elegida agrega store_id', () => {
    setup('organization', 'obligations');
    const component = fixture.componentInstance;
    component.selectedStoreId.set(7);
    expect(
      component.exogenousQueryParams({ period_year: 2026 } as never),
    ).toEqual({ year: 2026, store_id: 7 });
  });

  // --- H5 · el enlace a Retenciones y declaraciones revisa el permiso ---------

  const exoObligation = {
    id: 9,
    type: 'exogenous_report',
    status: 'pending',
    period_year: 2026,
    period_month: null,
    due_date: null,
  };

  function openExogenousFocus(permissions: string[]): HTMLElement {
    service.listObligations.and.returnValue(
      of({ success: true, data: [exoObligation], meta: { total: 1 } }) as never,
    );
    setup('store', 'obligations', { roles: ['fiscal_supervisor'], permissions });
    return fixture.nativeElement as HTMLElement;
  }

  it('H5: sin exogenous:read no se ofrece el enlace y se dice quién lo revisa', () => {
    openExogenousFocus([]);
    expect(fixture.componentInstance.canOpenExogenous()).toBeFalse();
    expect(fixture.componentInstance.fixOwnerText(fixture.componentInstance.exogenousRoute)).toContain('Lo revisa quien gestiona');
  });

  it('H5: con exogenous:read el enlace se ofrece', () => {
    openExogenousFocus(['organization:exogenous:read']);
    expect(fixture.componentInstance.canOpenExogenous()).toBeTrue();
  });

  it('H5/H21: la acción de la tabla usa un icono interno', () => {
    setup('store', 'obligations');
    const action = fixture.componentInstance.obligationActions.find(
      (a) => a.label === 'Ir a Retenciones y declaraciones',
    );
    expect(action?.icon).toBe('arrow-right');
  });
});
