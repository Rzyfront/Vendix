import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet, type UrlTree } from '@angular/router';
import { filter, map } from 'rxjs';

import {
  StickyHeaderComponent,
  type StickyHeaderTab,
} from '../../../../../../../shared/components/sticky-header/sticky-header.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { importStatusBadge } from '../../components/import-status-badge/import-status-badge';
import { IMPORT_COMMON_COPY } from '../../constants/copy/common';
import {
  IMPORTS_BASE_ROUTE,
  IMPORTS_HISTORY_ROUTE,
  IMPORTS_SETTINGS_ROUTE,
  type ImportReturnTarget,
  parseImportReturn,
} from '../../constants/import-return';
import { IMPORT_CLOSING_STATUSES } from '../../state/import-run-screen';
import { ImportRunStore } from '../../state/import-run.store';

/** Where the person is inside the importer. */
export type ImportsSection = 'new' | 'history' | 'run';

/** The two tabs of the header, in order (§14.2). */
export const IMPORTS_TABS: readonly StickyHeaderTab[] = [
  {
    id: 'new',
    label: IMPORT_COMMON_COPY.tabNew,
    shortLabel: IMPORT_COMMON_COPY.tabNewShort,
    icon: 'upload-cloud',
    route: `${IMPORTS_BASE_ROUTE}/new`,
  },
  {
    id: 'history',
    label: IMPORT_COMMON_COPY.tabHistory,
    icon: 'history',
    route: IMPORTS_HISTORY_ROUTE,
  },
];

/** What opens «Historial» to someone who does not import. */
const HISTORY_PERMISSIONS: readonly string[] = [IMPORT_PERMISSIONS.read, 'store:bulk_uploads:read'];

/** First segment under the importer base (`new`, `history`, a `public_id` or none). */
function importsChildOf(url: string, parseUrl: (url: string) => UrlTree): string | undefined {
  const segments = parseUrl(url).root.children['primary']?.segments.map((segment) => segment.path) ?? [];
  const base = IMPORTS_BASE_ROUTE.split('/').filter(Boolean);
  return segments[base.length];
}

export function importsSectionOf(url: string, parseUrl: (url: string) => UrlTree): ImportsSection {
  const child = importsChildOf(url, parseUrl);
  if (child === 'history') return 'history';
  if (child === undefined || child === 'new') return 'new';
  return 'run';
}

/**
 * Shell of «Importación inteligente» (ODD §14.2; replaces the F0
 * `app-module-tabs-shell`, which fixed title, icon and back arrow from the
 * route and marked the first tab when none matched). Header with the status
 * badge, the active tab by state and the back arrow to the `return` list,
 * split into route + query params; without a valid return, the history.
 * Provides the import state, so it survives `new` → `:public_id`.
 */
@Component({
  selector: 'app-imports-shell',
  standalone: true,
  imports: [RouterOutlet, StickyHeaderComponent],
  providers: [ImportRunStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block w-full' },
  template: `
    <section class="flex min-h-full w-full flex-col gap-4">
      <app-sticky-header
        [title]="copy.moduleTitle"
        icon="upload-cloud"
        variant="glass"
        [showBackButton]="true"
        [backRoute]="back().route"
        [backQueryParams]="back().queryParams"
        [backExplicit]="backExplicit()"
        [tabs]="tabs()"
        [activeTab]="activeTab()"
        [tabsAriaLabel]="copy.tabsAriaLabel"
        [badgeText]="badge()?.label ?? ''"
        [badgeVariant]="badge()?.variant ?? null"
        [badgeIcon]="badge()?.icon ?? ''"
        [badgeOnMobile]="true"
      />
      <div class="w-full px-1 pb-4 md:px-0">
        <router-outlet />
      </div>
    </section>
  `,
})
export class ImportsShellComponent {
  private readonly router = inject(Router);
  private readonly auth = inject(AuthFacade);
  readonly store = inject(ImportRunStore);

  readonly copy = IMPORT_COMMON_COPY;
  /**
   * Reads the history and cannot import (`store:imports:read` or
   * `store:bulk_uploads:read` without `store:imports:use`): no «Nueva
   * importación», which the server would refuse (§5.5).
   */
  readonly readOnly = computed(
    () =>
      !this.auth.isOwner() &&
      !this.auth.hasPermission(IMPORT_PERMISSIONS.use) &&
      HISTORY_PERMISSIONS.some((permission) => this.auth.hasPermission(permission)),
  );
  readonly tabs = computed(() => IMPORTS_TABS.filter((tab) => tab.id !== 'new' || !this.readOnly()));

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  readonly section = computed(() => importsSectionOf(this.url(), (url) => this.router.parseUrl(url)));

  /**
   * The run of the current URL (none on `new` and `history`). While another
   * run is loading, the previous one is not shown in the tab nor the badge.
   */
  private readonly view = computed(() => {
    if (this.section() !== 'run') return null;
    const publicId = importsChildOf(this.url(), (url) => this.router.parseUrl(url));
    const view = this.store.view();
    return view && view.public_id === publicId ? view : null;
  });

  readonly activeTab = computed(() => {
    const section = this.section();
    if (section !== 'run') return section;
    if (this.readOnly()) return 'history';
    const status = this.view()?.status;
    return status && IMPORT_CLOSING_STATUSES.includes(status) ? 'history' : 'new';
  });

  readonly badge = computed(() => {
    const view = this.view();
    return view ? importStatusBadge(view) : null;
  });

  /**
   * `return` of the URL, else the one this visit kept; invalid → history.
   * On «Historial» itself the fallback is the settings page, so the arrow
   * never stays on the same page.
   */
  private readonly returnTarget = computed<ImportReturnTarget | null>(() => {
    const fromUrl = this.router.parseUrl(this.url()).queryParams['return'];
    const parse = (url: string) => this.router.parseUrl(url);
    return parseImportReturn(fromUrl, parse) ?? parseImportReturn(this.store.returnTo(), parse);
  });

  readonly back = computed<ImportReturnTarget>(() => {
    const fallback = this.section() === 'history' ? IMPORTS_SETTINGS_ROUTE : IMPORTS_HISTORY_ROUTE;
    return this.returnTarget() ?? { route: fallback, queryParams: {} };
  });

  /**
   * QUI-1374: «Atrás» goes to the real previous screen; a valid `return` was
   * asked by the list that opened the importer, so it wins over that path
   * (the steps `new` → `:public_id` are different screens of the path).
   */
  readonly backExplicit = computed(() => this.returnTarget() !== null);

  constructor() {
    effect(() => {
      if (this.readOnly() && this.section() === 'new') {
        void this.router.navigate([IMPORTS_HISTORY_ROUTE], { replaceUrl: true });
      }
    });
  }
}
