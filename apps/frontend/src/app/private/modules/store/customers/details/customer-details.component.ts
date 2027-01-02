import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import {
  StickyHeaderActionButton,
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import { RecordDocumentsComponent } from '../../../../../shared/components/record-documents/record-documents.component';
import { CustomerPreviousPurchasesComponent } from './customer-previous-purchases.component';
import { CustomerProfileStore } from './profile/customer-profile.store';
import { canReadProfileInvoices, offersProfileBookings } from './profile/profile-access';
import { CustomerProfileHeaderComponent } from './profile/header/profile-header.component';
import { CustomerProfileSidebarComponent } from './profile/sidebar/profile-sidebar.component';
import { CustomerProfileFollowUpComponent } from './profile/center/profile-follow-up.component';
import { CustomerProfileCampaignsComponent } from './profile/center/profile-campaigns.component';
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

/** Below `lg` the profile is a single column (header, then the tab, then the data). */
const DESKTOP_QUERY = '(min-width: 1024px)';

/** Nearest ancestor that scrolls (the layout's `main`); null means the viewport. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * Customer profile (QUI-1219, compacted in QUI-1250), a HubSpot-like record:
 * ONE header card with identity, contact, stage, «Editar», quick actions and
 * the indicator strip; below it TWO columns on desktop: the tab content
 * (Seguimiento, Pedidos, Facturas, Cartera, Reservas, Documentos) and one
 * data panel with collapsible sections. What the header shows (contact,
 * totals, last contact, origin) is not repeated below. On a phone: header,
 * then the tab content, then the data panel (folded).
 *
 * The sticky bar is navigation only: back, tabs and a title that reads
 * «Cliente» while the header is on screen and the customer's name once it
 * scrolls away (no second «Activo», no duplicated name).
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
    StickyHeaderComponent,
    RecordDocumentsComponent,
    CustomerProfileHeaderComponent,
    CustomerProfileSidebarComponent,
    CustomerProfileFollowUpComponent,
    CustomerProfileCampaignsComponent,
    CustomerPreviousPurchasesComponent,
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
        [title]="barTitle()"
        icon="user"
        [showBackButton]="true"
        backRoute="/admin/customers/all"
        [actions]="headerActions()"
        [tabs]="visibleTabs()"
        [activeTab]="activeTab()"
        tabsAriaLabel="Secciones de la ficha del cliente"
        (actionClicked)="onHeaderAction($event)"
        (tabChanged)="selectTab($event)"
      ></app-sticky-header>

      @if (customerId(); as id) {
        <div class="flex flex-col gap-3" data-testid="profile-column">
          <app-customer-profile-header></app-customer-profile-header>

          <div class="grid grid-cols-1 items-start gap-3 lg:grid-cols-12">
            <section
              class="flex min-w-0 flex-col gap-3 lg:col-span-8"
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
                  <app-customer-profile-campaigns [customerId]="id"></app-customer-profile-campaigns>
                  <!-- What they bought in the previous system: only shows with its permission and with something in it. -->
                  <app-customer-previous-purchases [customerId]="id"></app-customer-previous-purchases>
                  <app-customer-profile-timeline></app-customer-profile-timeline>
                }
              }
            </section>

            <!--
              One panel, not a stack of cards: its sections draw a top hairline
              each; the -mt-px wrapper tucks the first one under the panel border.
              No overflow-hidden: the «Responsable» results list is absolute and
              would be cut by the edge of the panel.
            -->
            <aside
              class="min-w-0 overflow-visible rounded-2xl border border-border bg-surface lg:col-span-4"
              aria-label="Datos del cliente"
              data-testid="profile-side"
            >
              <div class="-mt-px">
                <app-customer-profile-sidebar
                  [collapsedByDefault]="!isDesktop()"
                ></app-customer-profile-sidebar>
                <app-customer-profile-summary></app-customer-profile-summary>
              </div>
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
  /** Follows the viewport: on a phone the data sections start folded. */
  readonly isDesktop = signal(true);
  /** Whether the profile header (with the name) is on screen. */
  readonly identityInView = signal(true);
  /** Current height of the sticky bar, which covers the top of the scrolling area. */
  private readonly barHeight = signal(0);
  private readonly stickyHeader = viewChild(StickyHeaderComponent, { read: ElementRef });
  private readonly profileHeader = viewChild(CustomerProfileHeaderComponent, { read: ElementRef });

  /**
   * «Cliente» while the header shows the name; the name once the header
   * scrolls under the bar, so the person always knows whose record it is
   * without the name being printed twice on screen (QUI-1250 S6).
   */
  readonly barTitle = computed(() =>
    this.identityInView() || !this.store.customer() ? 'Cliente' : this.store.displayName(),
  );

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

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => this.gymProfileActions());

  constructor() {
    this.watchViewport();
    this.watchBarHeight();
    this.watchIdentity();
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

  /**
   * Watches the profile header against the scrolling area of the layout minus
   * the sticky bar: it counts as out of view once it has fully scrolled under
   * the bar, whose height is followed (its tabs wrap on a phone). Without
   * IntersectionObserver (old browsers) the title stays «Cliente».
   */
  private watchIdentity(): void {
    effect((onCleanup) => {
      const element = this.profileHeader()?.nativeElement as HTMLElement | undefined;
      if (!element || typeof IntersectionObserver === 'undefined') {
        this.identityInView.set(true);
        return;
      }
      const observer = new IntersectionObserver(
        ([entry]) => this.identityInView.set(entry?.isIntersecting ?? true),
        { root: scrollParent(element), rootMargin: `-${this.barHeight()}px 0px 0px 0px`, threshold: 0 },
      );
      observer.observe(element);
      onCleanup(() => observer.disconnect());
    });
  }

  private watchBarHeight(): void {
    effect((onCleanup) => {
      const bar = this.stickyHeader()?.nativeElement as HTMLElement | undefined;
      if (!bar) return;
      this.barHeight.set(bar.offsetHeight);
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => this.barHeight.set(bar.offsetHeight));
      observer.observe(bar);
      onCleanup(() => observer.disconnect());
    });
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
    if (actionId === 'gym-profile' && this.customerId() != null) {
      this.router.navigate(['/admin/memberships/members/profile', this.customerId()]);
    }
  }
}
