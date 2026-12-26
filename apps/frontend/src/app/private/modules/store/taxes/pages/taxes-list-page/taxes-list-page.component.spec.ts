import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter, Router } from '@angular/router';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';

import { TaxesListPageComponent } from './taxes-list-page.component';
import { TaxesService } from '../../services';
import { TaxRequestError } from '../../services/tax-request-error';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { TAXES_API_CONFIG } from '../../services/taxes-api.token';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalActivationWizardService } from '../../../../../../core/services/fiscal-activation-wizard.service';
import { FiscalPendingService } from '../../../../../../core/services/fiscal-pending.service';
import { StoreOfficialFiscalService } from '../../../../../../shared/official-fiscal/store-official-fiscal.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { OrganizationStoresService } from '../../../../organization/stores/services/organization-stores.service';

/**
 * FQ2 (RQ2.3) — el frontend de Impuestos de venta lee el 4xx real por el canal `error`
 * y muestra el mensaje del código; la categoría sigue en la tabla.
 */
describe('TaxesListPageComponent — errores de impuestos (FQ2 · RQ2.3)', () => {
  let fixture: ComponentFixture<TaxesListPageComponent>;
  let service: jasmine.SpyObj<TaxesService>;
  let toast: ToastService;

  const tax = { id: 7, name: 'IVA 19 %', rate: 0.19, tax_type: 'iva', is_active: true } as never;
  const page = of({ success: true, data: [tax], meta: { total: 1, page: 1, limit: 10 } });

  function inUse409(): TaxRequestError {
    return new TaxRequestError(
      toApiErrorView(
        new HttpErrorResponse({
          status: 409,
          error: {
            statusCode: 409,
            error_code: 'TAX_CATEGORY_IN_USE_001',
            message: 'Este impuesto está en uso por productos.',
            details: { suggested_action: { label: 'Ver productos', route: '/admin/products' } },
          },
        }),
        'Error al archivar el impuesto',
      ),
    );
  }

  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('ORGANIZATION');
  const permissions = signal<string[]>([]);
  const owner = signal(true);
  /** F4-R7: session fiscal status read by the setup band (null = not loaded). */
  const fiscalStatus = signal<unknown>(null);

  function setup(list: unknown, config?: { basePath: string; readOnly: boolean; scope: 'store' | 'organization' }) {
    service = jasmine.createSpyObj<TaxesService>('TaxesService', [
      'listPaginated',
      'remove',
      'restore',
      'seedDefault',
      'getStats',
    ]);
    service.listPaginated.and.returnValue(list as never);
    service.getStats.and.returnValue(
      of({ total: 25, active: 25, iva: 20, inc: 3, exempt: 2, inclusive: 9 }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TaxesService, useValue: service },
        { provide: StoreOfficialFiscalService, useValue: { getDocuments: () => of([]) } },
        ...(config ? [{ provide: TAXES_API_CONFIG, useValue: config }] : []),
        { provide: AuthFacade, useValue: {
            fiscalScope,
            userOrganization: signal({ id: 1 }),
            fiscalStatus,
            activeFiscalAreas: signal([]),
            isOwner: () => owner(),
            hasAnyRole: () => false,
            hasPermission: (p: string) => permissions().includes(p),
            selectedAppType: () => 'STORE_ADMIN',
          },
        },
        // F4-R9: the organization setup band reads the per-store fiscal status
        // from the wizard service; a pending real request would keep
        // whenStable() waiting forever.
        {
          provide: FiscalActivationWizardService,
          useValue: {
            lastStatus: signal({
              store_statuses: [{ store_id: 11, store_name: 'Norte', fiscal_status: null }],
            }),
            loading: signal(false),
            loadStatus: () => Promise.resolve(),
          },
        },
        // F5-R15: an active area asks for its pending items; same reason.
        {
          provide: FiscalPendingService,
          useValue: { emissionPending: signal({}), ensureFresh: () => Promise.resolve() },
        },
        {
          provide: OrganizationStoresService,
          useValue: { getStores: () => of({ data: [{ id: 11, name: 'Norte' }, { id: 12, name: 'Sur' }] }) },
        },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'), currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0, loadCurrency: () => {}, format: (v: number) => `$${v}`,
          },
        },
      ],
    });
    toast = TestBed.inject(ToastService);
    fixture = TestBed.createComponent(TaxesListPageComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('F4-R7: banda leve de impuestos mientras el paso no está hecho; se va al completarlo', () => {
    const block = (completed: string[]) => {
      const area = { state: 'INACTIVE', wizard: { completed_steps: completed } };
      return { invoicing: area, accounting: area, payroll: area };
    };
    fiscalStatus.set(block([]));
    setup(of({ success: true, data: [], meta: { total: 0, page: 1, limit: 10 } }));
    const band = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="fiscal-setup-band"]');
    expect(band?.textContent).toContain('Aún no has configurado los impuestos');
    expect(band?.textContent).toContain('Empezar configuración asistida');
    // The module stays usable (R1): the list is still there.
    expect(text()).toContain('Impuestos');

    TestBed.resetTestingModule();
    fiscalStatus.set(block(['default_taxes']));
    setup(of({ success: true, data: [], meta: { total: 0, page: 1, limit: 10 } }));
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="fiscal-setup-band"]')).toBeNull();
    fiscalStatus.set(null);
  });

  it('eliminar una categoría en uso (409) da un toast rojo con la acción y la categoría sigue', async () => {
    setup(page);
    service.remove.and.returnValue(throwError(() => inUse409()));
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);

    fixture.componentInstance.confirmDelete(tax);
    await fixture.whenStable();
    fixture.detectChanges();

    const shown = toast.toasts()[0];
    expect(shown.variant).toBe('error');
    expect(shown.description).toContain('Este impuesto está en uso por productos.');
    expect(shown.action?.label).toBe('Ver productos');
    shown.action?.onClick();
    expect(navigate).toHaveBeenCalledWith('/admin/products');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
    expect(fixture.componentInstance.taxes().length).toBe(1);
  });

  it('una carga fallida pinta el error con Reintentar, nunca «No tienes impuestos registrados»', async () => {
    setup(
      throwError(
        () =>
          new TaxRequestError(
            toApiErrorView(
              new HttpErrorResponse({ status: 500, error: { error_code: 'SYS_INTERNAL_001', request_id: 'req-3' } }),
              'Error al cargar los impuestos',
            ),
          ),
      ),
    );
    await fixture.whenStable();
    fixture.detectChanges();

    expect(text()).toContain(ERROR_MESSAGES['SYS_INTERNAL_001']);
    expect(text()).toContain('req-3');
    expect(text()).toContain('Reintentar');
    expect(text()).not.toContain('No tienes impuestos registrados');
  });

  it('una búsqueda sin resultados dice «No hay resultados» con Limpiar filtros', async () => {
    setup(of({ success: true, data: [], meta: { total: 0, page: 1, limit: 10 } }));
    fixture.componentInstance.searchTerm.set('xyz');
    fixture.detectChanges();

    expect(fixture.componentInstance.emptyMode()).toBe('filtered');
    expect(text()).toContain('Limpiar filtros');
  });

  it('los KPIs vienen del backend (todas las páginas), no de la página actual (FQ5 · RQ5.8)', async () => {
    setup(page);
    await fixture.whenStable();

    expect(service.getStats).toHaveBeenCalled();
    expect(fixture.componentInstance.taxes().length).toBe(1);
    expect(fixture.componentInstance.stats().total).toBe(25);
    expect(fixture.componentInstance.stats().inclusive).toBe(9);
  });

  it('«Ver archivados» lista las archivadas y «Restaurar» las devuelve (FQ5 · RQ5.8)', async () => {
    setup(page);
    await fixture.whenStable();
    expect(service.listPaginated.calls.mostRecent().args[0]?.status).toBe('active');

    fixture.componentInstance.onActionClick('toggle-archived');
    expect(service.listPaginated.calls.mostRecent().args[0]?.status).toBe('inactive');
    const actions = fixture.componentInstance.tableActions();
    expect(actions.map((a) => a.label)).toEqual(['Restaurar']);

    service.restore.and.returnValue(of(tax) as never);
    fixture.componentInstance.restoreTax(tax);
    expect(service.restore).toHaveBeenCalledWith(7);
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeTrue();
  });

  describe('F6-R4 · organización (I-04) con escritura por permiso (F7-R18)', () => {
    const ORG = { basePath: '/organization/taxes', readOnly: false, scope: 'organization' as const };
    const ALL = ['organization:taxes:create', 'organization:taxes:update', 'organization:taxes:delete'];

    beforeEach(() => {
      permissions.set([]);
      owner.set(true);
    });

    it('fiscal_scope ORGANIZATION: lee las del NIT, sin selector y sin store_id', async () => {
      fiscalScope.set('ORGANIZATION');
      setup(page, ORG);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(service.listPaginated).toHaveBeenCalledTimes(1);
      expect(service.listPaginated.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 10, status: 'active' });
      expect(fixture.nativeElement.querySelector('[data-testid="org-fiscal-store-select"]')).toBeNull();
    });

    it('B1 · fiscal_scope STORE con varias tiendas: selector «Establecimiento» sin «Todos» y siempre con store_id', async () => {
      fiscalScope.set('STORE');
      setup(page, ORG);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(service.listPaginated.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 10, status: 'active', store_id: 11 });
      expect(service.getStats).toHaveBeenCalledWith(11);
      const select = fixture.nativeElement.querySelector('[data-testid="org-fiscal-store-select"]') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.textContent?.trim())).toEqual(['Norte', 'Sur']);
      select.value = '12';
      select.dispatchEvent(new Event('change'));
      expect(service.listPaginated.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 10, status: 'active', store_id: 12 });
      // KPIs follow the chosen store (organization/taxes/stats answers TAX_STORE_REQUIRED without it).
      expect(service.getStats).toHaveBeenCalledWith(12);
    });

    it('ORGANIZATION sin permisos de escritura: lista las categorías sin crear, cargar base, editar ni archivar', async () => {
      fiscalScope.set('ORGANIZATION');
      setup(page, ORG);
      await fixture.whenStable();
      fixture.detectChanges();
      const component = fixture.componentInstance;
      expect(component.taxes().length).toBe(1);
      expect(component.headerActions()).toEqual([]);
      expect(component.dropdownActions().map((a) => a.action)).toEqual(['refresh', 'toggle-archived']);
      expect(component.tableActions()).toEqual([]);
      component.onActionClick('create');
      component.onActionClick('seed');
      component.onRowClick(tax);
      expect(component.modalOpen()).toBeFalse();
      expect(service.seedDefault).not.toHaveBeenCalled();
      expect(text()).toContain('del establecimiento o de la organización');
    });

    it('F7-R18 · ORGANIZATION con create/update/delete: ve «Nuevo Impuesto», Editar y Archivar y crea con el contexto del establecimiento', async () => {
      permissions.set(ALL);
      fiscalScope.set('STORE');
      setup(page, ORG);
      await fixture.whenStable();
      fixture.detectChanges();
      const component = fixture.componentInstance;
      expect(component.headerActions().map((a) => a.id)).toEqual(['create']);
      expect(component.dropdownActions().map((a) => a.action)).toEqual(['refresh', 'toggle-archived', 'seed', 'create']);
      expect(component.tableActions().map((a) => a.label)).toEqual(['Editar', 'Archivar']);
      component.onActionClick('create');
      expect(component.modalOpen()).toBeTrue();
      service.seedDefault.and.returnValue(of({ categories_processed: 1 }));
      component.seedDefaults();
      expect(service.seedDefault).toHaveBeenCalledWith(false, 11);
    });

    it('F7-R18 · solo update: puede editar pero no crear ni archivar; solo create: lo contrario', async () => {
      permissions.set(['organization:taxes:update']);
      setup(page, ORG);
      await fixture.whenStable();
      const component = fixture.componentInstance;
      expect(component.headerActions()).toEqual([]);
      expect(component.tableActions().map((a) => a.label)).toEqual(['Editar']);
      component.onActionClick('create');
      expect(component.modalOpen()).toBeFalse();
      component.onRowClick(tax);
      expect(component.modalOpen()).toBeTrue();
      component.modalOpen.set(false);

      permissions.set(['organization:taxes:create']);
      expect(component.headerActions().map((a) => a.id)).toEqual(['create']);
      expect(component.tableActions()).toEqual([]);
      component.onRowClick(tax);
      expect(component.modalOpen()).toBeFalse();
    });

    it('F7-R18 · sin permiso de update no restaura categorías archivadas', async () => {
      permissions.set(['organization:taxes:delete']);
      setup(page, ORG);
      await fixture.whenStable();
      fixture.componentInstance.restoreTax(tax);
      expect(service.restore).not.toHaveBeenCalled();
    });

    it('ORGANIZATION sin categorías: estado vacío guiado sin «Cargar impuestos base»', async () => {
      fiscalScope.set('ORGANIZATION');
      setup(of({ success: true, data: [], meta: { total: 0, page: 1, limit: 10 } }), ORG);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(text()).toContain('La organización no tiene impuestos registrados');
      expect(text()).not.toContain('Cargar impuestos base');
    });

    it('STORE (sin configuración): conserva crear, cargar base, editar y archivar', async () => {
      setup(page);
      await fixture.whenStable();
      const component = fixture.componentInstance;
      expect(service.listPaginated.calls.mostRecent().args[0]).toEqual({ page: 1, limit: 10, status: 'active' });
      expect(fixture.nativeElement.querySelector('[data-testid="org-fiscal-store-select"]')).toBeNull();
      expect(component.readOnly).toBeFalse();
      expect(component.headerActions().map((a) => a.id)).toEqual(['create']);
      expect(component.dropdownActions().map((a) => a.action)).toEqual(['refresh', 'toggle-archived', 'tax-excel', 'seed', 'create']);
      expect(component.tableActions().map((a) => a.label)).toEqual(['Editar', 'Archivar']);
    });

    it('T37.5 · «Impuestos por Excel» solo en la tienda y con permiso de aprobar; el dueño siempre', async () => {
      owner.set(false);
      permissions.set(['store:products:taxes:approve']);
      setup(page);
      await fixture.whenStable();
      const component = fixture.componentInstance;
      const actions = () => component.dropdownActions().map((a) => a.action);
      expect(actions()).toContain('tax-excel');
      component.onActionClick('tax-excel');
      expect(component.taxExcelOpen()).toBeTrue();
      component.taxExcelOpen.set(false);

      permissions.set([]);
      expect(actions()).not.toContain('tax-excel');
      component.onActionClick('tax-excel');
      expect(component.taxExcelOpen()).toBeFalse();

      owner.set(true);
      expect(actions()).toContain('tax-excel');

      TestBed.resetTestingModule();
      permissions.set(['store:products:taxes:approve']);
      setup(page, ORG);
      await fixture.whenStable();
      expect(fixture.componentInstance.dropdownActions().map((a) => a.action)).not.toContain('tax-excel');
    });
  });
});
