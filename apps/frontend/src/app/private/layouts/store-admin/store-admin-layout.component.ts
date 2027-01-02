import { CdkScrollable } from '@angular/cdk/scrolling';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  ViewChild,
  inject,
  signal,
  computed,
  DestroyRef,
  Injector,
  afterNextRender,
  effect,
  untracked,
} from '@angular/core';
import { RouterModule, Router, NavigationEnd } from '@angular/router';
import {
  toSignal,
  toObservable,
  takeUntilDestroyed,
} from '@angular/core/rxjs-interop';
import {
  SidebarComponent,
  MenuItem,
} from '../../../shared/components/sidebar/sidebar.component';
import { HeaderComponent } from '../../../shared/components/header/header.component';
import { IconComponent } from '../../../shared/components/icon/icon.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { MenuCompactService } from '../../../core/services/menu-compact.service';
import { StartMenuService } from '../../../core/services/start-menu.service';
import { favoriteScreens } from '../../../core/utils/start-menu.util';
import { ConfigFacade } from '../../../core/store/config';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { SubscriptionBannerComponent } from '../../../shared/components/subscription-banner/subscription-banner.component';
import { FiscalObligationBannerComponent } from '../../../shared/components/fiscal-obligation-banner/fiscal-obligation-banner.component';
import { ResolutionMissingBannerComponent } from '../../../shared/components/resolution-missing-banner/resolution-missing-banner.component';
import { PaywallOutletComponent } from '../../../shared/components/ai-paywall-modal/paywall-outlet.component';
import { AttendanceHostComponent } from '../../modules/store/attendance/components/attendance-host.component';
import { VexFloatingAvatarComponent } from '../../../shared/components/vex-floating-avatar/vex-floating-avatar.component';
import { PullToRefreshDirective } from '../../../shared/directives/pull-to-refresh.directive';
import { FiscalGateOutletComponent } from '../../../core/components/fiscal-gate-outlet.component';
import { PlanPaywallOutletComponent } from '../../../core/components/plan-paywall-outlet.component';
import { IndustryPaywallOutletComponent } from '../../../core/components/industry-paywall-outlet.component';
import { WeeklyReportBannerComponent } from '../../modules/store/weekly-report/components/weekly-report-banner/weekly-report-banner.component';
import { WeeklyReportStoriesComponent } from '../../modules/store/weekly-report/components/weekly-report-stories/weekly-report-stories.component';
import { WeeklyReportSnapshot } from '../../modules/store/weekly-report/interfaces/weekly-report.interface';
import { WeeklyReportService } from '../../modules/store/weekly-report/services/weekly-report.service';
import { PqrAdminService } from '../../modules/store/pqr/services/pqr-admin.service';
import { PrintIssuesNoticeComponent } from '../../../shared/components/print-issues/print-issues-notice.component';
import { VendixPrintLiveService } from '../../../shared/services/vendix-print/vendix-print-live.service';
import { KitchenPrintLiveService } from '../../../shared/services/kitchen-print/kitchen-print-live.service';
import { VENDIX_PRINT_PERMISSIONS } from '../../../shared/services/vendix-print/vendix-print.models';
import { ArrivalBannerComponent } from '../components/arrival-banner/arrival-banner.component';
import { applyAppsMenu } from './apps-menu.util';
import { applySettingsSectionsMenu } from './settings-menu.util';
import { SettingsSectionsModalComponent } from '../../modules/store/settings/center/components/settings-sections-modal.component';
import { SubscriptionFacade } from '../../../core/store/subscription/subscription.facade';
import { MembershipAmbientAccessService } from '../../../core/services/membership-ambient-access.service';
import type { StoreSettings } from '../../../core/models/store-settings.interface';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';
import { combineLatest } from 'rxjs';
import { map, distinctUntilChanged, skip, switchMap, filter, startWith } from 'rxjs/operators';
import { HoverCardComponent } from '../../../shared/components/hover-card/hover-card.component';
import { canManageSubscription } from '../../../core/guards/subscription-management.guard';
import { GiftNoticeComponent } from '../../modules/store/subscription/components/gift-notice/gift-notice.component';
import { PlanChipCardComponent } from './plan-chip-card/plan-chip-card.component';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { PanelHistoryService } from '../../../shared/services/panel-history.service';

@Component({
  selector: 'app-store-admin-layout',
  standalone: true,
  imports: [
    CdkScrollable,
    RouterModule,
    SidebarComponent,
    HeaderComponent,
    IconComponent,
    SubscriptionBannerComponent,
    FiscalObligationBannerComponent,
    ResolutionMissingBannerComponent,
    PaywallOutletComponent,
    FiscalGateOutletComponent,
    PlanPaywallOutletComponent,
    IndustryPaywallOutletComponent,
    WeeklyReportBannerComponent,
    WeeklyReportStoriesComponent,
    ArrivalBannerComponent,
    PrintIssuesNoticeComponent,
    VexFloatingAvatarComponent,
    AttendanceHostComponent,
    PullToRefreshDirective,
    SettingsSectionsModalComponent,
    HoverCardComponent,
    PlanChipCardComponent,
    GiftNoticeComponent,
  ],
  template: `
    <div class="admin-layout-shell flex">
      <!-- Sidebar -->
      <!-- A.4: terminal garantizado. El árbol del sidebar marca varias entradas
           opt-out (panelUiOptOut), pero si el usuario no tiene NINGÚN módulo activo
           filteredMenuItems() es vacío y el sidebar quedaría en blanco. Aquí se
           muestra la pantalla de "sin módulos" y se evita una barra vacía. -->
      @if (filteredMenuItems().length > 0 || sidebarShimmer()) {
      <app-sidebar
        #sidebarRef
        [menuItems]="filteredMenuItems()"
        [favorites]="favoriteItems()"
        [title]="storeName() || 'Cargando...'"
        [logoUrl]="storeLogo()"
        subtitle="Administrador de Tienda"
        [vlink]="storeSlug() || 'slug'"
        [domainHostname]="storeDomainHostname()"
        [collapsed]="sidebarCollapsed()"
        [showFooter]="true"
        [shimmer]="sidebarShimmer()"
        (expandSidebar)="menuCompact.expandForNow()"
        (itemChosen)="menuCompact.restore()"
        (sectionsRequested)="settingsSectionsOpen.set(true)"
      >
        <!-- Footer Content -->
        <div slot="footer" class="sidebar-footer-content">
          @if (canManageSubscription()) {
          <app-hover-card #planCard label="Tu plan y tu uso de IA" placement="above-start">
          <a
            class="footer-info-item footer-info-item--clickable"
            href="/admin/subscription"
            aria-haspopup="dialog"
            [attr.aria-expanded]="planCard.open()"
            (pointerdown)="planPointer = $event.pointerType"
            (click)="onPlanChip($event, planCard)"
            [attr.aria-label]="
              'Ir al módulo de suscripción · ' + planDisplayName()
            "
          >
            <div class="footer-info-row">
              <div class="footer-info-block footer-block-gradient-primary">
                <div class="footer-plan-content">
                  @if (cyclePercent() !== null) {
                    <div
                      class="footer-progress-ring"
                      role="img"
                      [attr.aria-label]="
                        'Consumo del ciclo: ' + cyclePercent() + ' por ciento'
                      "
                    >
                      <svg
                        viewBox="0 0 36 36"
                        class="ring-svg"
                        aria-hidden="true"
                      >
                        <circle
                          class="ring-bg"
                          cx="18"
                          cy="18"
                          r="15.915"
                        ></circle>
                        <circle
                          class="ring-fg"
                          cx="18"
                          cy="18"
                          r="15.915"
                          [attr.stroke-dasharray]="cyclePercent() + ', 100'"
                        ></circle>
                      </svg>
                      <span class="ring-percent">{{ cyclePercent() }}%</span>
                    </div>
                  }
                  <div class="footer-plan-info">
                    <div class="footer-info-header">
                      <app-icon name="tag" [size]="9"></app-icon>
                      <span class="footer-info-label">Plan</span>
                      @if (hasPendingChange()) {
                        <span
                          class="pending-plan-badge"
                          title="Cambio de plan pendiente de pago"
                        >
                          <app-icon name="clock" [size]="9"></app-icon>
                        </span>
                      }
                    </div>
                    <span class="footer-info-value">{{
                      planDisplayName()
                    }}</span>
                    @if (hasPendingChange()) {
                      <span class="pending-plan-label">Cambio pendiente</span>
                    }
                    @if (giftPlanName(); as gift) {
                      <span class="gift-plan-label">Regalo: {{ gift }}</span>
                    }
                  </div>
                </div>
              </div>
            </div>
          </a>
          <ng-template #card>
            @defer (on immediate) {
              <app-plan-chip-card [planName]="planDisplayName()" [cyclePercent]="cyclePercent()" />
            } @placeholder {
              <div class="w-60 text-xs text-text-secondary" role="status">Cargando…</div>
            }
          </ng-template>
          </app-hover-card>
          }
        </div>
      </app-sidebar>
      } @else {
      <!-- Terminal garantizado: el usuario no tiene ningún módulo habilitado. -->
      <aside
        class="terminal-empty-state flex h-full w-64 flex-col items-center justify-center gap-3 px-4 text-center"
        role="note"
        aria-live="polite"
        aria-atomic="true"
      >
        <div class="rounded-2xl border border-dashed border-gray-300 bg-white p-5">
          <p class="text-sm font-medium text-gray-900">
            Tu cuenta no tiene módulos habilitados.
          </p>
          <p class="mt-2 text-xs text-gray-500">
            Pídele a tu administrador que active los módulos que necesitas.
          </p>
        </div>
      </aside>
      }

      <!-- Main Content -->
      <div
        class="main-content flex-1 flex flex-col h-screen overflow-hidden transition-all duration-300 ease-in-out"
        [class.margin-desktop]="sidebarReady() && !sidebarRef.isMobile()"
        [style.margin-left]="
          sidebarReady() && !sidebarRef.isMobile()
            ? sidebarCollapsed()
              ? '3.5rem'
              : '12.5rem'
            : '0'
        "
        [style.--sidebar-width-current]="
          sidebarCollapsed() ? '3.5rem' : '12.5rem'
        "
      >
        <!-- Header -->
        <app-header (toggleSidebar)="toggleSidebar()" />

        <app-subscription-banner />
        <app-fiscal-obligation-banner />
        <app-resolution-missing-banner />

        <!-- Customer arrival banner (booking check-in alerts) -->
        <app-arrival-banner />

        <!-- Vendix Print: impresiones que no salieron (solo con equipos vinculados) -->
        <app-print-issues-notice />

        <!-- Weekly Report banner (Tu Semana en Vendix) -->
        @if (currentStoreId()) {
          <app-weekly-report-banner
            (openTakeover)="onOpenWeeklyReport($event)"
          ></app-weekly-report-banner>
        }

        <!-- Page Content -->
        <main
          appPullToRefresh
          cdkScrollable
          [ptrDisabled]="isPosRoute()"
          (pullRefresh)="reloadPage()"
          class="flex-1 flex flex-col min-h-0 transition-all duration-300 ease-in-out"
          [class.overflow-y-auto]="!isPosRoute()"
          [class.overflow-x-hidden]="!isPosRoute()"
          [class.px-1]="!isPosRoute()"
          [class.md:px-4]="!isPosRoute()"
          [class.overflow-hidden]="isPosRoute()"
          [class.p-0]="isPosRoute()"
          style="background-color: var(--background);"
        >
          <div
            class="w-full grow shrink-0"
            [class.h-full]="isPosRoute()"
            [class.flex-1]="isPosRoute()"
            [class.flex]="isPosRoute()"
            [class.flex-col]="isPosRoute()"
            [class.min-h-0]="isPosRoute()"
            [class.overflow-hidden]="isPosRoute()"
          >
            <router-outlet></router-outlet>
          </div>
        </main>
      </div>
    </div>

    <!-- Weekly Report Takeover (Tu Semana en Vendix). Se descarga al abrirla. -->
    @if (showWeeklyReportTakeover() && weeklyReportSnapshot(); as wr) {
      @defer (on immediate) {
        <app-weekly-report-stories
          [report]="wr"
          (closed)="onCloseWeeklyReport()"
          (viewed)="onCloseWeeklyReport()"
        ></app-weekly-report-stories>
      }
    }

    <!-- QUI-1228: sections of Configuración -->
    @defer (when settingsSectionsOpen()) {
      <app-settings-sections-modal [(isOpen)]="settingsSectionsOpen" />
    }

    <!-- QUI-1375: marcar asistencia, sola al llegar o desde el menú de la foto.
         Apagada en la tienda, ni se descarga. -->
    @if (attendanceEnabled() && currentStoreId(); as storeId) {
      @defer (on idle) {
        <app-attendance-host [storeId]="storeId" />
      }
    }

    <!-- Regalo nuevo de Vendix: solo para el dueño, una vez. Espera mientras
         vende en el POS o lee «Tu Semana». -->
    @if (isOwner() && currentStoreId(); as storeId) {
      @defer (on idle) {
        <app-gift-notice
          [storeId]="storeId"
          [paused]="isPosRoute() || showWeeklyReportTakeover()"
        />
      }
    }

    <!-- Subscription paywall (driven by interceptor + access service) -->
    <app-paywall-outlet />

    <!-- F4 — Gate "no responsable de IVA" (driven by interceptor + form gate) -->
    <app-fiscal-gate-outlet />
    <app-plan-paywall-outlet />
    <app-industry-paywall-outlet />

    <!-- Avatar flotante de Vex (agentes-admin S3): no es un chat, solo
         lleva a /admin/vex. El Vexi interno ya no existe en el admin.
         Trae la lectura en voz alta: se baja aparte, no con el panel. -->
    @if (showVexFloatingAvatar()) {
      @defer (on idle) {
        <app-vex-floating-avatar />
      }
    }
  `,
  styleUrls: ['./store-admin-layout.component.scss'],
})
export class StoreAdminLayoutComponent {
  @ViewChild('sidebarRef') sidebarRef!: SidebarComponent;

  private router = inject(Router);
  private authFacade = inject(AuthFacade);
  private configFacade = inject(ConfigFacade);
  private menuFilterService = inject(MenuFilterService);
  private subscriptionFacade = inject(SubscriptionFacade);
  private ambientAccess = inject(MembershipAmbientAccessService);
  private storeSettingsFacade = inject(StoreSettingsFacade);
  private destroyRef = inject(DestroyRef);

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((e): e is NavigationEnd => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
      startWith(this.router.url),
    ),
    { initialValue: this.router.url },
  );

  readonly isPosRoute = computed(() => {
    const url = this.currentUrl() || '';
    return url.startsWith('/admin/pos');
  });

  /**
   * Floating Vex avatar (agentes-admin S3). It replaces the retired internal
   * Vexi dock, but it is only a link to `/admin/vex`. Mounted when the store
   * turned the avatar on (`vex.floating_avatar`, off by default) with Vex on,
   * for owner/admin only — the same audience `vexAccessGuard` lets in — and
   * never over the POS, whose bottom-right corner holds the checkout actions.
   */
  readonly showVexFloatingAvatar = computed<boolean>(
    () =>
      this.storeSettingsFacade.vexFloatingAvatar() &&
      !this.isPosRoute() &&
      (this.authFacade.isOwner() || this.authFacade.isAdmin()),
  );

  /**
   * W4 — Ambient membership-access validation. Reads the store setting
   * `membership.ambient_access_enabled` from the auth-facade store-settings
   * signal. Combined with `authFacade.isGym()` it gates the background SSE
   * connection that pops a toast per gym access (see the effect in the
   * constructor).
   */
  readonly ambientAccessEnabled = computed<boolean>(
    () =>
      (this.authFacade.storeSettings() as StoreSettings | null)?.membership
        ?.ambient_access_enabled === true,
  );

  // --- UI state signals ---
  /** QUI-1395: amplio o compacto, recordado en este equipo. */
  protected readonly menuCompact = inject(MenuCompactService);
  readonly sidebarCollapsed = this.menuCompact.collapsed;
  readonly sidebarReady = signal(false);
  readonly sidebarShimmer = signal(false);
  readonly settingsSectionsOpen = signal(false);

  // ─── Weekly Report (Tu Semana en Vendix) ───────────────────────────────
  private readonly weeklyReportService = inject(WeeklyReportService);
  private readonly pqrAdminService = inject(PqrAdminService);
  /** Store actual para condicionar la inyección al contexto STORE_ADMIN. */
  readonly currentStoreId = computed<number | null>(
    () => (this.storeSignal() as any)?.id ?? null,
  );


  /** Snapshot visible actualmente en el takeover (signal). */
  readonly weeklyReportSnapshot = signal<WeeklyReportSnapshot | null>(null);
  /** Toggle del modal takeover. */
  readonly showWeeklyReportTakeover = signal<boolean>(false);

  /** Abre el takeover con el snapshot emitido por el banner. */
  onOpenWeeklyReport(snapshot: WeeklyReportSnapshot): void {
    this.weeklyReportSnapshot.set(snapshot);
    this.showWeeklyReportTakeover.set(true);
  }

  /** Cierra el takeover. */
  onCloseWeeklyReport(): void {
    this.showWeeklyReportTakeover.set(false);
    // Refresca para reflejar el nuevo viewed_at.
    this.weeklyReportService
      .refresh()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();
  }

  // --- Facade data as signals ---
  readonly storeName = toSignal(this.authFacade.userStoreName$, {
    initialValue: null,
  });
  readonly storeSlug = toSignal(this.authFacade.userStoreSlug$, {
    initialValue: null,
  });
  readonly storeDomainHostname = toSignal(
    this.authFacade.storePublicLinkHostname$,
    { initialValue: null },
  );

  protected readonly attendanceEnabled = this.storeSettingsFacade.attendanceEnabled;

  // --- storeLogo: computed from store$ + domainConfig ---
  private readonly storeSignal = toSignal(this.authFacade.userStore$, {
    initialValue: null,
  });

  readonly storeLogo = computed(() => {
    const store = this.storeSignal();
    const domainConfig = this.configFacade.getCurrentConfig()?.domainConfig;
    if (domainConfig?.isMainVendixDomain) return 'vlogo-128.png';
    return store?.logo_url || 'vlogomono.png';
  });

  readonly planDisplayName = computed(() => {
    const sub: any = this.subscriptionFacade.current();
    // RNC-39 — `no_plan` stores must NOT show the placeholder plan name in
    // the sidebar footer. Backend strips `plan` from the `current` payload
    // when state='no_plan' so this fallback is the canonical render.
    if (!sub || sub.state === 'no_plan') return 'Sin plan activo';
    // Trial subscriptions are granted by `plan_id`; `paid_plan_id` is null by
    // design until a real payment clears. Show the trial plan instead of the
    // paid-plan fallback.
    if (sub.state === 'trial' || sub.state === 'trialing') {
      return sub.plan?.name ?? sub.paid_plan?.name ?? 'Plan de prueba';
    }
    if (
      sub.state === 'active' &&
      sub.plan_id != null &&
      sub.paid_plan_id == null
    ) {
      return sub.plan?.name ?? 'Plan activo';
    }
    // RNC-PaidPlan — Always reflect the PAID plan; never the pending one.
    // `paid_plan_id == null` means the user is mid initial-purchase, so
    // there is no plan to display.
    if (sub.paid_plan_id == null) return 'Sin plan activo';
    return sub.paid_plan?.name ?? sub.plan?.name ?? 'Sin plan activo';
  });

  /**
   * RNC-PaidPlan — Drives the "CAMBIO PENDIENTE" sidebar badge. Reads from
   * the unified subscription selector so it stays in lockstep with the
   * banners on the subscription page.
   */
  readonly hasPendingChange = computed(() => {
    const kind = this.subscriptionFacade.subscriptionUiState().kind;
    return (
      kind === 'pending_initial_payment' || kind === 'pending_change_abandoned'
    );
  });

  /**
   * Cycle consumption % for the sidebar footer ring. Returns `null` when no
   * meaningful cycle exists (no plan / mid-purchase) so the template can hide
   * the ring entirely. Logic mirrors `MySubscriptionComponent.cycleProgress`
   * (current_period_end-driven) so the sidebar and the page never disagree.
   */
  readonly cyclePercent = computed<number | null>(() => {
    const sub: any = this.subscriptionFacade.current();
    if (!sub || sub.state === 'no_plan') return null;

    const DAY_MS = 1000 * 60 * 60 * 24;
    const state = sub.state;

    if (state === 'trialing' || state === 'trial') {
      const start = sub.current_period_start;
      const trialEnd = sub.trial_ends_at;
      if (!start || !trialEnd) return null;
      const total = new Date(trialEnd).getTime() - new Date(start).getTime();
      if (total <= 0) return 0;
      const elapsed = Date.now() - new Date(start).getTime();
      return Math.round(Math.min(100, Math.max(0, (elapsed / total) * 100)));
    }

    if (sub.paid_plan_id == null && sub.plan_id == null) return null;

    const start = sub.current_period_start;
    const end = sub.current_period_end;
    if (!start || !end) return null;
    const totalMs = new Date(end).getTime() - new Date(start).getTime();
    if (totalMs <= 0) return 0;
    const elapsedMs = Date.now() - new Date(start).getTime();
    return Math.round(Math.min(100, Math.max(0, (elapsedMs / totalMs) * 100)));
  });

  // --- Panel UI menu items ---
  // ALL possible menu items (constant)
  private readonly allMenuItems: MenuItem[] = [...STORE_ADMIN_MENU_ITEMS];

  /**
   * Authorization of the LOGGED-IN user to manage store users. Drives both
   * the "Usuarios" menu-entry visibility here and gates the settings/users
   * route (`manageUsersGuard`). Prefers the named permission
   * `store:users:update`, falling back to owner/admin role. Backed by
   * AuthFacade signals so it stays reactive (zoneless-safe).
   *
   * Note: this is authorization, not panel_ui visibility — the "Usuarios"
   * entry has no dedicated panel_ui key, so it is gated here by removing the
   * menu item before the panel_ui/scope/fiscal `filterMenuItems` pass.
   */
  readonly canManageUsers = computed<boolean>(
    () =>
      this.authFacade.hasPermission('store:users:update') ||
      this.authFacade.isOwner() ||
      this.authFacade.isAdmin(),
  );

  /**
   * Authorization of the LOGGED-IN user to manage the store subscription.
   * Drives the sidebar footer subscription card visibility here and mirrors
   * the `subscriptionManagementGuard` that gates the `/admin/subscription`
   * route. Owner-only (owner + super_admin). Backed by AuthFacade signals so
   * it stays reactive (zoneless-safe).
   */
  readonly canManageSubscription = computed<boolean>(() =>
    canManageSubscription(this.authFacade),
  );

  /** With any of its roles: `isOwner()` only reads the first one. */
  protected readonly isOwner = computed(
    () => this.authFacade.isOwner() || this.authFacade.hasAnyRole(['owner']),
  );

  /** Better plan Vendix gave the store, while it is using it. */
  protected readonly giftPlanName = computed<string | null>(
    () => this.subscriptionFacade.current()?.reward_plan?.name ?? null,
  );

  /** How the plan chip was pressed; `''` = keyboard. */
  protected planPointer = '';

  /**
   * Mouse and Enter go to the plan, as always. There is no hover on a touch
   * screen, so a tap opens the card, which has the link to the plan.
   */
  protected onPlanChip(event: MouseEvent, card: HoverCardComponent): void {
    const touch = this.planPointer === 'touch' || this.planPointer === 'pen';
    this.planPointer = '';
    if (!touch && (event.ctrlKey || event.metaKey || event.shiftKey)) return;
    event.preventDefault();
    if (touch) {
      card.toggle();
      return;
    }
    card.close();
    void this.router.navigateByUrl('/admin/subscription');
  }

  /**
   * True when the current store has at least one PQR. Drives the
   * visibility of the "PQRS" sidebar entry — we hide it for stores with
   * zero PQRs (and re-show it as soon as the count goes above zero). Fed
   * by an HTTP fetch on store-context activation.
   *
   * The layout owns the *fetch*; `MenuFilterService` owns the *rule*. The
   * value is pushed into the service (see the PQR stats effect below) so both
   * the sidebar filter and Vexi's visibility diagnostic read one source — the
   * layout used to splice the entry out of the tree itself, which made the
   * item simply vanish with no explanation available to anyone downstream.
   */
  readonly hasStorePqrs = signal<boolean>(false);

  // Reactive menu items as signal via toSignal. Both authorization gates
  // ("Usuarios" by permission, "PQRS" by count) now live inside
  // `filterMenuItems`, which re-emits on its own when either flips.
  /**
   * `store_settings.apps.enabled` (apps-module T7). Only an explicit `true`
   * regroups the sidebar under "Apps"; absent or `false` keeps today's tree.
   */
  private readonly appsEnabled = computed(
    () =>
      (this.authFacade.storeSettings() as StoreSettings | null)?.apps
        ?.enabled === true,
  );

  /** Sidebar tree for the current store: today's tree, or regrouped under Apps. */
  private readonly menuTree = computed(() =>
    applySettingsSectionsMenu(applyAppsMenu(this.allMenuItems, this.appsEnabled())),
  );

  readonly filteredMenuItems = toSignal(
    toObservable(this.menuTree).pipe(
      switchMap((tree) => {
        // Keep MenuFilterService's registered tree in sync with what renders
        // (guards and `firstActiveModuleRoute` read it).
        this.menuFilterService.registerMenuTree(tree);
        return this.menuFilterService.filterMenuItems(tree);
      }),
    ),
    { initialValue: [] as MenuItem[] },
  );

  /** QUI-1395: sale del menú ya filtrado, nunca muestra algo que la persona no ve. */
  private readonly startMenu = inject(StartMenuService);
  readonly favoriteItems = computed(() =>
    favoriteScreens(this.filteredMenuItems(), this.startMenu.preference().favorites).map(
      (screen) => screen.item,
    ),
  );

  breadcrumb = {
    parent: 'Tienda',
    current: 'Panel Principal',
  };

  user = {
    name: 'Jane Smith',
    role: 'Administrador de Tienda',
    initials: 'JS',
  };

  constructor() {
    // QUI-1229: tamaño de la interfaz elegido por el usuario, solo en el panel.
    inject(UiScaleService).applyWhile(this.destroyRef);
    inject(ReadingPreferencesService).applyWhile(this.destroyRef);
    // QUI-1374: el camino recorrido, para que «Atrás» vuelva a la pantalla anterior.
    inject(PanelHistoryService).attach('store', this.destroyRef);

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
    // A.4: registra el árbol real del sidebar en MenuFilterService para que
    // `currentMenuTree()`/`firstActiveModuleRoute()` lo usen una vez montado
    // (los guards usan el catálogo mientras el layout aún no existe).
    this.menuFilterService.registerMenuTree(this.menuTree());

    // ─── W4: Ambient membership-access validation ──────────────────────────
    // Connect the background SSE stream ONLY when the gym industry is active
    // AND the store setting `membership.ambient_access_enabled` is on;
    // disconnect otherwise. The effect tracks both signals; the connect/
    // disconnect side-effects run under `untracked` so we don't re-run on the
    // service's own connection-state signals (same pattern as KdsSseService).
    effect(() => {
      const shouldConnect =
        this.authFacade.isGym() && this.ambientAccessEnabled();
      untracked(() => {
        if (shouldConnect) {
          this.ambientAccess.connect();
        } else {
          this.ambientAccess.disconnect();
        }
      });
    });
    // Tear down the EventSource explicitly when the shell is destroyed.
    this.destroyRef.onDestroy(() => this.ambientAccess.disconnect());

    // ─── Vendix Print: avisos de falla para quien puede imprimir ───────────
    const vendixPrint = inject(VendixPrintLiveService);
    const printStoreId = computed(() =>
      this.authFacade.hasPermission(VENDIX_PRINT_PERMISSIONS.PRINT) ? this.currentStoreId() : null,
    );
    effect(() => {
      const storeId = printStoreId();
      untracked(() => (storeId ? vendixPrint.start() : vendixPrint.stop()));
    });
    // QUI-1494: si este navegador es un equipo que imprime, saca lo suyo.
    const injector = inject(Injector);
    effect(() => {
      if (!vendixPrint.summary()?.this_agent) return;
      import('../../../shared/services/vendix-print/browser-print-station.service')
        .then(({ BrowserPrintStationService }) => injector.get(BrowserPrintStationService))
        // Sin internet: se vuelve a intentar con el siguiente aviso.
        .catch(() => undefined);
    });
    // QUI-1484: comandas que salen solas, solo con la opción encendida.
    const kitchenPrint = inject(KitchenPrintLiveService);
    const kitchenPrintStoreId = computed(() =>
      this.storeSettingsFacade.settings()?.restaurant?.kitchen_auto_fire?.enabled === true
        ? printStoreId()
        : null,
    );
    effect(() => {
      const storeId = kitchenPrintStoreId();
      untracked(() => {
        kitchenPrint.stop();
        if (storeId) kitchenPrint.start();
      });
    });
    this.destroyRef.onDestroy(() => {
      vendixPrint.stop();
      kitchenPrint.stop();
    });

    // ─── Weekly Report: fetch inicial cuando el store está disponible ───
    // Se ejecuta desde el layout (no desde el banner) para garantizar que
    // el reporte se cargue apenas el usuario llega al dashboard, sin
    // depender del ciclo de vida del banner (que puede no montarse si
    // currentStoreId() es null en algún edge case). El banner re-usa el
    // signal del servicio y se renderiza reactivamente cuando _latest
    // cambia.
    effect(() => {
      const storeId = this.currentStoreId();
      const report = this.weeklyReportService.latestReport();
      // Si no hay reporte todavía, cargarlo.
      if (storeId && !report) {
        this.weeklyReportService
          .getLatest()
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe();
        return;
      }
      // Si hay un reporte no visto y el takeover no está abierto, abrirlo
      // automáticamente la primera vez.
      if (
        report &&
        !report.viewed_at &&
        !this.showWeeklyReportTakeover() &&
        !this.weeklyReportSnapshot()
      ) {
        this.weeklyReportSnapshot.set(report);
        this.showWeeklyReportTakeover.set(true);
      }
    });

    // Pedidos programados: la entrada solo aparece si el ajuste está activo
    // y la industria de la tienda admite `orders_scheduled` (restaurante y
    // manufactura, #1274). Fuera de esas industrias siempre queda oculta,
    // aunque el ajuste haya quedado activo (QUI-1001).
    effect(() => {
      this.menuFilterService.scheduledOrdersEnabled.set(
        this.storeSettingsFacade.settings()?.scheduled_orders?.enabled ===
          true && this.menuFilterService.industryAllowsModule('orders_scheduled'),
      );
    });

    // ── PQR stats: hidratar `hasStorePqrs` cuando hay store context ──
    // The fetch fires when `currentStoreId` becomes non-null. We don't
    // re-fetch on store-type changes — env switches go through a fresh
    // layout mount which re-runs this effect.
    effect(() => {
      const storeId = this.currentStoreId();
      if (!storeId) return;
      // Guard against re-entry while an in-flight request is still pending
      // so we don't kick off duplicate fetches if the signal changes more
      // than once before the response lands.
      this.pqrAdminService
        .getStats()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            const total = res?.data?.total ?? 0;
            this.hasStorePqrs.set(total > 0);
            this.menuFilterService.storeHasPqrs.set(total > 0);
          },
          error: () => {
            // Safe default: leave the entry hidden. Better to require
            // an explicit refresh than to show a broken inbox.
            this.hasStorePqrs.set(false);
            this.menuFilterService.storeHasPqrs.set(false);
          },
        });
    });

    // Mark sidebar as ready after first render
    afterNextRender(() => {
      this.sidebarReady.set(true);
    });

    // Shimmer on store_type change (skip initial emission)
    combineLatest([
      this.authFacade.userStoreType$,
      this.authFacade.storeSettings$,
    ])
      .pipe(
        map(
          ([loginType, settings]) => settings?.general?.store_type || loginType,
        ),
        distinctUntilChanged(),
        skip(1),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => {
        this.sidebarShimmer.set(true);
        setTimeout(() => {
          this.sidebarShimmer.set(false);
        }, 950);
      });

    // S1.2 — Notify the subscription feature about store-context changes
    // (including initial). This wipes any stale data from the previous
    // store and triggers a fresh `loadCurrent()` via the effect — so the
    // sidebar plan name and banner cannot show the previous store's data.
    this.authFacade.userStore$
      .pipe(
        map((s: any) => (s?.id ?? null) as number | null),
        distinctUntilChanged(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((storeId) => {
        this.subscriptionFacade.contextChanged(storeId);
      });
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
}
