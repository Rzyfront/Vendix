import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  ActivatedRoute,
  NavigationEnd,
  Router,
  RouterModule,
} from '@angular/router';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { filter, map, startWith } from 'rxjs/operators';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { OrgFiscalPlanNoticeComponent } from '../shared/components/org-fiscal-plan-notice.component';
import { OrgFiscalSetupNoticeComponent } from '../shared/components/org-fiscal-setup-notice.component';
import {
  OrgEstablishmentSelection,
  OrgFiscalScopeSelectorComponent,
} from '../shared/components/org-fiscal-scope-selector.component';
import {
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../shared/components/sticky-header/sticky-header.component';

/**
 * Org-scoped accounting shell.
 * Owns a persistent sticky-header whose tabs centralize the read-only
 * consolidated accounting sub-pages (/api/organization/accounting/*) under a
 * single `<router-outlet>` — mirrors the store accounting shell, including its
 * super-tab architecture: Configuración (mapeos), Cartera (dashboard + CxC +
 * CxP + vencimientos) and Impuestos (retenciones / exógena / ICA) group their
 * sub-pages with internal sub-navigation via the shared
 * `AccountingSubTabsShellComponent`; legacy flat routes redirect to the new
 * nested paths. The org sidebar can collapse "Contabilidad" to a single leaf,
 * and the fiscal-scope selector stays mounted across every tab to filter by
 * store.
 */
@Component({
  selector: 'vendix-org-accounting',
  standalone: true,
  imports: [
    RouterModule,
    OrgFiscalScopeSelectorComponent,
    OrgFiscalPlanNoticeComponent,
    OrgFiscalSetupNoticeComponent,
    StickyHeaderComponent,
  ],
  template: `
    <section class="org-accounting-shell">
      <app-sticky-header
        title="Contabilidad"
        subtitle="Vista consolidada"
        icon="book-open"
        variant="glass"
        [showBackButton]="true"
        backRoute="/admin/fiscal"
        [tabs]="tabs()"
        [activeTab]="activeTabId()"
        tabsAriaLabel="Secciones de contabilidad"
        (tabChanged)="onTabChanged($event)"
      ></app-sticky-header>

      <app-org-fiscal-scope-selector
        [selectedStoreId]="selectedStoreId()"
        [offerNoEstablishment]="offersNoEstablishment()"
        [offerManagementConsolidated]="isReportsTab()"
        (establishmentChange)="onFiscalStoreChange($event)"
      />

      @if (!awaitingStore()) {
        <app-org-fiscal-plan-notice family="auto_accounting" [storeId]="selectedStoreNumber()" />
        <!-- F4-R9: light setup band under the plan notice (F4-R13). -->
        <app-org-fiscal-setup-notice area="accounting" [storeId]="selectedStoreNumber()" />
      }

      <div class="org-accounting-shell__body">
        @if (!awaitingStore()) {
          <router-outlet></router-outlet>
        }
      </div>
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
        width: 100%;
      }

      .org-accounting-shell {
        width: 100%;
        min-height: 100%;
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }

      .org-accounting-shell__body {
        width: 100%;
      }
    `,
  ],
})
export class OrgAccountingComponent {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthFacade);

  readonly selectedStoreId = signal<OrgEstablishmentSelection>(null);
  readonly selectedStoreNumber = computed(() => {
    const id = this.selectedStoreId();
    return typeof id === 'number' ? id : null;
  });

  /**
   * F6-R2: under fiscal_scope STORE every request carries `store_id`, so the
   * tabs wait for the selector to pick a store instead of firing without it.
   * F9-R1: the reports also read «Consolidación (de gestión)» without a store.
   */
  readonly awaitingStore = computed(
    () =>
      this.auth.fiscalScope() === 'STORE' &&
      this.selectedStoreId() === null &&
      !this.isReportsTab(),
  );

  readonly tabs = computed<StickyHeaderTab[]>(() => TAB_DEFINITIONS);

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
      startWith(this.router.url),
    ),
    { initialValue: this.router.url },
  );

  readonly activeTabId = computed<string>(() => {
    const url = this.currentUrl().split('?')[0];
    const match = TAB_DEFINITIONS.find((tab) => {
      const route = typeof tab.route === 'string' ? tab.route : '';
      return route && (url === route || url.startsWith(`${route}/`));
    });
    return match?.id ?? TAB_DEFINITIONS[0]?.id ?? '';
  });

  readonly isReportsTab = computed(() => this.activeTabId() === 'reports');
  /** F9-R2: only the journal and the reports read «Sin establecimiento». */
  readonly offersNoEstablishment = computed(() =>
    ESTABLISHMENT_TABS.has(this.activeTabId()),
  );

  constructor() {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const raw = params.get('store_id');
        if (raw === 'none') {
          this.selectedStoreId.set('none');
          return;
        }
        const storeId = raw ? Number(raw) : null;
        this.selectedStoreId.set(Number.isFinite(storeId) ? storeId : null);
      });
  }

  onTabChanged(tabId: string): void {
    const target = TAB_DEFINITIONS.find((tab) => tab.id === tabId);
    const route = typeof target?.route === 'string' ? target.route : null;
    if (route) {
      const storeId = this.selectedStoreId();
      // «Sin establecimiento» only travels to the views that read it.
      const carried =
        storeId === 'none' && !ESTABLISHMENT_TABS.has(tabId) ? null : storeId;
      void this.router.navigate([route], {
        queryParams: carried ? { store_id: carried } : {},
      });
    }
  }

  onFiscalStoreChange(storeId: OrgEstablishmentSelection): void {
    this.selectedStoreId.set(storeId);
    this.syncStoreQueryParam(storeId);
  }

  private syncStoreQueryParam(storeId: OrgEstablishmentSelection): void {
    this.router.navigate([], {
      queryParams: { store_id: storeId || null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}

/** Views that read «Sin establecimiento (organización)» (F9-R2). */
const ESTABLISHMENT_TABS = new Set(['journal-entries', 'reports']);

const TAB_DEFINITIONS: StickyHeaderTab[] = [
  {
    id: 'chart-of-accounts',
    label: 'Plan de Cuentas',
    shortLabel: 'Cuentas',
    icon: 'list-tree',
    route: '/admin/accounting/chart-of-accounts',
  },
  {
    id: 'journal-entries',
    label: 'Asientos',
    shortLabel: 'Asientos',
    icon: 'book-open',
    route: '/admin/accounting/journal-entries',
  },
  {
    id: 'reports',
    label: 'Reportes',
    shortLabel: 'Reportes',
    icon: 'bar-chart',
    route: '/admin/accounting/reports',
  },
  {
    id: 'fiscal-periods',
    label: 'Períodos',
    shortLabel: 'Períodos',
    icon: 'calendar-days',
    route: '/admin/accounting/fiscal-periods',
  },
  {
    id: 'consolidation',
    label: 'Consolidación',
    shortLabel: 'Consol.',
    icon: 'layers',
    route: '/admin/accounting/consolidation',
  },
  {
    id: 'configuration',
    label: 'Configuración',
    shortLabel: 'Config.',
    icon: 'settings',
    route: '/admin/accounting/configuration',
  },
  {
    id: 'cartera',
    label: 'Cartera',
    shortLabel: 'Cartera',
    icon: 'wallet',
    route: '/admin/accounting/cartera',
  },
  {
    id: 'taxes',
    label: 'Impuestos',
    shortLabel: 'Impuestos',
    icon: 'percent',
    route: '/admin/accounting/taxes',
  },
];
