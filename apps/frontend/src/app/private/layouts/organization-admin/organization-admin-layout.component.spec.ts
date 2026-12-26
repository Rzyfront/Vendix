import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { of, Subject } from 'rxjs';
import type { Action } from '@ngrx/store';
import {
  ADMIN_LAYOUT_CONFIG_KEY,
  OrganizationAdminLayoutComponent,
} from './organization-admin-layout.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../modules/organization/stores/services/organization-stores.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { DialogService } from '../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { ConfigFacade } from '../../../core/store/config';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { API_PARTNER_LAYOUT } from '../../modules/api-partner/api-partner-layout.config';
import { PanelHistoryService } from '../../../shared/services/panel-history.service';
import { UserUiService } from '../../../shared/services/user-ui.service';
import type { StoreListItem } from '../../modules/organization/stores/interfaces/store.interface';
import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import * as AuthActions from '../../../core/store/auth/auth.actions';

/**
 * S18 — the organization layout takes its menu from the route `data`; without
 * it, it is the organization panel exactly as before.
 */
describe('OrganizationAdminLayoutComponent', () => {
  const ORG_STORES = [{ id: 7, name: 'Tienda Norte', slug: 'tienda-norte' }];
  let menuFilter: { filterMenuItems: jasmine.Spy };
  let stores: { getAllStores: jasmine.Spy };
  let actions$: Subject<Action>;
  let environmentSwitch: { performEnvironmentSwitch: jasmine.Spy };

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
    actions$ = new Subject<Action>();
    environmentSwitch = {
      performEnvironmentSwitch: jasmine
        .createSpy('performEnvironmentSwitch')
        .and.resolveTo(true),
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
            userId: () => 1,
            userOrganization: () => ({ id: 1 }),
            userStore: () => null,
          },
        },
        { provide: OrganizationStoresService, useValue: stores },
        { provide: ReadingPreferencesService, useValue: { applyWhile: () => undefined } },
        { provide: EnvironmentSwitchService, useValue: environmentSwitch },
        {
          provide: DialogService,
          useValue: { confirm: () => Promise.resolve(true) },
        },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined },
        },
        provideMockActions(() => actions$),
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

  it('DT-16 (S5): the org layout mounts the module plan paywall next to the fiscal gate', () => {
    const annotations = (OrganizationAdminLayoutComponent as unknown as {
      __annotations__?: Array<{ template?: string; imports?: unknown[] }>;
    }).__annotations__ ?? [];
    const template = annotations.map((a) => a.template ?? '').join('');
    expect(template).toContain('<app-plan-paywall-outlet />');
    expect(template).toContain('<app-fiscal-gate-outlet />');
  });

  it('F6: the org menu has one «Fiscal» group with its seven children', () => {
    const component = create(null);
    const items = menuFilter.filterMenuItems.calls.mostRecent().args[0] as MenuItem[];
    const fiscal = items.filter((item) => item.label === 'Fiscal');
    expect(fiscal.length).toBe(1);
    expect(fiscal[0].children?.map((child) => child.label)).toEqual([
      'Operación fiscal',
      'Facturación',
      'Impuestos de venta',
      'Contabilidad',
      'Cartera',
      'Nómina',
      'Asistente fiscal',
    ]);
    expect(component).toBeTruthy();
  });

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
      'Configurar DIAN',
      'Llaves',
      'Documentos',
      'Cuenta',
    ]);
    expect(items.map((i) => i.route)).toEqual([
      '/admin/merchants',
      '/admin/fiscal',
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

  it('Organización y Aliado llevan caminos distintos para «Atrás» (QUI-1374)', () => {
    const attach = spyOn(PanelHistoryService.prototype, 'attach');
    create(null);
    TestBed.resetTestingModule();
    create({ [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT });
    expect(attach.calls.allArgs().map(([environment]) => environment)).toEqual(['organization', 'api-partner']);
  });

  it('the partner menu has no AI entry (plan API sin IA)', () => {
    const layout = create({ [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT });
    const text = JSON.stringify(layout.filteredMenuItems()).toLowerCase();
    expect(text).not.toMatch(/\bvex|vexi|\bia\b|inteligencia artificial|ai-/);
  });

  /**
   * QUI-1003 — el submenú «Tiendas» cambia de entorno por slug. Tras editar el
   * slug en Organización → Tiendas, entrar a esa tienda debe usar el nuevo sin
   * recargar (el backend busca la tienda por slug).
   */
  it('tras editar el slug de una tienda, el submenú Tiendas entra con el slug nuevo', async () => {
    const layout = create(null);

    actions$.next(
      AuthActions.updateStoreSlug({ slug: 'norte-centro', store_id: 7 }),
    );

    const tiendas = layout.filteredMenuItems().find((i) => i.label === 'Tiendas');
    const norte = tiendas?.children?.find((c) => c.label === 'Tienda Norte');
    expect(norte).toBeDefined();
    // La acción del menú devuelve la promesa del cambio de entorno.
    await (norte!.action!(norte!) as unknown as Promise<void>);

    expect(environmentSwitch.performEnvironmentSwitch).toHaveBeenCalledWith(
      'STORE_ADMIN',
      'norte-centro',
    );
  });

  it('entrar a una tienda con cambios sin guardar en «Mi perfil» respeta «Seguir editando»', async () => {
    const layout = create(null);
    const canLeave = spyOn(TestBed.inject(UserUiService), 'canLeave').and.resolveTo(false);
    const store = { id: 7, name: 'Tienda Norte', slug: 'tienda-norte' } as StoreListItem;
    await layout.switchToStoreEnvironment(store);
    expect(environmentSwitch.performEnvironmentSwitch).not.toHaveBeenCalled();
    canLeave.and.resolveTo(true);
    await layout.switchToStoreEnvironment(store);
    expect(environmentSwitch.performEnvironmentSwitch).toHaveBeenCalledTimes(1);
  });

  it('el slug de otra tienda no cambia las tiendas del submenú', () => {
    const layout = create(null);

    actions$.next(AuthActions.updateStoreSlug({ slug: 'otra', store_id: 42 }));

    expect(layout.stores().map((s) => s.slug)).toEqual(['tienda-norte']);
  });

  it('on the main Vendix domain the sidebar uses the lightweight 128px logo (QUI-963)', () => {
    expect(create(null, true).logoUrl()).toBe('vlogo-128.png');

    TestBed.resetTestingModule();
    expect(create(null).logoUrl()).toBeNull();
  });
});
