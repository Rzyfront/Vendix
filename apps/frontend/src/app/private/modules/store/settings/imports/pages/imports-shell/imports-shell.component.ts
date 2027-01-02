import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet, type UrlTree } from '@angular/router';
import { filter, map } from 'rxjs';

import type { StickyHeaderTab } from '../../../../../../../shared/components/sticky-header/sticky-header.component';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { importStatusBadge } from '../../components/import-status-badge/import-status-badge';
import { ImportsHeaderComponent } from '../../components/imports-header/imports-header.component';
import { IMPORT_ARCHIVE_COPY } from '../../constants/copy/archive';
import { IMPORT_COMMON_COPY } from '../../constants/copy/common';
import {
  IMPORTS_ARCHIVE_ROUTE,
  IMPORTS_BASE_ROUTE,
  IMPORTS_HISTORY_ROUTE,
  IMPORTS_SETTINGS_ROUTE,
  type ImportReturnTarget,
  parseImportReturn,
} from '../../constants/import-return';
import { IMPORT_CLOSING_STATUSES, type ImportScreenInfo, importScreenFor } from '../../state/import-run-screen';
import { ImportRunStore } from '../../state/import-run.store';

/** Where the person is inside the importer. */
export type ImportsSection = 'new' | 'history' | 'archive' | 'run';

/** The tabs of the header, in order (§14.2, §18.5). */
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
  {
    id: 'archive',
    label: IMPORT_COMMON_COPY.tabArchive,
    shortLabel: IMPORT_COMMON_COPY.tabArchiveShort,
    icon: 'archive',
    route: IMPORTS_ARCHIVE_ROUTE,
  },
];

/** What opens «Historial» to someone who does not import. */
const HISTORY_PERMISSIONS: readonly string[] = [IMPORT_PERMISSIONS.read, 'store:bulk_uploads:read'];

/** First segment under the importer base (`new`, `history`, `archive`, a `public_id` or none). */
function importsChildOf(url: string, parseUrl: (url: string) => UrlTree): string | undefined {
  const segments = parseUrl(url).root.children['primary']?.segments.map((segment) => segment.path) ?? [];
  const base = IMPORTS_BASE_ROUTE.split('/').filter(Boolean);
  return segments[base.length];
}

export function importsSectionOf(url: string, parseUrl: (url: string) => UrlTree): ImportsSection {
  const child = importsChildOf(url, parseUrl);
  if (child === 'history' || child === 'archive') return child;
  if (child === undefined || child === 'new') return 'new';
  return 'run';
}

/**
 * Shell of «Importación inteligente» (ODD §14.2; replaces the F0
 * `app-module-tabs-shell`, which fixed title, icon and back arrow from the
 * route and marked the first tab when none matched). One compact header with
 * the steps, the status badge, the active tab by state and the back arrow to
 * the `return` list, split into route + query params; without a valid return,
 * the history.
 * Provides the import state, so it survives `new` → `:public_id`.
 */
@Component({
  selector: 'app-imports-shell',
  standalone: true,
  imports: [RouterOutlet, ImportsHeaderComponent],
  providers: [ImportRunStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block w-full' },
  template: `
    <section class="flex min-h-full w-full flex-col">
      <app-imports-header
        class="md:-mx-4"
        [screen]="screen()"
        [badge]="badge()"
        [title]="section() === 'archive' ? archive.title : common.headerTitle"
        [note]="section() === 'archive' ? archive.readOnly : ''"
        [tabs]="tabs()"
        [activeTab]="activeTab()"
        (back)="goBack()"
      />
      <div class="flex w-full flex-1 flex-col px-2 pt-3 md:px-0 md:pt-5">
        <router-outlet />
      </div>
    </section>
  `,
  // The header is lower than the standard one with tabs: what sticks under it (Historial) follows.
  styles: `
    :host {
      --sticky-header-tabs-offset: 3.5rem;
      --sticky-header-tabs-search-offset: calc(3.5rem + var(--ui-stats-h, 99px));
    }
    @media (min-width: 768px) {
      :host {
        --sticky-header-tabs-offset: 4rem;
        --sticky-header-tabs-search-offset: calc(4rem + var(--ui-stats-h, 99px));
      }
    }
  `,
})
export class ImportsShellComponent {
  private readonly router = inject(Router);
  private readonly auth = inject(AuthFacade);
  private readonly panelHistory = inject(PanelHistoryService);
  readonly store = inject(ImportRunStore);

  readonly archive = IMPORT_ARCHIVE_COPY;
  readonly common = IMPORT_COMMON_COPY;

  private readonly canImport = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.use));
  private readonly readsHistory = computed(() => HISTORY_PERMISSIONS.some((permission) => this.auth.hasPermission(permission)));
  private readonly readsArchive = computed(
    () => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_read),
  );
  /**
   * Reads and cannot import (`store:imports:read`, `store:bulk_uploads:read` or
   * `store:imports:archive:read` without `store:imports:use`): no «Nueva
   * importación», which the server would refuse (§5.5).
   */
  readonly readOnly = computed(() => !this.canImport() && (this.readsHistory() || this.readsArchive()));
  readonly tabs = computed(() => {
    const shown: Readonly<Record<string, boolean>> = {
      new: !this.readOnly(),
      history: !this.readOnly() || this.readsHistory(),
      archive: this.readsArchive(),
    };
    return IMPORTS_TABS.filter((tab) => shown[tab.id]);
  });

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  readonly section = computed(() => importsSectionOf(this.url(), (url) => this.router.parseUrl(url)));

  /**
   * The run of the current URL (none on the tabs). While another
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

  /** Where the person is: «Subir» before the import exists; no steps in the other tabs nor while it loads. */
  readonly screen = computed<ImportScreenInfo | null>(() => {
    if (this.section() === 'new') return importScreenFor({ status: 'uploaded', needs_input_reason: null });
    const view = this.view();
    return view ? importScreenFor(view) : null;
  });

  /**
   * `return` of the URL, else the one this visit kept; invalid → history.
   * On «Historial» and «Datos del sistema anterior» the fallback is the
   * settings page, so the arrow never stays on the same page.
   */
  private readonly returnTarget = computed<ImportReturnTarget | null>(() => {
    const fromUrl = this.router.parseUrl(this.url()).queryParams['return'];
    const parse = (url: string) => this.router.parseUrl(url);
    return parseImportReturn(fromUrl, parse) ?? parseImportReturn(this.store.returnTo(), parse);
  });

  readonly back = computed<ImportReturnTarget>(() => {
    const fallback = ['history', 'archive'].includes(this.section()) ? IMPORTS_SETTINGS_ROUTE : IMPORTS_HISTORY_ROUTE;
    return this.returnTarget() ?? { route: fallback, queryParams: {} };
  });

  /**
   * QUI-1374: «Atrás» goes to the real previous screen; a valid `return` was
   * asked by the list that opened the importer, so it wins over that path
   * (the steps `new` → `:public_id` are different screens of the path).
   */
  readonly backExplicit = computed(() => this.returnTarget() !== null);

  goBack(): void {
    const { route, queryParams } = this.back();
    this.panelHistory.back(route, { queryParams, explicit: this.backExplicit() });
  }

  constructor() {
    effect(() => {
      if (this.readOnly() && this.section() === 'new') {
        void this.router.navigate([this.readsHistory() ? IMPORTS_HISTORY_ROUTE : IMPORTS_ARCHIVE_ROUTE], { replaceUrl: true });
      }
    });
  }
}
