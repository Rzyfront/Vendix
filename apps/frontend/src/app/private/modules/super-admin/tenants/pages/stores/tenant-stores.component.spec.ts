import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { TenantStoresComponent, dianSummary } from './tenant-stores.component';
import { SuperadminTenantApiService } from '../../services/superadmin-tenant-api.service';
import { TenantContextStore } from '../../state/tenant-context.store';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components';
import type {
  OrganizationStoreFiscalEntry,
  OrganizationStores,
} from '../../interfaces/tenant-profile.interface';

const currencyStub = {
  format: (n: number) => String(n),
  loadCurrency: () => Promise.resolve(null),
  resolution: () => 'resolved',
} as unknown as CurrencyFormatService;

const DATA: OrganizationStores = {
  organization: { id: 10, name: 'Aliado SAS', account_type: 'API_PARTNER', is_api_partner: true },
  stores: [
    {
      id: 5,
      name: 'Panadería Sol',
      slug: 'panaderia-sol',
      is_active: true,
      legal_name: 'Panadería Sol SAS',
      nit: '900123456',
      dv: '7',
      subscription: { state: 'active', plan_name: 'Vendix Factura API', current_period_end: '2027-12-03T15:30:00.000Z' },
      dian: [
        { configuration_type: 'invoicing', environment: 'production', enablement_status: 'enabled' },
        { configuration_type: 'support_document', environment: 'test', enablement_status: 'not_started' },
      ],
    },
    {
      id: 6,
      name: 'Ferretería Luna',
      slug: 'ferreteria-luna',
      is_active: true,
      legal_name: null,
      nit: null,
      dv: null,
      subscription: null,
      dian: [],
    },
  ],
};

/** S19 — «Tiendas» of the organization profile in the Super Admin console. */
describe('TenantStoresComponent', () => {
  let api: jasmine.SpyObj<SuperadminTenantApiService>;
  let toast: jasmine.SpyObj<ToastService>;

  function render(data: OrganizationStores) {
    api = jasmine.createSpyObj('SuperadminTenantApiService', [
      'getOrganizationStores',
      'getOrganizationStoreFiscalEntry',
    ]);
    toast = jasmine.createSpyObj('ToastService', ['error']);
    api.getOrganizationStores.and.returnValue(of({ success: true, message: '', data }));
    TestBed.configureTestingModule({
      imports: [TenantStoresComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyStub },
        { provide: SuperadminTenantApiService, useValue: api },
        { provide: TenantContextStore, useValue: { tenantId: () => 10 } },
        { provide: ToastService, useValue: toast },
      ],
    });
    const fixture = TestBed.createComponent(TenantStoresComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('lists name, NIT, subscription and DIAN per type of each store', () => {
    const fixture = render(DATA);
    const rows = fixture.componentInstance.rows();
    expect(api.getOrganizationStores).toHaveBeenCalledWith(10);
    expect(rows.map((r) => r.nit_text)).toEqual(['900123456-7', '—']);
    expect(rows.map((r) => r.subscription_text)).toEqual(['Activa', 'Sin plan']);
    expect(rows[0].dian_text).toBe('Factura: Habilitado (producción) · Doc. soporte: Sin iniciar (pruebas)');
    expect(rows[1].dian_text).toBe('Sin configurar');
    expect(rows[0].cutoff_text).toBe('03/12/2027 10:30');
  });

  it('marks a partner organization «Aliado API», and not the others', () => {
    let fixture = render(DATA);
    expect(fixture.nativeElement.querySelector('[data-testid="tenant-stores-api-partner"]')?.textContent).toContain('Aliado API');
    TestBed.resetTestingModule();
    fixture = render({ ...DATA, organization: { ...DATA.organization, account_type: 'STANDARD', is_api_partner: false } });
    expect(fixture.nativeElement.querySelector('[data-testid="tenant-stores-api-partner"]')).toBeNull();
  });

  it('each store opens its ficha', () => {
    const fixture = render(DATA);
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    fixture.componentInstance.open(DATA.stores[0]);
    expect(router.navigate).toHaveBeenCalledWith(['/super-admin/stores', 5]);
  });

  /**
   * Como Super Admin en el perfil de una organización aliada, quiero una
   * entrada «Configuración fiscal» en cada tienda para abrir la pantalla fiscal
   * existente de esa tienda.
   */
  describe('«Configuración fiscal» of each store', () => {
    const entry = (
      target: OrganizationStoreFiscalEntry['target'],
    ): OrganizationStoreFiscalEntry => ({
      organization: DATA.organization,
      store: { id: 5, name: 'Panadería Sol', is_active: true },
      fiscal_scope: target.scope === 'stores' ? 'STORE' : 'ORGANIZATION',
      target,
    });

    it('is offered as a row action with a system icon', () => {
      const fixture = render(DATA);
      const action = fixture.componentInstance.actions.find((a) => a.label === 'Configuración fiscal');
      expect(action).toBeDefined();
      expect(action?.icon).toBe('file-check');
    });

    it('resolves the store inside THIS organization and opens its fiscal identity screen', () => {
      const fixture = render(DATA);
      api.getOrganizationStoreFiscalEntry.and.returnValue(
        of({ success: true, message: '', data: entry({ scope: 'stores', tenant_id: 5 }) }),
      );
      const router = TestBed.inject(Router);
      spyOn(router, 'navigate').and.resolveTo(true);

      fixture.componentInstance.openFiscal(DATA.stores[0]);

      expect(api.getOrganizationStoreFiscalEntry).toHaveBeenCalledWith(10, 5);
      expect(router.navigate).toHaveBeenCalledWith(['/super-admin', 'stores', 5, 'configuration', 'fiscal']);
    });

    it('opens the organization screen when the organization owns the fiscal identity', () => {
      const fixture = render(DATA);
      api.getOrganizationStoreFiscalEntry.and.returnValue(
        of({ success: true, message: '', data: entry({ scope: 'organizations', tenant_id: 10 }) }),
      );
      const router = TestBed.inject(Router);
      spyOn(router, 'navigate').and.resolveTo(true);

      fixture.componentInstance.openFiscal(DATA.stores[0]);

      expect(router.navigate).toHaveBeenCalledWith(['/super-admin', 'organizations', 10, 'configuration', 'fiscal']);
    });

    it('a store that is not of this organization (404) is not opened and says why', () => {
      const fixture = render(DATA);
      api.getOrganizationStoreFiscalEntry.and.returnValue(
        throwError(() => ({ status: 404, error: { message: 'Store not found in this organization' } })),
      );
      const router = TestBed.inject(Router);
      spyOn(router, 'navigate').and.resolveTo(true);

      fixture.componentInstance.openFiscal(DATA.stores[0]);

      expect(router.navigate).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('Esta tienda no pertenece a la organización.');
    });
  });

  it('dianSummary without configurations', () => {
    expect(dianSummary([])).toBe('Sin configurar');
  });
});
