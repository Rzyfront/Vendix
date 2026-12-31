import { DOCUMENT } from '@angular/common';
import {
  Component,
  ViewChild,
  inject,
  signal,
  computed,
  DestroyRef,
} from '@angular/core';
import { RouterModule, Router, NavigationEnd } from '@angular/router';
import {
  SidebarComponent,
  MenuItem,
} from '../../../shared/components/sidebar/sidebar.component';
import { HeaderComponent } from '../../../shared/components/header/header.component';
import { IconComponent } from '../../../shared/components/icon/icon.component';
import { ActiveTenantContextService } from '../../../core/services/active-tenant-context.service';
// S1.2 — SubscriptionBannerComponent removed from SUPER_ADMIN. The banner is
// store-scoped only and never makes sense in the platform-level layout.
import { PaywallOutletComponent } from '../../../shared/components/ai-paywall-modal/paywall-outlet.component';
import { FiscalGateOutletComponent } from '../../../core/components/fiscal-gate-outlet.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { MenuCompactService } from '../../../core/services/menu-compact.service';
import { PullToRefreshDirective } from '../../../shared/directives/pull-to-refresh.directive';
import { SupportService } from '../../modules/super-admin/support/services/support.service';
import { LearningCommunityAdminService } from '../../../shared/learning-routes/community/learning-community-admin.service';
import { NotificationsFacade } from '../../../core/store/notifications/notifications.facade';
import { EMPTY, merge, timer } from 'rxjs';
import { catchError, switchMap, filter, skip } from 'rxjs/operators';
import { toObservable, toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { PanelHistoryService } from '../../../shared/services/panel-history.service';

@Component({
  selector: 'app-super-admin-layout',
  standalone: true,
  imports: [
    RouterModule,
    SidebarComponent,
    HeaderComponent,
    PaywallOutletComponent,
    FiscalGateOutletComponent,
    IconComponent,
    PullToRefreshDirective,
  ],
  template: `
    <div class="admin-layout-shell flex">
      <!-- Sidebar -->
      <app-sidebar
        #sidebarRef
        [menuItems]="menuItems()"
        [title]="organizationName() || platformTitle"
        subtitle="Super Administrador"
        [vlink]="organizationSlug() || currentVlink"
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

        <!--
          Banner de tenant activo.

          Va FUERA del <main> con scroll a propósito: mientras el super admin
          esté operando sobre la ficha de un cliente, la señal no puede
          desaparecer al bajar la página. Esta pantalla es visualmente idéntica
          al panel de una tienda y al de la plataforma, y quien se confunda
          sube el certificado digital de un cliente a la ficha de otro.
        -->
        @if (activeTenant(); as tenant) {
          <div
            class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-300 bg-amber-100 px-3 py-1.5 text-amber-950 md:px-6"
            role="status"
            aria-live="polite"
          >
            <span class="flex flex-shrink-0 items-center gap-1.5">
              <app-icon
                name="alert-triangle"
                [size]="16"
                class="text-amber-700"
              ></app-icon>
              <span class="text-[11px] font-bold uppercase tracking-wide">
                Operando sobre un tenant
              </span>
            </span>

            <span class="min-w-0 flex-1 truncate text-sm">
              <strong class="font-semibold">{{ tenant.label }}</strong>
              @if (tenant.organizationName) {
                <span class="text-amber-800">
                  · {{ tenant.organizationName }}
                </span>
              }
              <span class="text-xs text-amber-800">
                ·
                {{
                  tenant.scope === 'stores' ? 'Tienda' : 'Organización'
                }}
                #{{ tenant.tenantId }}
              </span>
              @if (tenant.resolving) {
                <span class="text-xs italic text-amber-700">· cargando…</span>
              }
            </span>

            <a
              [routerLink]="tenant.exitRoute"
              class="flex flex-shrink-0 items-center gap-1 rounded-md border border-amber-400 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-200"
            >
              <app-icon name="log-out" [size]="14"></app-icon>
              Salir del tenant
            </a>
          </div>
        }

        <!-- Page Content (Scrollable) -->
        <main
          appPullToRefresh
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
  `,
  styleUrls: ['./super-admin-layout.component.scss'],
})
export class SuperAdminLayoutComponent {
  @ViewChild('sidebarRef') sidebarRef!: SidebarComponent;

  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly supportService = inject(SupportService);
  private readonly router = inject(Router);
  private readonly activeTenantContext = inject(ActiveTenantContextService);

  /**
   * Tenant sobre el que se está operando ahora mismo, o `null`.
   *
   * Lo publica el guard del perfil y lo apaga el shell al destruirse, así que
   * el layout no necesita saber nada de rutas para decidir si pinta el banner.
   */
  readonly activeTenant = this.activeTenantContext.context;

  readonly currentVlink = 'super-admin';
  readonly platformTitle = 'Vendix Platform';

  // --- Signals from facade observables ---
  readonly organizationName = toSignal(this.authFacade.userOrganizationName$, {
    initialValue: null as string | null,
  });
  readonly organizationSlug = toSignal(this.authFacade.userOrganizationSlug$, {
    initialValue: null as string | null,
  });

  // --- Local state signals ---
  /** QUI-1395: amplio o compacto, recordado en este equipo. */
  protected readonly menuCompact = inject(MenuCompactService);
  readonly sidebarCollapsed = this.menuCompact.collapsed;

  // --- Support tickets open count ---
  private readonly openTicketsCount = signal(0);
  // --- Support PQRs open count (sibling badge on the same Soporte group) ---
  private readonly openPqrsCount = signal(0);
  // --- QUI-1503: preguntas nuevas de las rutas de aprendizaje ---
  private readonly learningCommunity = inject(LearningCommunityAdminService);
  private readonly learningQuestionsCount = computed(
    () => this.learningCommunity.summary()?.pending ?? 0,
  );
  private readonly notifications = inject(NotificationsFacade).notifications;
  private readonly lastLearningNotice = computed<number | null>(
    () => this.notifications().find((item) => item.type === 'learning_question_new')?.id ?? null,
  );

  // --- Dynamic menu items with support badge ---
  readonly menuItems = computed<MenuItem[]>(() => {
    const ticketsCount = this.openTicketsCount();
    const pqrsCount = this.openPqrsCount();
    const ticketsBadge = ticketsCount > 0 ? ticketsCount.toString() : undefined;
    const pqrsBadge = pqrsCount > 0 ? pqrsCount.toString() : undefined;
    const questionsCount = this.learningQuestionsCount();
    const questionsBadge = questionsCount > 0 ? questionsCount.toString() : undefined;
    // Sum of these children — used on the parent "Soporte" group so the
    // operator sees at-a-glance how many items are pending across the
    // support section, then drills into the right sub-view.
    const groupTotal = ticketsCount + pqrsCount + questionsCount;
    const groupBadge = groupTotal > 0 ? groupTotal.toString() : undefined;
    return this.baseMenuItems.map((item) => {
      if (item.label === 'Soporte' && item.children) {
        return {
          ...item,
          badge: groupBadge,
          children: item.children.map((child) => {
            if (child.label === 'Tickets') {
              return { ...child, badge: ticketsBadge };
            }
            if (child.label === 'PQRS') {
              return { ...child, badge: pqrsBadge };
            }
            if (child.route === '/super-admin/learning-routes/questions') {
              return { ...child, badge: questionsBadge };
            }
            return child;
          }),
        };
      }
      return item;
    });
  });

  // --- Breadcrumb signal ---
  readonly breadcrumb = signal({
    parent: 'Super Administrador',
    current: 'Panel Principal',
  });

  private readonly routeTitles: Record<string, string> = {
    '/super-admin/dashboard': 'Panel Principal',
    '/super-admin/monitoring': 'Monitoreo del Servidor',
    '/super-admin/workflows-ops': 'Operación de Flujos',
    '/super-admin/organizations': 'Organizaciones',
    '/super-admin/stores': 'Tiendas',
    '/super-admin/stores/activity': 'Actividad de Tiendas',
    '/super-admin/users': 'Usuarios',
    '/super-admin/roles': 'Roles',
    '/super-admin/payment-methods': 'Métodos de Pago',
    '/super-admin/domains': 'Dominios',
    '/super-admin/legal-documents': 'Documentos Legales',
    '/super-admin/help-center': 'Centro de Ayuda',
    '/super-admin/learning-routes/questions': 'Preguntas de las rutas',
    '/super-admin/video-library': 'Biblioteca de Videos',
    '/super-admin/video-library/new': 'Publicar Video',
    '/super-admin/learning-routes': 'Rutas de aprendizaje',
    '/super-admin/currencies': 'Monedas',
    '/super-admin/settings/shipping': 'Envíos del Sistema',
    '/super-admin/audit': 'Auditoría',
    '/super-admin/billing': 'Facturación',
    '/super-admin/subscriptions': 'Suscripciones',
    '/super-admin/subscriptions/ai-rates': 'Equivalencias de IA',
    '/super-admin/subscriptions/plans': 'Planes',
    '/super-admin/subscriptions/active': 'Suscripciones',
    '/super-admin/subscriptions/rewards': 'Recompensas',
    '/super-admin/subscriptions/metrics': 'Métricas SaaS',
    '/super-admin/subscriptions/ai-topups': 'Recargas de IA',
    '/super-admin/fiscal': 'Fiscal Vendix',
    '/super-admin/fiscal/dashboard': 'Centro Fiscal',
    '/super-admin/fiscal/identity': 'Identidad',
    '/super-admin/fiscal/obligations': 'Obligaciones',
    '/super-admin/fiscal/declarations': 'Declaraciones',
    '/super-admin/fiscal/close': 'Cierre',
    '/super-admin/fiscal/audit': 'Auditoría',
    '/super-admin/fiscal/rules': 'Reglas',
    '/super-admin/fiscal/accounting': 'Contabilidad',
    '/super-admin/fiscal/onboarding': 'Onboarding fiscal',
    '/super-admin/fiscal/uvt': 'UVT por año',
    '/super-admin/fiscal/official-table': 'Tabla oficial fiscal',
    '/super-admin/fiscal/accounting/chart-of-accounts': 'Plan de Cuentas',
    '/super-admin/fiscal/accounting/journal-entries': 'Asientos Contables',
    '/super-admin/fiscal/accounting/account-mappings': 'Mapeos Contables',
    '/super-admin/fiscal/accounting/reports': 'Reportes Contables',
    '/super-admin/support': 'Tickets',
    '/super-admin/system/ai-engine': 'AI Engine',
    '/super-admin/system/integrations/meta-whatsapp':
      'Integraciones / Meta / WhatsApp',
    '/super-admin/system/integrations/vendix-whatsapp':
      'Integraciones / WhatsApp de Vendix',
    '/super-admin/system/integrations/mcp':
      'Integraciones / Inteligencia artificial (MCP)',
    '/super-admin/system/integrations/messaging-prices':
      'Integraciones / Precios de mensajería',
    '/super-admin/system/loyalty': 'Tarjeta de fidelidad',
    '/super-admin/system/templates': 'Plantillas',
    '/super-admin/system/backups': 'Copias de Seguridad',
    '/super-admin/system/payroll-defaults': 'Parámetros de Nómina',
    '/super-admin/system/settings-sync': 'Sincronización de Settings',
    '/super-admin/system/notification-sounds': 'Sonidos de notificación',
  };

  user = {
    name: 'Usuario Administrador',
    role: 'Super Administrador',
    initials: 'UA',
  };

  // Base menu items (without badge)
  private get baseMenuItems(): MenuItem[] {
    return [
      {
        label: 'Panel Principal',
        icon: 'home',
        route: '/super-admin/dashboard',
      },
      {
        label: 'Observabilidad',
        icon: 'chart-line',
        children: [
          {
            label: 'Monitoreo',
            icon: 'circle',
            route: '/super-admin/monitoring',
          },
          {
            label: 'Operación de Flujos',
            icon: 'circle',
            route: '/super-admin/workflows-ops',
          },
          {
            label: 'Auditoría',
            icon: 'circle',
            route: '/super-admin/audit',
          },
          {
            label: 'Copias de Seguridad',
            icon: 'circle',
            route: '/super-admin/system/backups',
          },
        ],
      },
      {
        label: 'Cuentas',
        icon: 'building-2',
        children: [
          {
            label: 'Organizaciones',
            icon: 'circle',
            route: '/super-admin/organizations',
          },
          {
            label: 'Tiendas',
            icon: 'circle',
            route: '/super-admin/stores',
          },
          // Ranking de actividad por tienda. Menú estático del layout
          // super-admin: sin llave en PANEL_UI_FALLBACK ni APP_MODULES,
          // visible a todo super-admin autenticado.
          {
            label: 'Actividad',
            icon: 'circle',
            route: '/super-admin/stores/activity',
          },
        ],
      },
      {
        label: 'Acceso',
        icon: 'shield-check',
        children: [
          {
            label: 'Usuarios',
            icon: 'circle',
            route: '/super-admin/users',
          },
          {
            label: 'Roles',
            icon: 'circle',
            route: '/super-admin/roles',
          },
        ],
      },
      {
        label: 'Facturación',
        icon: 'credit-card',
        children: [
          {
            label: 'Planes',
            icon: 'circle',
            route: '/super-admin/subscriptions/plans',
          },
          {
            label: 'Suscripciones',
            icon: 'circle',
            route: '/super-admin/subscriptions/active',
          },
          {
            label: 'Recompensas',
            icon: 'circle',
            route: '/super-admin/subscriptions/rewards',
          },
          {
            label: 'Métricas SaaS',
            icon: 'circle',
            route: '/super-admin/subscriptions/metrics',
          },
          {
            label: 'Métodos de Pago',
            icon: 'circle',
            route: '/super-admin/payment-methods',
          },
          {
            label: 'Monedas',
            icon: 'circle',
            route: '/super-admin/currencies',
          },
        ],
      },
      {
        label: 'AI Engine',
        icon: 'cpu',
        route: '/super-admin/system/ai-engine',
        requiresFeature: 'ai_engine',
      },
      {
        label: 'Soporte',
        icon: 'headset',
        children: [
          {
            label: 'Tickets',
            icon: 'circle',
            route: '/super-admin/support/tickets',
          },
          {
            label: 'PQRS',
            icon: 'message-square',
            route: '/super-admin/support/pqrs',
          },
          {
            label: 'Preguntas de las rutas',
            icon: 'help-circle',
            route: '/super-admin/learning-routes/questions',
          },
          {
            label: 'Centro de Ayuda',
            icon: 'circle',
            route: '/super-admin/help-center',
          },
          {
            label: 'Biblioteca de Videos',
            icon: 'video',
            route: '/super-admin/video-library',
          },
          {
            label: 'Rutas de aprendizaje',
            icon: 'book-open',
            route: '/super-admin/learning-routes',
          },
        ],
      },
      {
        label: 'Sistema',
        icon: 'settings',
        children: [
          {
            label: 'Dominios',
            icon: 'circle',
            route: '/super-admin/domains',
          },
          {
            label: 'Documentos Legales',
            icon: 'circle',
            route: '/super-admin/legal-documents',
          },
          {
            label: 'Envíos del Sistema',
            icon: 'circle',
            route: '/super-admin/settings/shipping',
          },
          {
            label: 'Integraciones · Meta / WhatsApp',
            icon: 'circle',
            route: '/super-admin/system/integrations/meta-whatsapp',
          },
          {
            label: 'Integraciones · WhatsApp de Vendix',
            icon: 'circle',
            route: '/super-admin/system/integrations/vendix-whatsapp',
          },
          {
            label: 'Integraciones · Inteligencia artificial (MCP)',
            icon: 'circle',
            route: '/super-admin/system/integrations/mcp',
          },
          {
            label: 'Integraciones · Precios de mensajería',
            icon: 'circle',
            route: '/super-admin/system/integrations/messaging-prices',
          },
          {
            label: 'Tarjeta de fidelidad',
            icon: 'circle',
            route: '/super-admin/system/loyalty',
          },
          {
            label: 'Plantillas',
            icon: 'circle',
            route: '/super-admin/system/templates',
          },
          {
            label: 'Parámetros de Nómina',
            icon: 'circle',
            route: '/super-admin/system/payroll-defaults',
          },
          {
            label: 'Sincronización de Settings',
            icon: 'circle',
            route: '/super-admin/system/settings-sync',
          },
          {
            label: 'Sonidos de notificación',
            icon: 'circle',
            route: '/super-admin/system/notification-sounds',
          },
        ],
      },
      {
        label: 'Fiscal',
        icon: 'calculator',
        children: [
          {
            label: 'Centro Fiscal',
            icon: 'layout-dashboard',
            route: '/super-admin/fiscal/dashboard',
          },
          {
            label: 'Facturación',
            icon: 'file-text',
            route: '/super-admin/fiscal/invoicing/invoices',
          },
          {
            // Direct link: the sidebar renders two levels only, so nested
            // children here were never shown and the item led nowhere. PUC,
            // Asientos, Mapeos and Reportes are sub-tabs of the module shell.
            label: 'Contabilidad',
            icon: 'book-open',
            route: '/super-admin/fiscal/accounting',
          },
          {
            label: 'Onboarding fiscal',
            icon: 'clipboard-check',
            route: '/super-admin/fiscal/onboarding',
          },
          {
            label: 'UVT por año',
            icon: 'calculator',
            route: '/super-admin/fiscal/uvt',
          },
          {
            label: 'Tabla oficial fiscal',
            icon: 'landmark',
            route: '/super-admin/fiscal/official-table',
          },
        ],
      },
    ];
  }

  constructor() {
    // QUI-1229: tamaño de la interfaz elegido por el usuario, solo en el panel.
    inject(UiScaleService).applyWhile(this.destroyRef);
    inject(ReadingPreferencesService).applyWhile(this.destroyRef);
    // QUI-1374: el camino recorrido, para que «Atrás» vuelva a la pantalla anterior.
    inject(PanelHistoryService).attach('super-admin', this.destroyRef);

    // El shell admin scrollea solo en su contenedor interno: se bloquea el
    // scroll de html/body mientras este layout vive (las paginas publicas no
    // pasan por aqui y conservan su scroll de body).
    const rootEl = inject(DOCUMENT).documentElement;
    rootEl.classList.add('vx-admin-shell-lock');
    this.destroyRef.onDestroy(() =>
      rootEl.classList.remove('vx-admin-shell-lock'),
    );
    // Dynamic breadcrumb based on route
    this.updateBreadcrumb(this.router.url);
    this.router.events
      .pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((e) => this.updateBreadcrumb(e.urlAfterRedirects));

    // Load support tickets stats — refresh every 60 seconds
    timer(0, 60000)
      .pipe(
        switchMap(() => this.supportService.getTicketStats()),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (stats: any) => {
          const openCount =
            (stats.by_status?.['NEW'] || 0) +
            (stats.by_status?.['OPEN'] || 0) +
            (stats.by_status?.['IN_PROGRESS'] || 0) +
            (stats.by_status?.['WAITING_RESPONSE'] || 0);
          this.openTicketsCount.set(openCount);
        },
        error: (err) => {
          console.error('Error loading support stats:', err);
        },
      });

    // Load PQR stats — refresh every 60 seconds, sibling timer to the
    // ticket one above so they don't share a single in-flight request
    // (they're independent endpoints).
    timer(0, 60000)
      .pipe(
        switchMap(() => this.supportService.getPqrStats()),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (stats: any) => {
          // Badge counts only PQRS that still need a response from
          // the support team — not just "open" ones. Once any admin
          // (store or super) has posted a public comment, the row
          // drops off the badge because it's no longer actionable.
          // The server pre-computes this as `unanswered_count` so we
          // don't have to do the `comments: { none: { ... } }` query
          // in the frontend.
          const unansweredCount = stats.unanswered_count ?? 0;
          this.openPqrsCount.set(unansweredCount);
        },
        error: (err) => {
          console.error('Error loading PQR stats:', err);
        },
      });

    // QUI-1503: cada minuto y apenas llega el aviso. Un fallo no apaga el contador.
    merge(timer(0, 60000), toObservable(this.lastLearningNotice).pipe(skip(1)))
      .pipe(
        switchMap(() => this.learningCommunity.loadSummary().pipe(catchError(() => EMPTY))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
  }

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

  private updateBreadcrumb(url: string): void {
    const path = url.split('?')[0];
    let title = this.routeTitles[path];
    if (!title && path.startsWith('/super-admin/video-library/') && path.endsWith('/edit')) {
      title = 'Editar Video';
    }
    if (!title && path.startsWith('/super-admin/learning-routes/')) {
      title = 'Editar ruta';
    }
    if (!title && path.startsWith('/super-admin/mi-perfil')) {
      title = 'Mi perfil';
    }
    if (title) {
      this.breadcrumb.set({ parent: 'Super Administrador', current: title });
    }
  }
}
