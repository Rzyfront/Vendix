import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import {
  ADMIN_LAYOUT_CONFIG_KEY,
  OrganizationAdminLayoutComponent,
} from './organization-admin-layout.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../modules/organization/stores/services/organization-stores.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { DialogService } from '../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { ConfigFacade } from '../../../core/store/config';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { API_PARTNER_LAYOUT } from '../../modules/api-partner/api-partner-layout.config';
import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';

/**
 * S18 — the organization layout takes its menu from the route `data`; without
 * it, it is the organization panel exactly as before.
 */
describe('OrganizationAdminLayoutComponent', () => {
  const ORG_STORES = [{ id: 7, name: 'Tienda Norte', slug: 'tienda-norte' }];
  let menuFilter: { filterMenuItems: jasmine.Spy };
  let stores: { getAllStores: jasmine.Spy };

  function create(
    routeData: Record<string, unknown> | null,
    isMainVendixDomain = false,
  ) {
    menuFilter = {
      // The org menu goes through the panel_ui filter; it echoes it here.
      filterMenuItems: jasmine
        .createSpy('filterMenuItems')
        .and.callFake((items: MenuItem[]) => of(items)),
    };
    stores = {
      getAllStores: jasmine.createSpy('getAllStores').and.returnValue(of(ORG_STORES)),
    };

    TestBed.configureTestingModule({
      imports: [OrganizationAdminLayoutComponent],
      providers: [
        {
          provide: AuthFacade,
          useValue: {
            userOrganizationName$: of('Aliado SAS'),
            userOrganizationSlug$: of('aliado-sas'),
            organizationPublicLinkHostname$: of(null),
            userOrganization$: of({ logo_url: null }),
          },
        },
        { provide: OrganizationStoresService, useValue: stores },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: MenuFilterService, useValue: menuFilter },
        {
          provide: ConfigFacade,
          useValue: {
            getCurrentConfig: () =>
              isMainVendixDomain ? { domainConfig: { isMainVendixDomain } } : null,
          },
        },
        {
          provide: PlanIntentRedirectService,
          useValue: { openAfterOnboarding: () => Promise.resolve('none') },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: routeData ?? {} } },
        },
      ],
    });
    // Only the menu logic is under test: no sidebar/header rendering.
    TestBed.overrideComponent(OrganizationAdminLayoutComponent, {
      set: { imports: [], template: '' },
    });
    return TestBed.createComponent(OrganizationAdminLayoutComponent).componentInstance;
  }

  afterEach(() =>
    document.documentElement.classList.remove('vx-admin-shell-lock'),
  );

  it('without route data it keeps today org menu, title and stores', () => {
    const layout = create(null);
    const labels = layout.filteredMenuItems().map((i) => i.label);

    expect(menuFilter.filterMenuItems).toHaveBeenCalledTimes(1);
    expect(stores.getAllStores).toHaveBeenCalledTimes(1);
    expect(layout.sidebarTitle()).toBe('Aliado SAS');
    expect(labels).toContain('Panel Principal');
    expect(labels).toContain('Tiendas');
    expect(labels).toContain('Fiscal');
    expect(labels).toContain('Configuración');
    const tiendas = layout.filteredMenuItems().find((i) => i.label === 'Tiendas');
    expect(tiendas?.children?.map((c) => c.label)).toContain('Tienda Norte');
  });

  it('with route data it shows only the partner menu, without stores', () => {
    const layout = create({ [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT });
    const items = layout.filteredMenuItems();

    expect(items.map((i) => i.label)).toEqual([
      'Comercios',
      'Llaves',
      'Documentos',
      'Cuenta',
    ]);
    expect(items.map((i) => i.route)).toEqual([
      '/admin/merchants',
      '/admin/keys',
      '/admin/documents',
      '/admin/account',
    ]);
    expect(layout.sidebarTitle()).toBe('Vendix Factura API');
    expect(menuFilter.filterMenuItems).not.toHaveBeenCalled();
    expect(stores.getAllStores).not.toHaveBeenCalled();
  });

  it('the org panel keeps its subtitle and public link; the partner app has neither', () => {
    const org = create(null);
    expect(org.sidebarSubtitle()).toBe('Administrador de Organización');
    expect(org.showPublicLink()).toBeTrue();

    TestBed.resetTestingModule();
    const partner = create({ [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT });
    expect(partner.sidebarSubtitle()).toBeNull();
    expect(partner.showPublicLink()).toBeFalse();
  });

  it('the partner menu has no AI entry (plan API sin IA)', () => {
    const layout = create({ [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT });
    const text = JSON.stringify(layout.filteredMenuItems()).toLowerCase();
    expect(text).not.toMatch(/\bvex|vexi|\bia\b|inteligencia artificial|ai-/);
  });

  it('on the main Vendix domain the sidebar uses the lightweight 128px logo (QUI-963)', () => {
    expect(create(null, true).logoUrl()).toBe('vlogo-128.png');

    TestBed.resetTestingModule();
    expect(create(null).logoUrl()).toBeNull();
  });
});
