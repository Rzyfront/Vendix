import { Component, DestroyRef, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import {
  VexiUiHost,
  VexiUiHostRegistry,
} from '../../../../core/services/vexi-ui-host.registry';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map, startWith } from 'rxjs/operators';
import { Store } from '@ngrx/store';

import {
  loadAccounts,
  loadFiscalPeriods,
} from './state/actions/accounting.actions';
import {
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../shared/components/sticky-header/sticky-header.component';
import { FiscalModuleNoticeComponent } from '../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { MappingsSuspenseNoticeComponent } from './components/shared/mappings-suspense-notice.component';

/**
 * Accounting module shell. Owns a persistent sticky-header with 11 single-purpose
 * tabs under one `<router-outlet>`. Grouped functions live in super-tabs with
 * internal sub-navigation (see `AccountingSubTabsShellComponent`):
 * Configuración (mapeos + flujos),
 * and Retenciones y declaraciones (retenciones / exógena / tarifas ICA — lazy sub-modules mounted
 * as children in `accounting.routes.ts`). Navigating between tabs keeps this
 * header mounted; legacy flat routes redirect to the new nested paths.
 */
@Component({
  selector: 'vendix-accounting',
  standalone: true,
  imports: [
    CommonModule,
    RouterOutlet,
    StickyHeaderComponent,
    FiscalModuleNoticeComponent,
    MappingsSuspenseNoticeComponent,
  ],
  template: `
    <section class="accounting-shell">
      <app-sticky-header
        title="Contabilidad"
        subtitle="Contabilidad"
        icon="book-open"
        variant="glass"
        [showBackButton]="true"
        backRoute="/admin/fiscal"
        [tabs]="tabs()"
        [activeTab]="activeTabId()"
        tabsAriaLabel="Secciones de contabilidad"
        (tabChanged)="onTabChanged($event)"
      ></app-sticky-header>

      <!-- F4-R1, F4-R6 (R4 · DT-19): the automatic accounting notice on every
           tab, replacing the Flujos banner; its data-testid stays as alias. -->
      @if (autoAccountingBlocked()) {
        <div class="contents" data-testid="auto-accounting-plan-banner">
          <app-fiscal-module-notice kind="plan" family="auto_accounting" />
        </div>
      }
      <!-- F4-R7, F5-R15: light setup band under the plan notice (F4-R13). -->
      <app-fiscal-module-notice kind="setup" area="accounting" scope="store" />
      <!-- One line, inside Contabilidad only: concepts posting to «Partidas por
           Clasificar» until their account is chosen in Mapeos. -->
      <app-mappings-suspense-notice />

      <div class="accounting-shell__body">
        <router-outlet></router-outlet>
      </div>
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
        width: 100%;
      }

      .accounting-shell {
        width: 100%;
        min-height: 100%;
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }

      .accounting-shell__body {
        width: 100%;
      }
    `,
  ],
})
export class AccountingComponent {
  private readonly store = inject(Store);
  private readonly router = inject(Router);
  private readonly vexiHosts = inject(VexiUiHostRegistry);
  private readonly destroyRef = inject(DestroyRef);
  private readonly accessGate = inject(AccessGateService);

  /** Only an explicit `false` (plan in force without the switch) shows it. */
  readonly autoAccountingBlocked = computed(
    () => this.accessGate.planSwitch('auto_accounting_enabled') === false,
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

  constructor() {
    this.vexiHosts.register(this.vexiHostAdapter);
    this.destroyRef.onDestroy(() =>
      this.vexiHosts.unregister(this.vexiHostAdapter),
    );

    this.store.dispatch(loadAccounts());
    this.store.dispatch(loadFiscalPeriods());
  }

  // ── Host de Vexi (G8) ─────────────────────────────────────────────────
  //
  // Read-only by design: accounting entries, mappings and periods are
  // created through validated flows and agent write tools with previews —
  // never by driving this shell. `readScreen` names the active tab so Vexi
  // can say where the person stands; `refresh` reloads the shell's own
  // reference data.
  private readonly vexiHostAdapter: VexiUiHost = {
    vexiModuleKey: 'accounting',
    readScreen: () => {
      const active =
        TAB_DEFINITIONS.find((tab) => tab.id === this.activeTabId()) ??
        TAB_DEFINITIONS[0];
      return {
        module_key: 'accounting',
        title: 'Contabilidad',
        filters: { tab: this.activeTabId() },
        notes: active
          ? `La persona está en la pestaña "${active.label}" de Contabilidad. Esta pantalla es de solo lectura para Vexi: los asientos y mapeos se hacen por sus propios flujos.`
          : 'La persona está en Contabilidad.',
      };
    },
    refresh: () => {
      this.store.dispatch(loadAccounts());
      this.store.dispatch(loadFiscalPeriods());
      return {
        status: 'ok' as const,
        message: 'Recargué las cuentas y los períodos.',
      };
    },
  };

  onTabChanged(tabId: string): void {
    const target = TAB_DEFINITIONS.find((tab) => tab.id === tabId);
    const route = typeof target?.route === 'string' ? target.route : null;
    if (route) {
      void this.router.navigateByUrl(route);
    }
  }
}

const TAB_DEFINITIONS: StickyHeaderTab[] = [
  {
    id: 'chart-of-accounts',
    label: 'Catálogo de cuentas (PUC)',
    shortLabel: 'Cuentas',
    icon: 'list-tree',
    route: '/admin/accounting/chart-of-accounts',
  },
  {
    id: 'journal-entries',
    label: 'Movimientos contables',
    shortLabel: 'Movim.',
    icon: 'book-open',
    route: '/admin/accounting/journal-entries',
  },
  {
    id: 'fiscal-periods',
    label: 'Meses contables',
    shortLabel: 'Meses',
    icon: 'calendar-days',
    route: '/admin/accounting/fiscal-periods',
  },
  {
    id: 'configuration',
    label: 'Contabilización automática',
    shortLabel: 'Automática',
    icon: 'settings',
    route: '/admin/accounting/configuration',
  },
  {
    id: 'taxes',
    label: 'Retenciones y declaraciones',
    shortLabel: 'Ret. y decl.',
    icon: 'percent',
    route: '/admin/accounting/taxes',
  },
  {
    id: 'bank-reconciliation',
    label: 'Bancos',
    shortLabel: 'Bancos',
    icon: 'banknote',
    route: '/admin/accounting/bank-reconciliation',
  },
  {
    id: 'fixed-assets',
    label: 'Activos fijos',
    shortLabel: 'Activos',
    icon: 'building-2',
    route: '/admin/accounting/fixed-assets',
  },
  {
    id: 'budgets',
    label: 'Presupuestos',
    shortLabel: 'Presup.',
    icon: 'piggy-bank',
    route: '/admin/accounting/budgets',
  },
  // No 'consolidation' tab: the consolidated view is seen only from the
  // organization panel (R2 / F9-R10); the store API answers 403.
  {
    id: 'reports',
    label: 'Reportes',
    shortLabel: 'Reportes',
    icon: 'bar-chart-3',
    route: '/admin/accounting/reports',
  },
];
