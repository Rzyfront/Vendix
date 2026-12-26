import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingModule } from '@angular/router/testing';
import {
  firstActiveModuleRedirectGuard,
  orgPanelUiGuard,
  panelUiGuard,
} from './panel-ui.guard';
import { AccessGateService } from '../services/access-gate.service';
import { MenuFilterService } from '../services/menu-filter.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import {
  PANEL_UI_NO_ACCESS_ROUTE,
  PANEL_UI_TERMINAL_ROUTE,
} from '../services/menu-filter.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { IndustryPaywallService } from '../services/industry-paywall.service';
import { StartMenuService } from '../services/start-menu.service';
import {
  legacyMyProfileLinkGuard,
  myProfileMatcher,
} from '../../shared/components/my-profile/my-profile.routes';

const ERR_10 =
  'Ese módulo no está disponible para tu usuario. Si crees que deberías tenerlo, pídele a tu administrador que lo active.';

const hidden = {
  visible: false,
  blockedBy: 'user_panel_ui' as const,
  detail: '',
  fixPath: null,
};
const visible = {
  visible: true,
  blockedBy: null,
  detail: '',
  fixPath: null,
};

describe('panelUiGuard', () => {
  let menuFilter: jasmine.SpyObj<MenuFilterService>;
  let toast: jasmine.SpyObj<ToastService>;
  let authFacade: jasmine.SpyObj<AuthFacade>;
  let accessGate: jasmine.SpyObj<AccessGateService>;
  let industryPaywall: jasmine.SpyObj<IndustryPaywallService>;
  let router: Router;

  beforeEach(() => {
    menuFilter = jasmine.createSpyObj('MenuFilterService', [
      'resolveKeysForRoute',
      'diagnoseModule',
      'currentMenuTree',
      'firstActiveModuleRoute',
      'resolveGateKeysForRoute',
      'applyAccessGate',
      'industryBlockMessage',
      'fiscalStageBlockForUrl',
      'isIndustryLocked',
      'administrationPermissionBlockForUrl',
      'closedByOptOutPanel',
    ]);
    menuFilter.administrationPermissionBlockForUrl.and.returnValue(null);
    menuFilter.closedByOptOutPanel.and.returnValue(false);
    // Por defecto las claves no son de un módulo siempre-compuerta
    // (`flows`, `documents`); el test del paywall de industria lo sobreescribe.
    menuFilter.isIndustryLocked.and.returnValue(false);
    menuFilter.fiscalStageBlockForUrl.and.returnValue(null);
    industryPaywall = jasmine.createSpyObj('IndustryPaywallService', ['show']);
    accessGate = jasmine.createSpyObj('AccessGateService', ['ensureLoaded']);
    accessGate.ensureLoaded.and.resolveTo();
    menuFilter.resolveGateKeysForRoute.and.returnValue([]);
    // Audit mode: the F4 gate never blocks beyond the pre-F4 verdict.
    menuFilter.applyAccessGate.and.callFake((_keys, legacyAllowed) => legacyAllowed);
    menuFilter.industryBlockMessage.and.callFake((keys: string[]) =>
      MenuFilterService.prototype.industryBlockMessage.call(null, keys),
    );
    toast = jasmine.createSpyObj('ToastService', [
      'info',
      'warning',
      'error',
      'success',
    ]);
    authFacade = jasmine.createSpyObj('AuthFacade', ['isOwner']);

    menuFilter.resolveKeysForRoute.and.returnValue([]);
    menuFilter.currentMenuTree.and.returnValue([]);
    menuFilter.firstActiveModuleRoute.and.returnValue('/admin/dashboard');
    menuFilter.diagnoseModule.and.returnValue(visible);
    // Default: el actor NO es owner; los tests que necesitan owner lo sobreescriben.
    authFacade.isOwner.and.returnValue(false);

    TestBed.configureTestingModule({
      imports: [RouterTestingModule],
      providers: [
        { provide: MenuFilterService, useValue: menuFilter },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGate },
        { provide: IndustryPaywallService, useValue: industryPaywall },
      ],
    });

    router = TestBed.inject(Router);
    spyOn(router, 'navigateByUrl').and.resolveTo(true);
  });

  const runGuard = (url: string): Promise<unknown> =>
    TestBed.runInInjectionContext(() =>
      Promise.resolve(panelUiGuard({} as any, { url } as any)),
    );

  it('bloquea un módulo oculto por panel_ui, muestra el toast ERR-10 y redirige al primer activo', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['pos']);
    menuFilter.diagnoseModule.and.returnValue(hidden);

    const result = await runGuard('/admin/pos');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(ERR_10);
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('permite un módulo visible (no toca el toast ni navega)', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['pos']);
    menuFilter.diagnoseModule.and.returnValue(visible);

    const result = await runGuard('/admin/pos');

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('no bloquea una ruta sin módulo panel_ui gobernante', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue([]);

    const result = await runGuard('/admin');

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
  });

  describe('QUI-1213: entradas opt-out apagadas (p. ej. «Configuración»)', () => {
    it('bloquea por enlace directo a un no-dueño, muestra ERR-10 y redirige al primer activo', async () => {
      menuFilter.closedByOptOutPanel.and.returnValue(true);

      const result = await runGuard('/admin/settings/users');

      expect(result).toBeFalse();
      expect(menuFilter.closedByOptOutPanel).toHaveBeenCalledWith('/admin/settings/users', []);
      expect(toast.info).toHaveBeenCalledWith(ERR_10);
      expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
    });

    it('cierra también el terminal (/admin/settings/general) para un no-dueño', async () => {
      menuFilter.closedByOptOutPanel.and.returnValue(true);
      menuFilter.firstActiveModuleRoute.and.returnValue(PANEL_UI_NO_ACCESS_ROUTE);

      const result = await runGuard(PANEL_UI_TERMINAL_ROUTE);

      expect(result).toBeFalse();
      expect(toast.info).toHaveBeenCalledWith(ERR_10);
      expect(router.navigateByUrl).toHaveBeenCalledWith(PANEL_UI_NO_ACCESS_ROUTE);
    });

    it('el dueño pasa siempre, terminal incluido', async () => {
      authFacade.isOwner.and.returnValue(true);
      menuFilter.closedByOptOutPanel.and.returnValue(true);

      expect(await runGuard(PANEL_UI_TERMINAL_ROUTE)).toBeTrue();
      expect(await runGuard('/admin/settings/users')).toBeTrue();
      expect(toast.info).not.toHaveBeenCalled();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('una entrada permitida sigue abriendo', async () => {
      menuFilter.closedByOptOutPanel.and.returnValue(false);

      expect(await runGuard('/admin/settings/users')).toBeTrue();
      expect(toast.info).not.toHaveBeenCalled();
    });
  });

  it('deja pasar la ruta terminal para no entrar en bucle de redirect', async () => {
    const result = await runGuard(PANEL_UI_TERMINAL_ROUTE);

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('deja pasar la ruta "no-access" para no entrar en bucle de redirect (C.1(2))', async () => {
    const result = await runGuard(PANEL_UI_NO_ACCESS_ROUTE);

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('owner pasa siempre aunque el módulo esté bloqueado por user_panel_ui (C.1(2))', async () => {
    authFacade.isOwner.and.returnValue(true);
    menuFilter.resolveKeysForRoute.and.returnValue(['pos']);
    menuFilter.diagnoseModule.and.returnValue(hidden);

    const result = await runGuard('/admin/pos');

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('respeta el apagado a nivel tienda (store_panel_ui) igual que el del usuario', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['pos']);
    menuFilter.diagnoseModule.and.returnValue({
      visible: false,
      blockedBy: 'store_panel_ui' as const,
      detail: '',
      fixPath: null,
    });

    const result = await runGuard('/admin/pos');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(ERR_10);
    expect(router.navigateByUrl).toHaveBeenCalled();
  });

  it('no bloquea un bloqueo NO de panel_ui (p. ej. fiscal_scope lo maneja otro guard)', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['accounting']);
    menuFilter.diagnoseModule.and.returnValue({
      visible: false,
      blockedBy: 'fiscal_scope' as const,
      detail: '',
      fixPath: null,
    });

    const result = await runGuard('/admin/accounting');

    expect(result).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
  });

  // F3-R2: en la tienda STORE `fiscalStageBlockForUrl` devuelve null siempre
  // (lo prueba store-admin-menu-items.spec con el filtro real). El bloqueo
  // queda solo para la tienda bajo alcance fiscal ORGANIZATION, temporal
  // hasta F3b (DT-32).
  it('Finanzas (tienda bajo ORGANIZATION, temporal F3b): bloquea la URL de una etapa fiscal sin completar, también al owner', async () => {
    authFacade.isOwner.and.returnValue(true);
    const detail =
      'Esta sección aparece cuando completes la etapa «Impuestos de venta» de la configuración fiscal.';
    menuFilter.fiscalStageBlockForUrl.and.returnValue({
      visible: false,
      blockedBy: 'fiscal_area',
      detail,
      fixPath: '/admin/fiscal/wizard',
    });

    const result = await runGuard('/admin/taxes');

    expect(menuFilter.fiscalStageBlockForUrl).toHaveBeenCalledWith('/admin/taxes');
    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(detail);
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('Finanzas: deja pasar la URL fiscal cuando no hay bloqueo de etapa (tienda STORE en cualquier estado)', async () => {
    authFacade.isOwner.and.returnValue(true);

    for (const url of ['/admin/taxes', '/admin/fiscal', '/admin/accounting', '/admin/payroll', '/admin/invoicing/resolutions']) {
      expect(await runGuard(url)).withContext(url).toBeTrue();
    }
    expect(toast.info).not.toHaveBeenCalled();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('F3-R5: un rol sin el módulo fiscal en su panel llega a «No tienes acceso a esta sección», no a la oferta', async () => {
    authFacade.isOwner.and.returnValue(false);
    menuFilter.resolveKeysForRoute.and.returnValue(['accounting']);
    menuFilter.diagnoseModule.and.returnValue(hidden);

    const result = await runGuard('/admin/accounting/journal-entries');

    expect(result).toBeFalse();
    expect(router.navigateByUrl).toHaveBeenCalledWith(PANEL_UI_NO_ACCESS_ROUTE, {
      state: { section: 'Contabilidad' },
    });
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('bloquea por industria (A.2) con el mensaje ERR-03 y redirige', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['orders_contracts']);
    menuFilter.diagnoseModule.and.returnValue({
      visible: false,
      blockedBy: 'industry' as const,
      detail: '',
      fixPath: null,
    });

    const result = await runGuard('/admin/orders/contracts');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(
      'No disponible en tu industria. Este módulo aplica solo a tiendas de construcción.',
    );
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });
  // ── apps-f4 S4: compuerta canSeeKey en la URL ─────────────────────────

  it('S4: el owner ya no salta la industria; en auditoría la compuerta registra y deja pasar', async () => {
    authFacade.isOwner.and.returnValue(true);
    menuFilter.resolveGateKeysForRoute.and.returnValue([
      'restaurant_ops',
      'restaurant_ops_recipes',
    ]);

    const result = await runGuard('/admin/restaurant-ops/recipes');

    expect(result).toBeTrue();
    expect(accessGate.ensureLoaded).toHaveBeenCalledWith('STORE_ADMIN');
    expect(menuFilter.applyAccessGate).toHaveBeenCalledWith(
      ['restaurant_ops', 'restaurant_ops_recipes'],
      true,
      'url',
      '/admin/restaurant-ops/recipes',
    );
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('S4: un admin retail que pega recetas sigue entrando en auditoría (ruta antes sin guard por industria)', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['restaurant_ops_recipes']);
    menuFilter.diagnoseModule.and.returnValue(visible);
    menuFilter.resolveGateKeysForRoute.and.returnValue(['restaurant_ops_recipes']);

    const result = await runGuard('/admin/restaurant-ops/recipes');

    expect(result).toBeTrue();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('S4: con el flag encendido la compuerta bloquea, avisa la industria real y redirige', async () => {
    menuFilter.resolveGateKeysForRoute.and.returnValue(['restaurant_ops_recipes']);
    menuFilter.applyAccessGate.and.returnValue(false);

    const result = await runGuard('/admin/restaurant-ops/recipes');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(
      'No disponible en tu industria. Este módulo aplica solo a tiendas de restaurante.',
    );
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('S6: un módulo siempre-compuerta cerrado por industria abre el paywall, sin toast', async () => {
    menuFilter.resolveGateKeysForRoute.and.returnValue(['flows']);
    menuFilter.applyAccessGate.and.returnValue(false);
    menuFilter.isIndustryLocked.and.returnValue(true);

    const result = await runGuard('/admin/workflows');

    expect(result).toBeFalse();
    expect(industryPaywall.show).toHaveBeenCalledWith('flows');
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('P5.7: un hijo de Flujos sin el permiso del rol avisa y redirige al primer módulo activo', async () => {
    menuFilter.resolveGateKeysForRoute.and.returnValue(['flows_connectors', 'flows']);
    menuFilter.applyAccessGate.and.returnValue(true);
    menuFilter.administrationPermissionBlockForUrl.and.returnValue({
      visible: false,
      blockedBy: 'permission',
      detail: 'Tu usuario no tiene el permiso que esta sección requiere.',
      fixPath: null,
    });

    const result = await runGuard('/admin/workflows/connectors');

    expect(result).toBeFalse();
    expect(menuFilter.administrationPermissionBlockForUrl).toHaveBeenCalledWith('/admin/workflows/connectors');
    expect(toast.info).toHaveBeenCalledWith('Tu usuario no tiene el permiso que esta sección requiere.');
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('P5.7: la industria gana al permiso (paywall de industria, sin aviso de permiso)', async () => {
    menuFilter.resolveGateKeysForRoute.and.returnValue(['flows_connectors', 'flows']);
    menuFilter.applyAccessGate.and.returnValue(false);
    menuFilter.isIndustryLocked.and.returnValue(true);

    await runGuard('/admin/workflows/connectors');

    expect(industryPaywall.show).toHaveBeenCalledWith('flows_connectors');
    expect(menuFilter.administrationPermissionBlockForUrl).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('QUI-1092: sin capa de plan, un módulo que solo el plan cerraba entra (la compuerta deja pasar)', async () => {
    menuFilter.resolveGateKeysForRoute.and.returnValue(['invoicing']);
    menuFilter.applyAccessGate.and.returnValue(true);

    await expectAsync(runGuard('/admin/invoicing')).toBeResolvedTo(true);
    expect(industryPaywall.show).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('S4: un bloqueo pre-F4 no pasa por la compuerta (no la amplía)', async () => {
    menuFilter.resolveKeysForRoute.and.returnValue(['pos']);
    menuFilter.diagnoseModule.and.returnValue(hidden);

    await runGuard('/admin/pos');

    expect(menuFilter.applyAccessGate).not.toHaveBeenCalled();
  });
});


describe('orgPanelUiGuard (apps-f4 S5)', () => {
  let orgOwner: boolean;
  let menuFilter: jasmine.SpyObj<MenuFilterService>;
  let accessGate: jasmine.SpyObj<AccessGateService>;
  let toast: jasmine.SpyObj<ToastService>;
  let router: Router;

  beforeEach(() => {
    menuFilter = jasmine.createSpyObj('MenuFilterService', [
      'resolveGateKeysForRoute',
      'applyAccessGate',
      'industryBlockMessage',
      'closedByOptOutPanel',
    ]);
    menuFilter.closedByOptOutPanel.and.returnValue(false);
    orgOwner = false;
    accessGate = jasmine.createSpyObj('AccessGateService', ['ensureLoaded']);
    toast = jasmine.createSpyObj('ToastService', ['info']);
    accessGate.ensureLoaded.and.resolveTo();
    menuFilter.resolveGateKeysForRoute.and.returnValue(['stores']);
    menuFilter.industryBlockMessage.and.returnValue('No disponible en tu industria.');
    TestBed.configureTestingModule({
      imports: [RouterTestingModule],
      providers: [
        { provide: MenuFilterService, useValue: menuFilter },
        { provide: AccessGateService, useValue: accessGate },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { isOwner: () => orgOwner } },
      ],
    });
    router = TestBed.inject(Router);
    spyOn(router, 'navigateByUrl').and.resolveTo(true);
  });

  const run = (url: string): Promise<unknown> =>
    TestBed.runInInjectionContext(() =>
      Promise.resolve(orgPanelUiGuard({} as any, { url } as any)),
    );

  it('consulta la compuerta con el índice ORG y, en auditoría, deja pasar', async () => {
    menuFilter.applyAccessGate.and.returnValue(true);

    const result = await run('/admin/stores');

    expect(result).toBeTrue();
    expect(accessGate.ensureLoaded).toHaveBeenCalledWith('ORG_ADMIN');
    expect(menuFilter.resolveGateKeysForRoute).toHaveBeenCalledWith('/admin/stores', 'ORG_ADMIN');
    expect(menuFilter.applyAccessGate).toHaveBeenCalledWith(['stores'], true, 'url', '/admin/stores');
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('con el flag global encendido bloquea y vuelve al dashboard', async () => {
    menuFilter.applyAccessGate.and.returnValue(false);

    const result = await run('/admin/stores');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalled();
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('QUI-1213: una entrada opt-out apagada al usuario no abre por enlace y vuelve al dashboard', async () => {
    menuFilter.applyAccessGate.and.returnValue(true);
    menuFilter.closedByOptOutPanel.and.returnValue(true);

    const result = await run('/admin/accounting');

    expect(result).toBeFalse();
    expect(menuFilter.closedByOptOutPanel).toHaveBeenCalledWith('/admin/accounting', jasmine.any(Array));
    expect(toast.info).toHaveBeenCalledWith(ERR_10);
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('QUI-1213: el dueño de la organización pasa aunque la entrada esté apagada', async () => {
    orgOwner = true;
    menuFilter.applyAccessGate.and.returnValue(true);
    menuFilter.closedByOptOutPanel.and.returnValue(true);

    expect(await run('/admin/accounting')).toBeTrue();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('QUI-1092: la organización bloqueada solo recibe el aviso de industria, nunca uno de plan', async () => {
    menuFilter.applyAccessGate.and.returnValue(false);

    const result = await run('/admin/invoicing');

    expect(result).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith('No disponible en tu industria.');
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard');
  });
});

describe('firstActiveModuleRedirectGuard (B.1)', () => {
  let menuFilter: jasmine.SpyObj<MenuFilterService>;
  let router: Router;
  let home: string | null;

  beforeEach(() => {
    home = null;
    menuFilter = jasmine.createSpyObj('MenuFilterService', ['currentMenuTree', 'firstActiveModuleRoute']);
    menuFilter.currentMenuTree.and.returnValue([]);
    menuFilter.firstActiveModuleRoute.and.returnValue('/admin/pos');

    TestBed.configureTestingModule({
      imports: [RouterTestingModule],
      providers: [
        { provide: MenuFilterService, useValue: menuFilter },
        { provide: StartMenuService, useValue: { homeRoute: async () => home } },
      ],
    });

    router = TestBed.inject(Router);
  });

  it('QUI-1395: abre la pantalla de inicio que eligió la persona', async () => {
    home = '/admin/orders/sales';
    const result = await TestBed.runInInjectionContext(() =>
      firstActiveModuleRedirectGuard({} as any, { url: '/admin' } as any),
    );

    expect(router.serializeUrl(result as any)).toBe('/admin/orders/sales');
    expect(menuFilter.firstActiveModuleRoute).not.toHaveBeenCalled();
  });

  it('devuelve un UrlTree al primer módulo activo', async () => {
    const result = await TestBed.runInInjectionContext(() =>
      firstActiveModuleRedirectGuard({} as any, { url: '/admin' } as any),
    );

    expect(router.serializeUrl(result as any)).toBe('/admin/pos');
  });

  it('conserva los query params del aterrizaje', async () => {
    const result = await TestBed.runInInjectionContext(() =>
      firstActiveModuleRedirectGuard(
        { queryParams: { origen: 'correo' } } as any,
        { url: '/admin?origen=correo' } as any,
      ),
    );

    expect(router.serializeUrl(result as any)).toBe(
      '/admin/pos?origen=correo',
    );
  });

  it('un enlace viejo a Mi perfil abre su sección aunque haya pantalla de inicio (QUI-1394)', async () => {
    @Component({ template: '' })
    class ScreenStub {}

    home = '/admin/orders/sales';
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: MenuFilterService, useValue: menuFilter },
        { provide: StartMenuService, useValue: { homeRoute: async () => home } },
        provideRouter([
          {
            // Como `store_admin.routes.ts`: el enlace viejo se atiende en la raíz del panel.
            path: 'admin',
            canActivateChild: [legacyMyProfileLinkGuard],
            children: [
              { path: '', pathMatch: 'full', canActivate: [firstActiveModuleRedirectGuard], component: ScreenStub },
              { matcher: myProfileMatcher, component: ScreenStub },
              { path: '**', component: ScreenStub },
            ],
          },
        ]),
      ],
    });
    router = TestBed.inject(Router);

    await router.navigateByUrl('/admin');
    expect(router.url).toBe('/admin/orders/sales');

    await router.navigateByUrl('/admin?mi-perfil=notificaciones');
    expect(router.url).toBe('/admin/mi-perfil/notificaciones');
    await router.navigateByUrl('/admin?mi-perfil=preferencias');
    expect(router.url).toBe('/admin/mi-perfil/apariencia');
  });
});
