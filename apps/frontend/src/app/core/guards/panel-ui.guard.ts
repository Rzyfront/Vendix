import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { MenuFilterService, PANEL_UI_NO_ACCESS_ROUTE, PANEL_UI_TERMINAL_ROUTE } from '../services/menu-filter.service';
import { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import { AuthFacade } from '../store/auth/auth.facade';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AccessGateService } from '../services/access-gate.service';
import { IndustryPaywallService } from '../services/industry-paywall.service';
import { StartMenuService } from '../services/start-menu.service';
import { ORG_ADMIN_MENU_ITEMS } from '../../private/layouts/organization-admin/organization-admin-menu-items';

/**
 * F3-R5: Finanzas modules a role does not have in its panel_ui. Typing their
 * URL lands on «No tienes acceso a esta sección» (never on the fiscal setup
 * offer), naming the section.
 */
const FINANZAS_SECTIONS: ReadonlyArray<{ route: string; label: string }> = [
  { route: '/admin/fiscal', label: 'Operación fiscal' },
  { route: '/admin/taxes', label: 'Impuestos de venta' },
  { route: '/admin/invoicing', label: 'Facturación' },
  { route: '/admin/accounting', label: 'Contabilidad' },
  { route: '/admin/cartera', label: 'Cartera' },
  { route: '/admin/payroll', label: 'Nómina' },
];

export function finanzasSectionForUrl(url: string): string | null {
  const path = url.split(/[?#]/)[0];
  return (
    FINANZAS_SECTIONS.find(
      ({ route }) => path === route || path.startsWith(`${route}/`),
    )?.label ?? null
  );
}

/**
 * CanActivate que cierra el bypass de panel_ui en URL directa (A.4 / ADR-4).
 *
 * Corre DESPUÉS de `AuthGuard`. Cuando un usuario con permisos pero con
 * `panel_ui[module]=false` teclea la URL de un módulo, en vez de entrar deja
 * un toast informativo (ERR-10) y lo redirige al primer módulo activo
 * (`firstActiveModuleRoute`), con terminal garantizado.
 *
 * ⚠️ Encuadre: `panel_ui` es UX, NO autorización. Este guard vive en el
 * navegador (Angular). Un actor con el `@Permissions` real —lo único que el
 * backend verifica— sigue pudiendo invocar la API con `panel_ui[x]=false`
 * desde curl/Postman, y eso es esperado y correcto. La defensa de
 * autorización real es A.0 + C.2, no este guard. (vendix-permissions:
 * visibility ⊄ authorization).
 *
 * ⚠️ Terminal: `PANEL_UI_TERMINAL_ROUTE` se deja pasar siempre para que el
 * navegador nunca entre en bucle de redirect; el layout muestra la pantalla
 * de "sin módulos habilitados" cuando el sidebar queda vacío.
 *
 * ⚠️ Owner: el rol `owner` pasa las capas de usuario y tienda sin importar
 * `user_settings.config.panel_ui` (como el filtro, case 7, y
 * `mergePanelUiSoft`). Desde apps-f4 (S4) ya NO salta la industria: en
 * auditoría la compuerta registra y deja pasar; con el flag encendido bloquea.
 *
 * ⚠️ No-access: `PANEL_UI_NO_ACCESS_ROUTE` también se deja pasar siempre;
 * es el terminal del caso "usuario sin módulos activos" (bug C1(2)).
 */
export const panelUiGuard: CanActivateFn = async (
  _route,
  state,
): Promise<boolean> => {
  const authFacade = inject(AuthFacade);
  const menuFilter = inject(MenuFilterService);
  const accessGate = inject(AccessGateService);
  const router = inject(Router);
  const toast = inject(ToastService);
  const industryPaywall = inject(IndustryPaywallService);

  // Compuerta de escape "sin acceso": nunca se bloquea. Sin esto, el
  // `firstActiveModuleRedirectGuard` o el propio `panelUiGuard` caerían en
  // bucle al redirigir.
  if (state.url === PANEL_UI_NO_ACCESS_ROUTE) return true;

  const tree = menuFilter.currentMenuTree();
  const redirect = (): boolean => {
    const target = menuFilter.firstActiveModuleRoute(tree);
    if (target === state.url) return true; // terminal: nada más activo
    router.navigateByUrl(target);
    return false;
  };

  // QUI-1213: una entrada opt-out (`panelUiOptOut`, p. ej. «Configuración»)
  // que el administrador apagó para el usuario, o la tienda para todos, no
  // se abre por enlace directo, ni siquiera el terminal
  // (`/admin/settings/general`). El dueño pasa, como en el resto del guard.
  // Sin bucle: para un no-dueño `firstActiveModuleRoute` nunca devuelve una
  // entrada cerrada (la salta igual que el sidebar) y termina en "sin acceso".
  if (!authFacade.isOwner() && menuFilter.closedByOptOutPanel(state.url, tree)) {
    toast.info(
      'Ese módulo no está disponible para tu usuario. Si crees que deberías tenerlo, pídele a tu administrador que lo active.',
    );
    return redirect();
  }

  // Compuerta de escape del terminal: fuera del caso anterior nunca se
  // bloquea, para que el redirect al terminal no entre en bucle.
  if (state.url === PANEL_UI_TERMINAL_ROUTE) return true;

  // apps-f4: el modo (auditoría / flag encendido) y las industrias vienen del
  // backend. Nunca espera más de 1,5 s; si falla, queda en auditoría.
  await accessGate.ensureLoaded('STORE_ADMIN');

  // Finanzas: F3-R2, a store that owns its fiscal scope opens every fiscal
  // URL in any state (`fiscalStageBlockForUrl` returns null). TEMPORARY until
  // F3b (DT-32): under an ORGANIZATION fiscal scope a stage not yet complete
  // still blocks, for the owner too, as before.
  const fiscalStageBlock = menuFilter.fiscalStageBlockForUrl(state.url);
  if (fiscalStageBlock) {
    toast.info(fiscalStageBlock.detail);
    return redirect();
  }

  // ── Veredicto pre-F4 (lo que se aplica en auditoría) ──────────────────
  // El owner sigue pasando las capas de usuario y tienda en URL, como hoy.
  // La industria ya no lo exime: se evalúa abajo en la compuerta (S4).
  if (!authFacade.isOwner()) {
    // Índice pre-F4: las rutas que F4 añade (`MODULE_GATE_ROUTES`) solo
    // alimentan la auditoría y no bloquean.
    const keys = menuFilter.resolveKeysForRoute(state.url);
    // QUI-1063: una ruta compartida por módulos alternativos
    // (`MODULE_ROUTE_ANY_OF`, p. ej. Solicitudes de pago: reservas de
    // servicios u hotel) abre si una de sus keys pasa industria y panel_ui.
    const openAlternative =
      keys.length > 1 &&
      menuFilter.routeAcceptsAnyKey(state.url) &&
      keys.some((key) => {
        const { blockedBy } = menuFilter.diagnoseModule(
          key,
          tree.length ? tree : undefined,
        );
        return (
          blockedBy !== 'industry' &&
          blockedBy !== 'user_panel_ui' &&
          blockedBy !== 'store_panel_ui'
        );
      });
    // Ruta sin módulo `panel_ui` en el índice vigente → no la bloquea.
    if (keys.length && !openAlternative) {
      // A.2 (ADR-02, ERR-03): la industria también cierra la URL directa.
      // El mensaje es el de ERR-03, no el ERR-10 de panel_ui: el bloqueo es
      // estructural (giro de la tienda), no un toggle pedible al admin.
      const hiddenByIndustry = keys.filter((key) => {
        const diagnosis = menuFilter.diagnoseModule(
          key,
          tree.length ? tree : undefined,
        );
        return diagnosis.blockedBy === 'industry';
      });
      if (hiddenByIndustry.length) {
        toast.info(menuFilter.industryBlockMessage(hiddenByIndustry));
        return redirect();
      }

      const hiddenByPanel = keys.some((key) => {
        const diagnosis = menuFilter.diagnoseModule(
          key,
          tree.length ? tree : undefined,
        );
        return (
          diagnosis.blockedBy === 'user_panel_ui' ||
          diagnosis.blockedBy === 'store_panel_ui'
        );
      });
      if (hiddenByPanel) {
        const section = finanzasSectionForUrl(state.url);
        if (section) {
          router.navigateByUrl(PANEL_UI_NO_ACCESS_ROUTE, { state: { section } });
          return false;
        }
        toast.info(
          'Ese módulo no está disponible para tu usuario. Si crees que deberías tenerlo, pídele a tu administrador que lo active.',
        );
        return redirect();
      }
    }
  }

  // ── Compuerta F4: canSeeKey sobre el índice completo de rutas ─────────
  // Auditoría: registra lo que bloquearía y deja pasar. Flag encendido en la
  // tienda: bloquea por industria, owner incluido.
  const gateKeys = menuFilter.resolveGateKeysForRoute(state.url, 'STORE_ADMIN');
  // Llegar aquí significa que el veredicto pre-F4 deja pasar.
  if (menuFilter.applyAccessGate(gateKeys, true, 'url', state.url)) {
    // P5.7: a Flujos/Documentos child the role cannot use is closed by URL
    // too, after the industry and panel layers (they explain the bigger lock).
    const permissionBlock = menuFilter.administrationPermissionBlockForUrl(state.url);
    if (permissionBlock) {
      toast.info(permissionBlock.detail);
      return redirect();
    }
    return true;
  }
  // QUI-1092: no plan layer here: no plan hides or blocks a module.
  // Industry layer on an always-enforced module (`flows`, `documents`): the
  // industry paywall explains it and, for the owner, links to the settings.
  if (menuFilter.isIndustryLocked(gateKeys)) {
    industryPaywall.show(gateKeys[0]);
    return router.navigated ? false : redirect();
  }
  toast.info(menuFilter.industryBlockMessage(gateKeys));
  return redirect();
};

/**
 * apps-f4 S5: `panelUiGuard` del panel de organización. Desde QUI-1213 cierra
 * las entradas opt-out apagadas para el usuario (`closedByOptOutPanel`). Para
 * el resto, el veredicto previo es "deja pasar": en
 * auditoría solo registra lo que bloquearía la compuerta (usuario, techo
 * `organization_settings.panel_ui.ORG_ADMIN` e industria derivada de las
 * tiendas). Con el flag global encendido bloquea solo por industria.
 */
export const orgPanelUiGuard: CanActivateFn = async (
  _route,
  state,
): Promise<boolean> => {
  const authFacade = inject(AuthFacade);
  const menuFilter = inject(MenuFilterService);
  const accessGate = inject(AccessGateService);
  const router = inject(Router);
  const toast = inject(ToastService);

  // The organization ceiling (`orgPanelUi`) comes with the gate state.
  await accessGate.ensureLoaded('ORG_ADMIN');

  // QUI-1213: the organization entries are opt-out (`panelUiOptOut`). One
  // the admin switched off for the user, or the organization ceiling for
  // everybody, stays closed by direct link too. The owner passes, as in the
  // store guard. `/admin/dashboard` carries no opt-out entry, so no loop.
  if (
    !authFacade.isOwner() &&
    menuFilter.closedByOptOutPanel(state.url, ORG_ADMIN_MENU_ITEMS)
  ) {
    toast.info(
      'Ese módulo no está disponible para tu usuario. Si crees que deberías tenerlo, pídele a tu administrador que lo active.',
    );
    if (state.url !== '/admin/dashboard') router.navigateByUrl('/admin/dashboard');
    return false;
  }

  const keys = menuFilter.resolveGateKeysForRoute(state.url, 'ORG_ADMIN');
  if (menuFilter.applyAccessGate(keys, true, 'url', state.url)) return true;

  toast.info(menuFilter.industryBlockMessage(keys));
  if (state.url !== '/admin/dashboard') router.navigateByUrl('/admin/dashboard');
  return false;
};

/**
 * B.1 / QUI-740: redirige el `path:''` de `store_admin.routes.ts` al primer
 * módulo activo (`firstActiveModuleRoute`). No crea la función — A.4 la posee;
 * esta guard la CONSUME devolviendo un `UrlTree` (redirect, sin navegación
 * imperativa). Siempre devuelve un `UrlTree`, nunca `true`/`false`, así que la
 * ruta a la que se aplica nunca llega a activar su componente. Conserva los
 * query params del aterrizaje.
 *
 * QUI-1395: antes va la pantalla de inicio que eligió la persona, solo si su
 * menú la muestra; esa ruta pasa después por todos sus guards, como cualquiera.
 */
export const firstActiveModuleRedirectGuard: CanActivateFn = async (route) => {
  const router = inject(Router);
  const menuFilter = inject(MenuFilterService);
  const target =
    (await inject(StartMenuService).homeRoute()) ??
    menuFilter.firstActiveModuleRoute(menuFilter.currentMenuTree());
  // Keep the landing's query params: `/admin?mi-perfil=notificaciones` (the old
  // «Mis notificaciones» link) must open «Mi perfil» on the first module.
  return router.createUrlTree([target], { queryParams: route.queryParams });
};

/**
 * R1 (Hotelería): `/admin/hospitality` opens the first daily screen the role
 * can see. Recepción wins, then Limpieza (so the Camarera, whose preset also
 * shows Habitaciones, lands on her task board), then Tarifas. The candidates
 * are explicit because this guard runs before the layout registers its menu
 * tree. Like `firstActiveModuleRedirectGuard`, it always returns a `UrlTree`.
 */
const HOSPITALITY_HOME: MenuItem = {
  label: 'Hotelería',
  icon: '',
  panelUiKey: 'hospitality',
  children: [
    { label: 'Recepción', icon: '', route: '/admin/hospitality/front-desk', panelUiKey: 'hospitality_reservations' },
    { label: 'Limpieza', icon: '', route: '/admin/hospitality/housekeeping', panelUiKey: 'hospitality_rooms' },
    { label: 'Tarifas', icon: '', route: '/admin/hospitality/rates', panelUiKey: 'hospitality_rates' },
  ],
};

export const hospitalityHomeRedirectGuard: CanActivateFn = () => {
  const router = inject(Router);
  const menuFilter = inject(MenuFilterService);
  const target = menuFilter.firstActiveModuleRoute([HOSPITALITY_HOME]);
  // Nothing of Hotelería is visible: fall back to the panel-wide first module.
  const blocked =
    target === PANEL_UI_NO_ACCESS_ROUTE || target === PANEL_UI_TERMINAL_ROUTE;
  return router.createUrlTree([
    blocked
      ? menuFilter.firstActiveModuleRoute(menuFilter.currentMenuTree())
      : target,
  ]);
};
