import { CdkScrollable } from '@angular/cdk/scrolling';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ViewChild,
  inject,
  signal,
  computed,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterModule } from '@angular/router';
import {
  SidebarComponent,
  MenuItem,
} from '../../../shared/components/sidebar/sidebar.component';
import { HeaderComponent } from '../../../shared/components/header/header.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { MenuCompactService } from '../../../core/services/menu-compact.service';
// S1.2 — SubscriptionBannerComponent removed from ORG_ADMIN. The banner is
// store-scoped only; org-level renders would either flash stale data or show
// the wrong tienda's status.
import { PaywallOutletComponent } from '../../../shared/components/ai-paywall-modal/paywall-outlet.component';
import { FiscalGateOutletComponent } from '../../../core/components/fiscal-gate-outlet.component';
import { FiscalObligationBannerComponent } from '../../../shared/components/fiscal-obligation-banner/fiscal-obligation-banner.component';
import { MenuFilterService } from '../../../core/services/menu-filter.service';

import { map } from 'rxjs/operators';
import { toSignal } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import * as AuthActions from '../../../core/store/auth/auth.actions';

import { ConfigFacade } from '../../../core/store/config';

// Store related imports
import { OrganizationStoresService } from '../../../private/modules/organization/stores/services/organization-stores.service';
import {
  StoreListItem,
  StoreType,
} from '../../../private/modules/organization/stores/interfaces/store.interface';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { DialogService } from '../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { PullToRefreshDirective } from '../../../shared/directives/pull-to-refresh.directive';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { ORG_ADMIN_MENU_ITEMS } from './organization-admin-menu-items';
import { PlanPaywallOutletComponent } from '../../../core/components/plan-paywall-outlet.component';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { UserUiService } from '../../../shared/services/user-ui.service';
import { PanelHistoryService } from '../../../shared/services/panel-history.service';

/**
 * Optional shell config passed through the route `data` under
 * {@link ADMIN_LAYOUT_CONFIG_KEY}. Lets another app reuse this layout with its
 * own menu (the partner app of Vendix Factura API, S18). Without it the layout
 * is exactly the organization panel: same menu, panel_ui filter and stores.
 */
export interface AdminLayoutConfig {
  /** Fixed menu: rendered as-is, without the org panel_ui filter or stores. */
  menuItems: MenuItem[];
  /** Sidebar heading (the app name) instead of the organization name. */
  title: string;
  /** Sidebar subtitle; omitted = none (the org panel uses its own). */
  subtitle?: string;
  /** Link to the organization public page; omitted = hidden. */
  showPublicLink?: boolean;
}

export const ADMIN_LAYOUT_CONFIG_KEY = 'adminLayout';

export { ORG_FISCAL_MENU_CHILDREN } from './organization-admin-menu-items';

@Component({
  selector: 'app-organization-admin-layout',
  standalone: true,
  imports: [
    CdkScrollable,
    RouterModule,
    SidebarComponent,
    HeaderComponent,
    PaywallOutletComponent,
    FiscalGateOutletComponent,
    PlanPaywallOutletComponent,
    FiscalObligationBannerComponent,
    PullToRefreshDirective,
  ],
  template: `
    <div class="admin-layout-shell flex">
      <!-- Sidebar -->
      <app-sidebar
        #sidebarRef
        [menuItems]="filteredMenuItems()"
        [title]="sidebarTitle()"
        [logoUrl]="logoUrl()"
        [attr.subtitle]="sidebarSubtitle()"
        [vlink]="organizationSlug() || 'slug'"
        [showVlink]="showPublicLink()"
        [domainHostname]="organizationDomainHostname()"
        [collapsed]="sidebarCollapsed()"
        (expandSidebar)="menuCompact.expandForNow()"
        (itemChosen)="menuCompact.restore()"
      >
      </app-sidebar>

      <!-- Main Content -->
      <div
        class="main-content flex-1 flex flex-col h-screen overflow-hidden transition-all duration-300 ease-in-out"
        [class.margin-desktop]="!sidebarRef?.isMobile()"
        [style.margin-left]="
          !sidebarRef?.isMobile()
            ? sidebarCollapsed()
              ? '3.5rem'
              : '12.5rem'
            : '0'
        "
        [style.--sidebar-width-current]="
          sidebarCollapsed() ? '3.5rem' : '12.5rem'
        "
      >
        <!-- Header (Fixed) -->
        <app-header (toggleSidebar)="toggleSidebar()"> </app-header>

        <!-- S1.2 — No subscription banner here: banner is store-scoped. -->
        <app-fiscal-obligation-banner />

        <!-- Page Content (Scrollable) -->
        <main
          appPullToRefresh
          cdkScrollable
          (pullRefresh)="reloadPage()"
          class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-1 md:px-4 transition-all duration-300 ease-in-out"
          style="background-color: var(--background);"
        >
          <div class="w-full">
            <router-outlet></router-outlet>
          </div>
        </main>
      </div>
    </div>

    <!-- Subscription paywall (driven by interceptor + access service) -->
    <app-paywall-outlet />

    <!-- F4 — Gate "no responsable de IVA" (driven by interceptor + form gate) -->
    <app-fiscal-gate-outlet />

    <!-- DT-16 (S5): module plan paywall, also in the organization panel -->
    <app-plan-paywall-outlet />

  `,
  styleUrls: ['./organization-admin-layout.component.scss'],
})
export class OrganizationAdminLayoutComponent {
  @ViewChild('sidebarRef') sidebarRef!: SidebarComponent;

  private readonly authFacade = inject(AuthFacade);
  private readonly storesService = inject(OrganizationStoresService);
  private readonly environmentSwitchService = inject(EnvironmentSwitchService);
  private readonly dialogService = inject(DialogService);
  private readonly userUi = inject(UserUiService);
  private readonly toastService = inject(ToastService);
  private readonly menuFilterService = inject(MenuFilterService);
  private readonly configFacade = inject(ConfigFacade);

  /** Shell config from the route `data`; null = organization panel as today. */
  private readonly layoutConfig: AdminLayoutConfig | null =
    (inject(ActivatedRoute, { optional: true })?.snapshot?.data?.[
      ADMIN_LAYOUT_CONFIG_KEY
    ] as AdminLayoutConfig | undefined) ?? null;

  // --- Signals from facade observables ---
  readonly organizationName = toSignal(this.authFacade.userOrganizationName$, {
    initialValue: null as string | null,
  });
  readonly organizationSlug = toSignal(this.authFacade.userOrganizationSlug$, {
    initialValue: null as string | null,
  });
  readonly organizationDomainHostname = toSignal(
    this.authFacade.organizationPublicLinkHostname$,
    { initialValue: null as string | null },
  );
  readonly logoUrl = toSignal(
    this.authFacade.userOrganization$.pipe(
      map((org) => {
        const domainConfig = this.configFacade.getCurrentConfig()?.domainConfig;
        if (domainConfig?.isMainVendixDomain) return 'vlogo-128.png';
        return org?.logo_url || null;
      }),
    ),
    { initialValue: null as string | null },
  );

  readonly sidebarTitle = computed(
    () =>
      this.layoutConfig?.title ?? (this.organizationName() || 'Cargando...'),
  );

  /** Organization panel as today; a `data` shell decides both. */
  readonly sidebarSubtitle = computed(() =>
    this.layoutConfig
      ? (this.layoutConfig.subtitle ?? null)
      : 'Administrador de Organización',
  );
  readonly showPublicLink = computed(() =>
    this.layoutConfig ? this.layoutConfig.showPublicLink === true : true,
  );

  // --- Local state signals ---
  /** QUI-1395: amplio o compacto, recordado en este equipo. */
  protected readonly menuCompact = inject(MenuCompactService);
  readonly sidebarCollapsed = this.menuCompact.collapsed;
  readonly stores = signal<StoreListItem[]>([]);
  readonly isLoadingStores = signal(false);

  // --- ALL possible menu items (constant) ---
  private readonly allMenuItems: MenuItem[] = ORG_ADMIN_MENU_ITEMS;

  // --- Reactive filtered menu (base, without stores) ---
  // A route-provided menu is rendered as-is: it is visibility only, the
  // backend still authorizes every call (vendix-panel-ui).
  private readonly baseFilteredMenuItems = this.layoutConfig
    ? signal<MenuItem[]>(this.layoutConfig.menuItems).asReadonly()
    : toSignal(this.menuFilterService.filterMenuItems(this.allMenuItems), {
        initialValue: [] as MenuItem[],
      });

  // --- Computed menu: base filtered + dynamic stores ---
  readonly filteredMenuItems = computed(() =>
    this.layoutConfig
      ? this.baseFilteredMenuItems()
      : this.addDynamicStoresToMenu(this.baseFilteredMenuItems()),
  );

  private destroyRef = inject(DestroyRef);
  private readonly actions$ = inject(Actions);

  constructor() {
    // QUI-1229: tamaño de la interfaz elegido por el usuario, solo en el panel.
    inject(UiScaleService).applyWhile(this.destroyRef);
    inject(ReadingPreferencesService).applyWhile(this.destroyRef);
    // QUI-1374: el camino recorrido, para que «Atrás» vuelva a la pantalla anterior.
    // El entorno de Aliado usa este mismo layout: su camino no se mezcla con el de Organización.
    inject(PanelHistoryService).attach(
      this.layoutConfig ? 'api-partner' : 'organization',
      this.destroyRef,
    );

    // S2: si el onboarding terminó con «Pagar» y el cambio de entorno recargó
    // la página, el checkout del plan elegido se abre aquí (una sola vez).
    void inject(PlanIntentRedirectService).openAfterOnboarding();

    // El shell admin scrollea solo en su contenedor interno: se bloquea el
    // scroll de html/body mientras este layout vive (las paginas publicas no
    // pasan por aqui y conservan su scroll de body).
    const rootEl = inject(DOCUMENT).documentElement;
    rootEl.classList.add('vx-admin-shell-lock');
    this.destroyRef.onDestroy(() =>
      rootEl.classList.remove('vx-admin-shell-lock'),
    );
    // Load stores for sidebar (org panel only: a route-provided menu has no
    // store switcher)
    if (!this.layoutConfig) {
      this.loadStores();
      this.syncEditedStoreSlugs();
    }
  }

  /**
   * QUI-1003 — el submenú «Tiendas» cambia de entorno por slug y su lista se
   * carga una sola vez. Al editar el slug en Organización → Tiendas se despacha
   * `updateStoreSlug` con el id de la tienda; se parcha aquí para que entrar a
   * esa tienda use el slug nuevo sin recargar.
   */
  private syncEditedStoreSlugs(): void {
    this.actions$
      .pipe(
        ofType(AuthActions.updateStoreSlug),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ slug, store_id }) => {
        if (store_id === undefined || !slug) return;
        this.stores.update((list) =>
          list.some((store) => store.id === store_id && store.slug !== slug)
            ? list.map((store) =>
                store.id === store_id ? { ...store, slug } : store,
              )
            : list,
        );
      });
  }

  loadStores(): void {
    this.isLoadingStores.set(true);

    // All pages: the API defaults to 10 per page and the sidebar must list
    // every store of the organization (QUI-984).
    this.storesService.getAllStores().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (stores) => {
        if (stores.length > 0) {
          this.stores.set(
            stores.map((store: any) => ({
              id: store.id,
              name: store.name,
              slug: store.slug,
              store_code: store.store_code || '',
              store_type: store.store_type || StoreType.PHYSICAL,
              timezone: store.timezone || 'America/Bogota',
              is_active: store.is_active !== undefined ? store.is_active : true,
              manager_user_id: store.manager_user_id,
              organization_id: store.organization_id,
              created_at: store.created_at || new Date().toISOString(),
              updated_at: store.updated_at || new Date().toISOString(),
              onboarding: store.onboarding || false,
              organizations: store.organizations || {
                id: store.organization_id,
                name: 'Unknown',
                slug: 'unknown',
              },
              addresses: store.addresses || [],
              _count: store._count || {
                products: 0,
                orders: 0,
                store_users: 0,
              },
            })),
          );
        } else {
          this.stores.set([]);
        }
        this.isLoadingStores.set(false);
      },
      error: (error) => {
        console.error('Error loading stores:', error);
        this.stores.set([]);
        this.isLoadingStores.set(false);
      },
    });
  }

  /**
   * Adds dynamic stores to the already-filtered menu.
   * Only modifies the "Tiendas" item if it's visible.
   */
  private addDynamicStoresToMenu(filteredItems: MenuItem[]): MenuItem[] {
    return filteredItems.map((item: MenuItem) => {
      if (item.label === 'Tiendas' && item.children) {
        const staticChildren = item.children || [];
        return {
          ...item,
          children: [
            ...staticChildren,
            ...this.stores().map((store) => ({
              label: store.name,
              icon: '',
              action: () => this.switchToStoreEnvironment(store),
              panelUiKey: 'stores',
              panelUiOptOut: true,
            })),
          ],
        };
      }
      return item;
    });
  }

  async switchToStoreEnvironment(store: StoreListItem): Promise<void> {
    try {
      // «Mi perfil» with unsaved changes asks first.
      if (!(await this.userUi.canLeave())) return;
      const confirmed = await this.dialogService.confirm(
        {
          title: 'Cambiar al entorno de la tienda',
          message: `¿Deseas cambiar al entorno de administración de la tienda <strong class="text-lg font-semibold text-[var(--color-primary)]">${store.name}</strong>?<br><br>Serás redirigido al panel de administración de STORE_ADMIN para esta tienda específica.`,
          confirmText: 'Cambiar de entorno',
          cancelText: 'Cancelar',
          confirmVariant: 'primary',
        },
        {
          size: 'md',
          customClasses: 'store-switch-modal',
        },
      );

      if (confirmed) {
        const success =
          await this.environmentSwitchService.performEnvironmentSwitch(
            'STORE_ADMIN',
            store.slug,
          );

        if (success) {
          this.toastService.success(
            `Cambiado al entorno de la tienda "${store.name}"`,
          );
        } else {
          this.toastService.error('No se pudo cambiar al entorno de la tienda');
        }
      }
    } catch (error) {
      console.error('Error switching to store environment:', error);
      this.toastService.error('Error al cambiar al entorno de la tienda');
    }
  }

  breadcrumb = {
    parent: { label: 'Panel Administrativo', url: '/admin' },
    current: { label: 'Panel Principal' },
  };

  user = {
    name: 'Usuario Administrador',
    role: 'Administrador de Organización',
    initials: 'UA',
  };

  toggleSidebar() {
    if (this.sidebarRef?.isMobile()) {
      this.sidebarRef.toggleSidebarState();
    } else {
      this.menuCompact.toggle();
    }
  }

  reloadPage(): void {
    window.location.reload();
  }
}
