import {
  Component,
  input,
  output,
  signal,
  effect,
  inject,
  DestroyRef,
  Renderer2,
  ElementRef,
  AfterViewInit,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, RouterModule, Router } from '@angular/router';
import { filter, map } from 'rxjs';
import { IconComponent } from '../icon/icon.component';
import { BadgeComponent } from '../badge/badge.component';
import { ToastService } from '../toast/toast.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import type { FiscalArea, FiscalSetupRequirement } from '../../../core/models/fiscal-status.model';
import { VendixWebpPipe } from '../../pipes/vendix-webp.pipe';

const DEFAULT_LOCKED_BADGE = 'ORG';
const DEFAULT_LOCKED_TOOLTIP = 'Disponible en modo ORGANIZATION';
const LOCKED_REDIRECT_ROUTE = '/admin/stores';
const DEFAULT_LOCKED_TOAST_MESSAGE =
  'Selecciona una tienda para administrar inventario en modo STORE.';

export interface MenuItem {
  label: string;
  icon: string;
  iconSize?: number | string;
  route?: string;
  queryParams?: Record<string, string>;
  children?: MenuItem[];
  /**
   * Third form of an entry, besides direct link and dropdown: it opens a modal
   * with its sections (`sectionsRequested`) instead of unfolding its children.
   * The value is the page with those same sections, which is where it goes on
   * a phone.
   */
  sectionsRoute?: string;
  /** Screens that also light an entry with sections and are not one of its children. */
  sectionsActiveOn?: RegExp;
  /**
   * QUI-1392: identity of the entry inside its group for the panel order
   * (`RECOMMENDED_PANEL_ORDER`). Unlike `panelUiKey`, no two siblings share it,
   * and it never decides visibility.
   */
  orderKey?: string;
  /**
   * QUI-1392: the same identity in the organization sidebar, which has no order
   * of its own (`ORG_PANEL_NODES`). It is only good for hiding the entry in
   * «Mi panel».
   */
  hideKey?: string;
  badge?: string;
  action?: (item: MenuItem) => void;
  /**
   * QUI-1213 (formerly apps-f4 `accessAuditOnly`, before that
   * `alwaysVisible`): the item's real `panelUiKey` is opt-out. It shows
   * unless the user's own `panel_ui` or the store/organization ceiling says
   * `false` for it, which is exactly what the «Módulos del Panel» editor
   * displays (an absent key renders as on and every save writes it). The
   * owner skips the user layer. The URL guards apply the same rule
   * (`closedByOptOutPanel`), so a switched-off entry stays closed by link.
   */
  panelUiOptOut?: boolean;
  /**
   * QUI-1213: the owner always sees this entry, whatever their own
   * `panel_ui` or the store ceiling says. Only for the screens the owner
   * needs to manage the store and its users (Configuración → General,
   * Usuarios), so nobody can lock the owner out of undoing a block.
   */
  ownerAlwaysVisible?: boolean;
  /**
   * QUI-1228: opt-out `panel_ui` key that also closes this entry although it
   * lives in another group. «Cajas» moved from Configuración to Finanzas and
   * keeps hiding (menu and link) when `settings` is switched off for the user
   * or the store, exactly as before. The owner always passes this layer.
   */
  panelUiSectionKey?: string;
  /**
   * Opened by its permission alone: it belongs to no module that can be
   * switched off, and it stays open inside a group whose panel key is off (the
   * group then shows with nothing else). Never the landing page of a person.
   */
  permissionOnly?: boolean;
  /**
   * Whoever was given this permission opens the entry even with its module off
   * for them; it then behaves as `permissionOnly`. The store ceiling and the
   * industry still close it. Not for the owner nor the admins: they hold every
   * permission, so a module they switched off stays off.
   */
  permissionOpens?: string;
  /**
   * QUI-1392: it borrows the key of another module, so it does not hold its
   * group in the menu once everything else in it is switched off.
   */
  leavesWithGroup?: boolean;
  requiresFeature?: string;
  /**
   * Clave de panel_ui cuando el nodo viene del catálogo (no del sidebar):
   * `moduleKeyMap` está indexado por labels del sidebar y no resuelve los
   * del catálogo. Sin este campo, `catalogMenuTree()` produce un árbol
   * que `moduleKeysFor()` no puede filtrar — y el primer módulo visible
   * del catálogo crudo gana, sea quien sea el usuario (C1b real).
   * El sidebar nativo del layout no setea esto; sólo lo pone
   * `catalogMenuTree()` para los items que vienen del `STORE_MODULE_CATALOG`.
   */
  panelUiKey?: string;
  /**
   * Entrada que reúne varios módulos (agenda-unificada F1: Programación y
   * Agenda juntan Reservas y Pedidos programados). Se ve si AL MENOS UNA de
   * estas keys pasa, cada una por separado, todas las capas (panel_ui,
   * industria, plan y su precondición de ajustes). Gana sobre `panelUiKey`.
   */
  panelUiAnyOf?: string[];
  /** QUI-1532: the keys of `panelUiAnyOf` are one thing for the person: a single switch writes them all. */
  panelUiOneSwitch?: boolean;
  /**
   * QUI-1532: key that decides instead of `panelUiKey` in a store whose
   * industries do not have that one. Where they do, `panelUiKey` rules alone.
   */
  panelUiIndustryFallback?: string;
  /**
   * Restricts this menu item to organizations operating under the given scope.
   * - 'STORE': only visible when the org operates per-store.
   * - 'ORGANIZATION': only visible when the org operates consolidated at org level.
   * Omitted ⇒ visible regardless of operating_scope.
   */
  requiredOperatingScope?: 'STORE' | 'ORGANIZATION';
  /**
   * When true and the current operating scope does NOT match `requiredOperatingScope`,
   * the item is shown as disabled/locked instead of being filtered out.
   * Defaults to false (item is hidden when scope mismatches).
   */
  showLocked?: boolean;
  /**
   * Optional badge text shown next to the label when the item is locked.
   * Defaults visually to 'ORG' when omitted.
   */
  lockedBadge?: string;
  /**
   * Optional tooltip copy displayed when hovering a locked item.
   * Defaults visually to 'Disponible en modo ORGANIZATION' when omitted.
   */
  lockedTooltip?: string;
  /**
   * Restricts this menu item to organizations whose `fiscal_scope` owns the
   * fiscal domain in the current app:
   * - 'STORE': only visible when fiscal management lives at store level
   *   (STORE_ADMIN owns fiscal); ORG_ADMIN must NOT render fiscal modules.
   * - 'ORGANIZATION': only visible when fiscal management is consolidated at
   *   org level (ORG_ADMIN owns fiscal); STORE_ADMIN must NOT render anything fiscal.
   * Omitted ⇒ visible regardless of fiscal_scope.
   *
   * Decided by `AuthFacade.fiscalScope()` (organizations.fiscal_scope), independent
   * of `requiredOperatingScope` (operating_scope governs operational consolidation).
   */
  requiredFiscalScope?: 'STORE' | 'ORGANIZATION';
  /**
   * Hides the item until its fiscal area is activated. The item is only visible
   * when the area is in ACTIVE/LOCKED state (read from `AuthFacade.activeFiscalAreas()`):
   * - a concrete `FiscalArea` ('invoicing' | 'accounting' | 'payroll') gates the
   *   item on that single area being active.
   * - 'any' gates the item on at least one fiscal area being active.
   * Omitted ⇒ not gated by activation (e.g. the activation/wizard entry itself,
   * which must stay visible so the owner can activate fiscal management).
   */
  requiresFiscalArea?: FiscalArea | 'any';
  /**
   * Inverse of `requiresFiscalArea`: hides the item once the given fiscal area
   * is ACTIVE/LOCKED (present in `AuthFacade.activeFiscalAreas()`). Used by the
   * "Activar facturación electrónica" entry, reachable only while the area is
   * still being set up. 'any' hides it once at least one fiscal area is active
   * (the fiscal wizard entry, replaced then by "Operación fiscal").
   */
  hiddenWhenFiscalAreaActive?: FiscalArea | 'any';
  /**
   * C6 (Parte C): hides the item once the fiscal setup is complete
   * (`isFiscalSetupComplete(AuthFacade.fiscalStatus())`: some area ACTIVE/LOCKED,
   * none WIP, no INACTIVE area with a pending signal). Used by «Asistente
   * fiscal»; its URL keeps opening and Operación fiscal links to it.
   */
  hiddenWhenFiscalSetupComplete?: boolean;
  /**
   * Marks a fiscal setup entry (activation / wizard). The inactive-area panel
   * filter removes the fiscal keys while the area is not active, which is
   * exactly when a setup entry must show, so its key is read from the raw
   * per-app panel_ui instead (industry, store-wide and store-type ceilings
   * still apply). Only the owner or a user meeting EVERY requirement sees it
   * (the fiscal management one resolves to the current app's permission); see
   * `FISCAL_STAGE_ROUTE_GATES.setupPermissions`.
   */
  fiscalSetupPermissions?: readonly FiscalSetupRequirement[];
  /**
   * F6 (DT-1, DT-33): the item shows only to the owner or a user holding at
   * least one of these exact seed permissions. Used by the organization panel
   * fiscal modules, whose panel_ui layer is audit-only, so a user without any
   * fiscal permission sees no fiscal entry. Never invent names here.
   */
  permissionAnyOf?: readonly string[];
  /**
   * Narrow read-only route used when the fiscal owner cannot access the full
   * module yet. It never enables the emission module or changes fiscal state.
   */
  fiscalReadFallback?: { permission: string; route: string };
  /** Internal marker used only while filtering a permission-scoped fiscal fallback. */
  _fiscalReadFallbackActive?: boolean;
  /**
   * Internal metadata flag set by `MenuFilterService` when the item is rendered
   * in locked state (scope mismatch + showLocked === true). Consumers should
   * treat this as read-only — it is not meant to be set by config sites.
   */
  _locked?: boolean;
  /**
   * Internal flag set by `MenuFilterService` when the plan in force does not
   * include the module and the plan flag is on, or when an always-enforced
   * module (`flows`, `documents`) is closed by the store industries. The item
   * stays visible and navigable with a lock: the route guard opens the module
   * paywall (plan) or the industry paywall.
   */
  _planLocked?: boolean;
  /**
   * Highlight the entry only on its exact route. For a child whose route is
   * the prefix of its siblings (e.g. "Todos los flujos" at `/admin/workflows`
   * next to `/admin/workflows/inbox`), so two children are never active at once.
   */
  exactActive?: boolean;
}

@Component({
  selector: 'app-sidebar',
  standalone: true,
  imports: [VendixWebpPipe, RouterModule, IconComponent, BadgeComponent],
  template: `
    <!-- Mobile Backdrop -->
    @if (isMobile() && isMobileOpen()) {
      <div
        class="sidebar-backdrop"
        [class.sidebar-backdrop-open]="isMobileOpen()"
        (click)="closeMobileSidebar()"
        aria-hidden="true"
      ></div>
    }

    <!-- Sidebar -->
    <aside
      [class]="getSidebarClasses()"
      [attr.aria-hidden]="isMobile() && !isMobileOpen() ? 'true' : null"
      [attr.aria-label]="
        isMobile() ? 'Mobile navigation sidebar' : 'Desktop navigation sidebar'
      "
      [attr.inert]="isMobile() && !isMobileOpen() ? 'true' : null"
      role="navigation"
    >
      <!-- Mobile Close Button -->
      @if (isMobile()) {
        <button
          class="sidebar-mobile-close"
          (click)="closeMobileSidebar()"
          aria-label="Close sidebar"
        >
          <app-icon name="x" [size]="16"></app-icon>
        </button>
      }

      <!-- Logo Section -->
      <div class="sidebar-header">
        <div class="logo-container" data-ui-fixed [class.logo-placeholder]="!logoUrl()">
          @if (logoUrl()) {
            <picture class="contents">
              <source type="image/webp" [attr.srcset]="logoUrl() | vendixWebp" />
              <img
                [src]="logoUrl()"
                alt="Store logo"
                class="w-full h-full object-contain"
              />
            </picture>
          } @else {
            <app-icon
              name="store"
              [size]="20"
              class="text-primary-foreground"
            ></app-icon>
          }
        </div>
        <div class="logo-text-container">
          <h2 class="org-name">{{ title() }}</h2>
          @if (showVlink()) {
            <div class="vlink-container">
              <a
                [href]="vlinkUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="vlink"
              >
                <span class="truncate">{{ vlink() }}</span>
                <app-icon name="link-2" [size]="12"></app-icon>
              </a>
            </div>
          }
        </div>
      </div>

      <!-- Menu Items -->
      <nav class="menu-wrapper">
        @if (favorites().length) {
          <section class="menu-favorites" aria-label="Favoritos" data-testid="sidebar-favorites">
            <p class="menu-favorites-title" aria-hidden="true">
              <app-icon name="star" [size]="12"></app-icon>
              <span class="menu-text">Favoritos</span>
            </p>
            <ul class="menu-list">
              @for (item of favorites(); track item.route) {
                <li>
                  <a
                    [routerLink]="item.route"
                    routerLinkActive="active"
                    [routerLinkActiveOptions]="{ exact: !!item.exactActive }"
                    class="menu-item"
                    [attr.title]="compactTitle(item)"
                    (click)="onMenuItemClick(item)"
                  >
                    <app-icon [name]="item.icon" [size]="18" class="flex-shrink-0"></app-icon>
                    <span class="menu-text">{{ item.label }}</span>
                  </a>
                </li>
              }
            </ul>
          </section>
        }
        <ul class="menu-list">
          @for (item of menuItems(); track item.label) {
            <li>
              @if (item._locked) {
                <!-- Locked item: render as a button that redirects to the
                     operating-scope settings page; visually disabled -->
                <button
                  type="button"
                  class="menu-item menu-item-locked opacity-60 cursor-not-allowed"
                  [title]="item.lockedTooltip || defaultLockedTooltip"
                  (click)="onLockedItemClick(item)"
                >
                  <app-icon
                    [name]="item.icon"
                    [size]="item.iconSize || 18"
                    class="flex-shrink-0"
                  ></app-icon>
                  <span class="menu-text">{{ item.label }}</span>
                  <app-badge variant="info" size="xs" badgeStyle="outline">
                    {{ item.lockedBadge || defaultLockedBadge }}
                  </app-badge>
                </button>
              } @else if (item.sectionsRoute) {
                <button
                  type="button"
                  class="menu-item"
                  [class.active]="isSectionsActive(item)"
                  [attr.title]="compactTitle(item)"
                  [attr.aria-haspopup]="isMobile() ? null : 'dialog'"
                  (click)="onSectionsItemClick(item)"
                >
                  <app-icon
                    [name]="item.icon"
                    [size]="item.iconSize || 18"
                    class="flex-shrink-0"
                  ></app-icon>
                  <span class="menu-text">{{ item.label }}</span>
                  <app-icon name="layout-grid" [size]="14" class="chevron"></app-icon>
                </button>
              } @else if (!item.children) {
                <a
                  [routerLink]="item.route"
                  [queryParams]="item.queryParams || null"
                  routerLinkActive="active"
                  #rla="routerLinkActive"
                  [class.active]="rla.isActive"
                  class="menu-item"
                  [attr.title]="compactTitle(item)"
                  (click)="onMenuItemClick(item)"
                >
                  <app-icon
                    [name]="item.icon"
                    [size]="item.iconSize || 18"
                    class="flex-shrink-0"
                  ></app-icon>
                  <span class="menu-text">{{ item.label }}</span>
                  @if (item.badge) {
                    <span class="badge">{{ item.badge }}</span>
                  }
                  @if (item._planLocked) {
                    <app-icon
                      name="lock"
                      [size]="14"
                      class="menu-plan-lock flex-shrink-0 text-text-secondary"
                      title="No incluido en tu plan"
                    ></app-icon>
                  }
                </a>
              } @else {
                <button
                  (click)="toggleSubmenu(item.label)"
                  class="menu-item"
                  [attr.title]="compactTitle(item)"
                >
                  <app-icon
                    [name]="item.icon"
                    [size]="item.iconSize || 18"
                    class="flex-shrink-0"
                  ></app-icon>
                  <span class="menu-text">{{ item.label }}</span>
                  @if (item.badge) {
                    <span class="badge">{{ item.badge }}</span>
                  }
                  @if (item._planLocked) {
                    <app-icon
                      name="lock"
                      [size]="14"
                      class="menu-plan-lock flex-shrink-0 text-text-secondary"
                      title="No incluido en tu plan"
                    ></app-icon>
                  }
                  <app-icon
                    name="chevron-right"
                    [size]="14"
                    class="chevron"
                    [class.rotated]="isSubmenuOpen(item.label)"
                  ></app-icon>
                </button>
                <ul class="submenu" [class.open]="isSubmenuOpen(item.label)">
                  @for (child of item.children; track child.label) {
                    <li class="submenu-item">
                      @if (child._locked) {
                        <button
                          type="button"
                          class="submenu-item-button menu-item-locked opacity-60 cursor-not-allowed"
                          [title]="child.lockedTooltip || defaultLockedTooltip"
                          (click)="onLockedItemClick(child)"
                        >
                          <span>{{ child.label }}</span>
                          <app-badge variant="info" size="xs" badgeStyle="outline">
                            {{ child.lockedBadge || defaultLockedBadge }}
                          </app-badge>
                        </button>
                      } @else if (child.action) {
                        <button
                          (click)="child.action(child); onMenuItemClick(child)"
                          class="submenu-item-button"
                        >
                          <span>{{ child.label }}</span>
                          @if (child.badge) {
                            <span class="badge">{{ child.badge }}</span>
                          }
                        </button>
                      } @else {
                        <a
                          [routerLink]="child.route"
                          [queryParams]="child.queryParams || null"
                          routerLinkActive="active"
                          [routerLinkActiveOptions]="{ exact: !!child.exactActive }"
                          #rlaChild="routerLinkActive"
                          [class.active]="rlaChild.isActive"
                          (click)="onMenuItemClick(child)"
                        >
                          <span>{{ child.label }}</span>
                          @if (child.badge) {
                            <span class="badge">{{ child.badge }}</span>
                          }
                          @if (child._planLocked) {
                            <app-icon
                              name="lock"
                              [size]="12"
                              class="menu-plan-lock flex-shrink-0 text-text-secondary"
                              title="No incluido en tu plan"
                            ></app-icon>
                          }
                        </a>
                      }
                    </li>
                  }
                </ul>
              }
            </li>
          }
        </ul>
      </nav>

      <!-- Footer Section -->
      @if (showFooter()) {
        <div class="sidebar-footer">
          <ng-content select="[slot=footer]"></ng-content>
        </div>
      }
    </aside>
  `,
  styleUrls: ['./sidebar.component.scss'],
})
export class SidebarComponent implements AfterViewInit {
  // --- Inputs ---
  readonly menuItems = input<MenuItem[]>([]);
  /** QUI-1395: atajos de la persona, tomados de `menuItems`. Van de primeros. */
  readonly favorites = input<MenuItem[]>([]);
  readonly title = input<string>('Vendix Corp');
  readonly vlink = input<string>('vlink-slug');
  /** False hides the public-page link (apps without a public page). */
  readonly showVlink = input<boolean>(true);
  readonly domainHostname = input<string | null>(null);
  readonly logoUrl = input<string | null>(null);
  readonly collapsed = input<boolean>(false);
  readonly isOpen = input<boolean>(false);
  readonly showFooter = input<boolean>(false);
  readonly shimmer = input<boolean>(false);

  // --- Outputs ---
  readonly expandSidebar = output<void>();
  /** QUI-1395: se eligió una entrada; abrir un grupo no cuenta. */
  readonly itemChosen = output<void>();
  /** An entry with `sectionsRoute` was chosen: the layout opens its modal. */
  readonly sectionsRequested = output<MenuItem>();

  // --- Dependencies ---
  private readonly renderer = inject(Renderer2);
  private readonly elementRef = inject(ElementRef);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toastService = inject(ToastService);
  private readonly menuFilterService = inject(MenuFilterService);

  // --- State signals ---
  readonly isMobile = signal(false);
  readonly isMobileOpen = signal(false);

  // --- Locked-item defaults exposed to template ---
  protected readonly defaultLockedBadge = DEFAULT_LOCKED_BADGE;
  protected readonly defaultLockedTooltip = DEFAULT_LOCKED_TOOLTIP;

  // --- Private state ---
  private readonly currentPath = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects.split(/[?#]/)[0]),
    ),
    { initialValue: this.router.url.split(/[?#]/)[0] },
  );
  private readonly openSubmenus = signal<Set<string>>(new Set());
  private resizeListener: () => void;
  private documentClickListener?: () => void;
  private keydownListener?: () => void;
  private focusableElements: HTMLElement[] = [];

  // Getter para construir la URL del vlink
  get vlinkUrl(): string {
    const hostname = this.domainHostname();
    if (hostname) {
      // Si tenemos un hostname de dominio, construir la URL completa
      const protocol = window.location.protocol; // http: o https:
      return `${protocol}//${hostname}`;
    }
    // Fallback a la ruta relativa original
    return '/' + this.vlink();
  }

  constructor() {
    // Initialize mobile detection
    this.checkMobile();
    this.resizeListener = this.renderer.listen('window', 'resize', () => {
      this.checkMobile();
    });

    // React to collapsed input changes: clear open submenus when collapsed
    effect(() => {
      if (this.collapsed()) {
        this.openSubmenus.set(new Set());
      }
    });

    // Cleanup on destroy
    this.destroyRef.onDestroy(() => {
      if (this.resizeListener) {
        this.resizeListener();
      }
      this.removeEventListeners();
      this.removeBodyScrollLock();
    });
  }

  ngAfterViewInit(): void {
    // Setup focusable elements for accessibility
    this.updateFocusableElements();
  }

  private removeEventListeners() {
    if (this.documentClickListener) {
      this.documentClickListener();
      this.documentClickListener = undefined;
    }
    if (this.keydownListener) {
      this.keydownListener();
      this.keydownListener = undefined;
    }
  }

  private updateFocusableElements() {
    const sidebarElement =
      this.elementRef.nativeElement.querySelector('.sidebar');
    if (!sidebarElement) return;

    const focusableSelectors = [
      'button:not([disabled])',
      'a[href]',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ];

    this.focusableElements = Array.from(
      sidebarElement.querySelectorAll(focusableSelectors.join(', ')),
    ) as HTMLElement[];
  }

  private checkMobile(): void {
    const wasMobile = this.isMobile();
    this.isMobile.set(window.innerWidth < 768);

    // Close mobile sidebar if switching from mobile to desktop
    if (wasMobile && !this.isMobile() && this.isMobileOpen()) {
      this.closeMobileSidebar();
    }
  }

  getSidebarClasses(): string {
    const classes = ['sidebar'];

    // En celular el menú siempre va completo, con su pie (QUI-1395).
    if (this.collapsed() && !this.isMobile()) {
      classes.push('collapsed');
    }

    if (this.shimmer()) {
      classes.push('shimmer-active');
    }

    if (this.isMobile()) {
      classes.push('sidebar-mobile');
      if (this.isMobileOpen()) {
        classes.push('sidebar-mobile-open');
      }
    }

    return classes.join(' ');
  }

  toggleSidebarState(): void {
    if (this.isMobile()) {
      this.isMobileOpen() ? this.closeMobileSidebar() : this.openMobileSidebar();
    }
    // For desktop, the collapsed state is controlled by the parent
  }

  openMobileSidebar(): void {
    if (!this.isMobile()) return;

    this.isMobileOpen.set(true);
    this.addBodyScrollLock();

    // Delay setup of event listeners to avoid immediate triggering from event bubbling
    setTimeout(() => {
      this.setupEventListeners();
    }, 200);

    // Focus management: move focus to first focusable element
    setTimeout(() => {
      this.updateFocusableElements();
      if (this.focusableElements.length > 0) {
        this.focusableElements[0].focus();
      }
    }, 100);
  }

  closeMobileSidebar(): void {
    if (!this.isMobileOpen()) return;

    this.isMobileOpen.set(false);
    this.removeBodyScrollLock();
    this.removeEventListeners();

    // Return focus to the trigger button (hamburger menu)
    setTimeout(() => {
      const triggerButton = document.querySelector(
        '[aria-label*="menu"], button[app-icon="menu"]',
      ) as HTMLElement;
      if (triggerButton) {
        triggerButton.focus();
      }
    }, 100);
  }

  private setupEventListeners() {
    // Remove existing listeners first
    this.removeEventListeners();

    // Click outside listener
    this.documentClickListener = this.renderer.listen(
      'document',
      'click',
      this.onDocumentClick.bind(this),
    );

    // Keyboard navigation listener
    this.keydownListener = this.renderer.listen(
      'document',
      'keydown',
      this.onKeydown.bind(this),
    );
  }

  private onDocumentClick(event: MouseEvent): void {
    const sidebar = this.elementRef.nativeElement.querySelector('.sidebar');
    const target = event.target as HTMLElement;

    // Close if clicking outside the sidebar
    if (sidebar && !sidebar.contains(target) && this.isMobileOpen()) {
      this.closeMobileSidebar();
    }
  }

  private onKeydown(event: KeyboardEvent): void {
    if (!this.isMobileOpen()) return;

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        this.closeMobileSidebar();
        break;
      case 'Tab':
        this.handleTabKey(event);
        break;
    }
  }

  private handleTabKey(event: KeyboardEvent) {
    if (this.focusableElements.length === 0) return;

    const firstElement = this.focusableElements[0];
    const lastElement =
      this.focusableElements[this.focusableElements.length - 1];

    if (event.shiftKey) {
      // Shift + Tab: go backwards
      if (document.activeElement === firstElement) {
        event.preventDefault();
        lastElement.focus();
      }
    } else {
      // Tab: go forwards
      if (document.activeElement === lastElement) {
        event.preventDefault();
        firstElement.focus();
      }
    }
  }

  private addBodyScrollLock() {
    this.renderer.addClass(document.body, 'sidebar-mobile-open');
  }

  private removeBodyScrollLock() {
    this.renderer.removeClass(document.body, 'sidebar-mobile-open');
  }

  onMenuItemClick(item?: MenuItem): void {
    // Nota: el badge "Nuevo" se removió del sidebar (UX demasiado intrusiva).
    // El consumo de `new_keys` ahora se hace desde el user-dropdown banner y
    // desde la sección "Módulos del Panel" en Settings → General; un click
    // de sidebar ya no debe mermar silenciosamente ese contador.
    void item;
    this.itemChosen.emit();

    // Close mobile sidebar when menu item is clicked
    if (this.isMobile()) {
      setTimeout(() => {
        this.closeMobileSidebar();
      }, 150); // Small delay to allow navigation to start
    }
  }

  /** On a phone the sections are a full page; elsewhere, a modal. */
  onSectionsItemClick(item: MenuItem): void {
    if (this.isMobile()) {
      void this.router.navigateByUrl(item.sectionsRoute!);
      this.onMenuItemClick(item);
      return;
    }
    this.sectionsRequested.emit(item);
  }

  /** Con el menú compacto solo se ve el ícono: el nombre va al pasar el cursor. */
  protected compactTitle(item: MenuItem): string | null {
    return this.collapsed() && !this.isMobile() ? item.label : null;
  }

  /** Lit on its sections page and on the screens of its children. */
  isSectionsActive(item: MenuItem): boolean {
    const path = this.currentPath();
    if (item.sectionsActiveOn?.test(path)) return true;
    return [item.sectionsRoute, ...(item.children ?? []).map((child) => child.route)].some(
      (route) => !!route && (path === route || path.startsWith(`${route}/`)),
    );
  }

  onLockedItemClick(item?: MenuItem): void {
    const message = item?.lockedTooltip || DEFAULT_LOCKED_TOAST_MESSAGE;
    this.toastService.info(message);
    this.router.navigateByUrl(LOCKED_REDIRECT_ROUTE);
    this.onMenuItemClick();
  }

  // Nota: los helpers `isNewItem` / `hasNewChildren` / `markItemAsSeenIfNew`
  // fueron removidos junto con los badges "Nuevo" del sidebar (UX intrusiva).
  // El descubrimiento de módulos nuevos vive ahora en:
  //   - User dropdown → banner "Tienes N módulos nuevos disponibles"
  //   - Settings → General → sección "Módulos del Panel"
  // `MenuFilterService.isNewModule` / `getNewKeyForLabel` siguen disponibles
  // para esos consumidores.

  toggleSubmenu(menuLabel: string): void {
    // Auto-expand if collapsed and has children (PC only)
    if (this.collapsed() && !this.isMobile()) {
      this.expandSidebar.emit();
      // We want to open this submenu after expansion, so we add it.
      // The exclusive logic below will handle clearing others.
    }

    const current = this.openSubmenus();
    if (current.has(menuLabel)) {
      const next = new Set(current);
      next.delete(menuLabel);
      this.openSubmenus.set(next);
    } else {
      // Exclusive Accordion: Close all other submenus
      this.openSubmenus.set(new Set([menuLabel]));

      // Auto-navigate to first child with valid route
      this.navigateToFirstChild(menuLabel);
    }
  }

  private navigateToFirstChild(menuLabel: string): void {
    // Find the menu item by label
    const menuItem = this.menuItems().find((item) => item.label === menuLabel);

    if (!menuItem?.children?.length) {
      return;
    }

    // Find the first child that has a route (not an action)
    const firstChildWithRoute = menuItem.children.find(
      (child) => child.route && !child.action,
    );

    if (firstChildWithRoute?.route) {
      this.router.navigateByUrl(firstChildWithRoute.route);
    }
  }

  isSubmenuOpen(menuLabel: string): boolean {
    return this.openSubmenus().has(menuLabel);
  }
}
