import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map, startWith } from 'rxjs';

import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { EMBEDDED_FRAME } from '../../../../../../shared/components/sticky-header/embedded-frame.token';
import { TAX_SETUP_TABS } from './tax-setup.routes';

/**
 * QUI-1228 (P2) · Impuestos, numeraciones and retenciones in one place of
 * Facturación, without the figures and headers of their own modules.
 */
@Component({
  selector: 'app-tax-setup-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, ScrollableTabsComponent],
  providers: [{ provide: EMBEDDED_FRAME, useValue: true }],
  host: { class: 'flex flex-col gap-4' },
  template: `
    @if (tabs().length > 1) {
      <app-scrollable-tabs
        [tabs]="tabs()"
        [activeTab]="activeTab()"
        panelId="tax-setup-panel"
        ariaLabel="Impuestos y numeración"
        (tabChange)="open($event)"
      />
    }
    <div
      id="tax-setup-panel"
      class="embedded-frame"
      [attr.role]="tabs().length > 1 ? 'tabpanel' : null"
      [attr.aria-labelledby]="tabs().length > 1 ? 'tax-setup-panel-tab-' + activeTab() : null"
    >
      <router-outlet />
    </div>
  `,
})
export class TaxSetupPageComponent {
  private readonly router = inject(Router);
  private readonly menuFilter = inject(MenuFilterService);

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      startWith(null),
      map(() => this.router.url.split(/[?#]/)[0]),
    ),
    { initialValue: this.router.url.split(/[?#]/)[0] },
  );

  protected readonly tabs = computed(() =>
    TAX_SETUP_TABS.filter(
      (tab) => tab.id === 'numeraciones' || this.menuFilter.canOpenFiscalRoute(tab.source, 'store'),
    ).map((tab) => ({ ...tab })),
  );
  protected readonly activeTab = computed(
    () =>
      TAX_SETUP_TABS.find((tab) => tab.id !== 'numeraciones' && this.url().startsWith(tab.route))?.id ??
      'numeraciones',
  );

  protected open(id: string): void {
    const route = TAX_SETUP_TABS.find((tab) => tab.id === id)?.route;
    if (route) void this.router.navigateByUrl(route);
  }
}
