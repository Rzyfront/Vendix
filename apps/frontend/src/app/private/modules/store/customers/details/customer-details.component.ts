import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../shared/components';
import {
  StickyHeaderActionButton,
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import { RecordDocumentsComponent } from '../../../../../shared/components/record-documents/record-documents.component';
import { CustomerProfileStore } from './profile/customer-profile.store';
import { canReadProfileInvoices, offersProfileBookings } from './profile/profile-access';
import { CustomerProfileHeaderComponent } from './profile/header/profile-header.component';
import { CustomerProfileActionsComponent } from './profile/header/profile-actions-bar.component';
import { CustomerProfileSidebarComponent } from './profile/sidebar/profile-sidebar.component';
import { CustomerProfileFollowUpComponent } from './profile/center/profile-follow-up.component';
import { CustomerProfileTimelineComponent } from './profile/center/profile-timeline.component';
import { CustomerProfileSummaryComponent } from './profile/center/profile-summary.component';
import { ProfileOrdersTabComponent } from './profile/tabs/profile-orders-tab.component';
import { ProfileInvoicesTabComponent } from './profile/tabs/profile-invoices-tab.component';
import { ProfileReceivablesTabComponent } from './profile/tabs/profile-receivables-tab.component';
import { ProfileBookingsTabComponent } from './profile/tabs/profile-bookings-tab.component';

export type CustomerProfileTab =
  | 'seguimiento'
  | 'pedidos'
  | 'facturas'
  | 'cartera'
  | 'reservas'
  | 'documentos';

const PROFILE_TABS: readonly CustomerProfileTab[] = [
  'seguimiento',
  'pedidos',
  'facturas',
  'cartera',
  'reservas',
  'documentos',
];

/** Below `lg` the profile is a single column (header, actions, timeline, groups). */
const DESKTOP_QUERY = '(min-width: 1024px)';

/**
 * Customer profile (QUI-1219), a HubSpot-like record: compact header with the
 * follow-up stage and the indicators, the quick actions, and three zones on
 * desktop (data | follow-up | summary). The sticky-header tabs only swap the
 * center zone (Seguimiento, Pedidos, Facturas, Cartera, Reservas, Documentos);
 * header, actions, data and summary stay. On a phone: header and actions on
 * top, then the center, then the collapsible data groups and the summary.
 *
 * All the state lives in {@link CustomerProfileStore}, provided here so every
 * zone shares one load. Legacy links (`?tab=crm`, `?tab=ubicaciones`) land on
 * Seguimiento, where the CRM and the addresses now live.
 */
@Component({
  selector: 'app-customer-details',
  standalone: true,
  providers: [CustomerProfileStore],
  imports: [
    IconComponent,
    StickyHeaderComponent,
    RecordDocumentsComponent,
    CustomerProfileHeaderComponent,
    CustomerProfileActionsComponent,
    CustomerProfileSidebarComponent,
    CustomerProfileFollowUpComponent,
    CustomerProfileTimelineComponent,
    CustomerProfileSummaryComponent,
    ProfileOrdersTabComponent,
    ProfileInvoicesTabComponent,
    ProfileReceivablesTabComponent,
    ProfileBookingsTabComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Cliente"
        [subtitle]="store.customer() ? store.displayName() : 'Cargando...'"
        icon="user"
        [showBackButton]="true"
        backRoute="/admin/customers/all"
        [badgeText]="stateBadge()"
        [badgeColor]="store.customer()?.state === 'active' ? 'green' : 'red'"
        [actions]="headerActions()"
        [tabs]="visibleTabs()"
        [activeTab]="activeTab()"
        tabsAriaLabel="Secciones de la ficha del cliente"
        (actionClicked)="onHeaderAction($event)"
        (tabChanged)="selectTab($event)"
      ></app-sticky-header>

      @if (customerId(); as id) {
        <div
          class="flex flex-col gap-3 md:gap-4"
          [style.--profile-actions-top]="headerHeight() + 'px'"
          data-testid="profile-column"
        >
          <app-customer-profile-header></app-customer-profile-header>
          <app-customer-profile-actions></app-customer-profile-actions>

          <div class="grid grid-cols-1 gap-3 md:gap-4 lg:grid-cols-12">
            <aside
              class="order-2 flex flex-col gap-3 lg:order-1 lg:col-span-3"
              [class.hidden]="isDesktop() && sideCollapsed()"
              aria-label="Datos del cliente"
              data-testid="profile-side"
            >
              <app-customer-profile-sidebar
                [collapsedByDefault]="!isDesktop()"
              ></app-customer-profile-sidebar>
            </aside>

            <section
              class="order-1 flex min-w-0 flex-col gap-3 md:gap-4 lg:order-2"
              [class.lg:col-span-6]="!sideCollapsed()"
              [class.lg:col-span-9]="sideCollapsed()"
              [attr.aria-label]="centerLabel()"
              data-testid="profile-center"
            >
              @switch (activeTab()) {
                @case ('pedidos') {
                  <app-customer-profile-orders-tab [customerId]="id"></app-customer-profile-orders-tab>
                }
                @case ('facturas') {
                  <app-customer-profile-invoices-tab [customerId]="id"></app-customer-profile-invoices-tab>
                }
                @case ('cartera') {
                  <app-customer-profile-receivables-tab [customerId]="id"></app-customer-profile-receivables-tab>
                }
                @case ('reservas') {
                  <app-customer-profile-bookings-tab [customerId]="id"></app-customer-profile-bookings-tab>
                }
                @case ('documentos') {
                  <app-record-documents subjectType="customer" [subjectId]="id"></app-record-documents>
                }
                @default {
                  <app-customer-profile-follow-up></app-customer-profile-follow-up>
                  <app-customer-profile-timeline></app-customer-profile-timeline>
                }
              }
            </section>

            <aside
              class="order-3 flex flex-col gap-3 md:gap-4 lg:col-span-3"
              aria-label="Resumen del cliente"
              data-testid="profile-summary"
            >
              <app-customer-profile-summary
                [collapsedByDefault]="!isDesktop()"
              ></app-customer-profile-summary>
            </aside>
          </div>
        </div>
      }
    </div>
  `,
})
export class CustomerDetailsComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly authFacade = inject(AuthFacade);
  protected readonly store = inject(CustomerProfileStore);

  readonly customerId = signal<number | null>(null);
  readonly activeTab = signal<CustomerProfileTab>('seguimiento');
  /** Desktop only: the data column folds so the follow-up gets the room. */
  readonly sideCollapsed = signal(false);
  /** Follows the viewport: the fold only applies on desktop. */
  readonly isDesktop = signal(true);
  /**
   * Height of the sticky header (it wraps on a phone and carries the tabs):
   * the quick actions stick right below it (r5 H2).
   */
  readonly headerHeight = signal(0);
  private readonly stickyHeader = viewChild(StickyHeaderComponent, { read: ElementRef });

  private readonly can = (permission: string) =>
    this.authFacade.isOwner() || this.authFacade.hasPermission(permission);

  private readonly profileTabs: StickyHeaderTab[] = [
    { id: 'seguimiento', label: 'Seguimiento', icon: 'history' },
    { id: 'pedidos', label: 'Pedidos', icon: 'shopping-cart' },
    { id: 'facturas', label: 'Facturas', icon: 'receipt' },
    { id: 'cartera', label: 'Cartera', icon: 'wallet' },
    { id: 'reservas', label: 'Reservas', icon: 'calendar' },
    { id: 'documentos', label: 'Documentos', icon: 'folder-open' },
  ];

  /** A tab only shows when its module can be read; Cartera holds the wallet too. */
  readonly visibleTabs = computed<StickyHeaderTab[]>(() =>
    this.profileTabs.filter((tab) => {
      switch (tab.id) {
        case 'pedidos':
          return this.can('store:orders:read');
        case 'facturas':
          return canReadProfileInvoices(this.authFacade);
        case 'reservas':
          return offersProfileBookings(this.authFacade);
        default:
          return true;
      }
    }),
  );

  protected readonly centerLabel = computed(
    () => this.profileTabs.find((tab) => tab.id === this.activeTab())?.label ?? 'Seguimiento',
  );

  protected readonly stateBadge = computed(() => {
    const state = this.store.customer()?.state;
    return state === 'active' ? 'Activo' : state === 'inactive' ? 'Inactivo' : '';
  });

  // Deep-link to the member profile (Membership Suite). Only shown for
  // `gym`-industry stores; the destination page is also gated by the
  // store:memberships:read permission and the memberships panel_ui
  // visibility.
  readonly gymProfileActions = computed<StickyHeaderActionButton[]>(() =>
    this.customerId() != null && this.authFacade.isGym()
      ? [
          {
            id: 'gym-profile',
            label: 'Perfil de socio (gimnasio)',
            icon: 'dumbbell',
            variant: 'outline',
          },
        ]
      : [],
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    ...(this.isDesktop() && this.customerId() != null
      ? [
          {
            id: 'toggle-side',
            label: this.sideCollapsed() ? 'Mostrar datos' : 'Ocultar datos',
            icon: this.sideCollapsed() ? 'panel-left-open' : 'panel-left-close',
            variant: 'ghost' as const,
          },
        ]
      : []),
    ...this.gymProfileActions(),
  ]);

  constructor() {
    this.watchViewport();
    afterNextRender(() => this.watchHeaderHeight());
    this.route.queryParamMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.activeTab.set(this.resolveTab(params.get('tab')));
    });

    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const id = params.get('id');
      if (!id) return;
      const customerId = parseInt(id, 10);
      this.customerId.set(customerId);
      this.store.load(customerId);
    });
  }

  private watchViewport(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(DESKTOP_QUERY);
    this.isDesktop.set(query.matches);
    const onChange = (event: MediaQueryListEvent) => this.isDesktop.set(event.matches);
    query.addEventListener('change', onChange);
    this.destroyRef.onDestroy(() => query.removeEventListener('change', onChange));
  }

  private watchHeaderHeight(): void {
    const element = this.stickyHeader()?.nativeElement as HTMLElement | undefined;
    if (!element) return;
    this.headerHeight.set(element.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => this.headerHeight.set(element.offsetHeight));
    observer.observe(element);
    this.destroyRef.onDestroy(() => observer.disconnect());
  }

  /** Unknown or legacy values (`crm`, `ubicaciones`, `info`) open Seguimiento. */
  resolveTab(tab: string | null): CustomerProfileTab {
    const wanted = (PROFILE_TABS as readonly string[]).includes(tab ?? '')
      ? (tab as CustomerProfileTab)
      : 'seguimiento';
    return this.visibleTabs().some((visible) => visible.id === wanted) ? wanted : 'seguimiento';
  }

  selectTab(tab: string): void {
    const next = this.resolveTab(tab);
    this.activeTab.set(next);
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { tab: next === 'seguimiento' ? null : next },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'toggle-side') {
      this.sideCollapsed.update((collapsed) => !collapsed);
      return;
    }
    if (actionId === 'gym-profile' && this.customerId() != null) {
      this.router.navigate(['/admin/memberships/members/profile', this.customerId()]);
    }
  }
}
