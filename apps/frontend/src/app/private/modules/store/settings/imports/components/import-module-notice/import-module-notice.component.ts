import { Component, DOCUMENT, computed, inject, input, output } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Observable, catchError, defer, exhaustMap, filter, fromEvent, map, of, repeat, startWith, switchMap, takeWhile, tap } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DismissibleBannerComponent } from '../../../../../../../shared/components/dismissible-banner/dismissible-banner.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { importCanLoadTarget } from '../../../../../../../shared/services/import-entry';
import { IMPORT_ENTRY_COPY } from '../../constants/copy/entry';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportActiveLock, ImportHistoryApi } from '../../services/history.api';

/** One id for every list: closing the notice in one module closes it in all. */
export const IMPORT_INTRO_BANNER_ID = 'import-universal-intro';

/** How often a running import is checked again; nothing is asked when none runs. */
export const IMPORT_ACTIVE_POLL_MS = 15_000;

/**
 * What a list says about the importer, outside the template modals (ODD §2.4,
 * §14.2): the «Nuevo» notice, and the line «Hay una importación en curso»
 * while an import keeps the template load of this module busy.
 */
@Component({
  selector: 'app-import-module-notice',
  standalone: true,
  imports: [DismissibleBannerComponent, IconComponent, RouterLink],
  template: `
    @if (canImport()) {
      <app-dismissible-banner
        [bannerId]="bannerId"
        tone="primary"
        icon="sparkles"
        [title]="introTitle"
        [detail]="introDetail"
        [actionLabel]="copy.introAction"
        (activate)="launch.emit()"
      />
    }
    @if (running(); as run) {
      <p
        class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs text-text-secondary md:px-4"
        role="status"
      >
        <app-icon name="loader-2" [size]="14" [spin]="true" class="shrink-0" aria-hidden="true" />
        <span class="min-w-0">{{ copy.running }}</span>
        @if (run.public_id) {
          <a
            class="font-medium text-text-primary underline"
            [routerLink]="[baseRoute, run.public_id]"
            [attr.aria-label]="copy.seeLabel"
            >{{ copy.see }}</a
          >
        }
      </p>
    }
  `,
})
export class ImportModuleNoticeComponent {
  private readonly api = inject(ImportHistoryApi);
  private readonly auth = inject(AuthFacade);
  private readonly document = inject(DOCUMENT);

  /** Module of the list. */
  readonly target = input.required<ImportTargetKey>();
  /** The list shows «Importar» to this person (`injectImportEntry`). */
  readonly canImport = input.required<boolean>();
  /** Type of the module's «Carga con plantilla»; without it there is nothing to wait for. */
  readonly templateType = input<string | null>(null);

  /** The person activated the notice. */
  readonly launch = output<void>();

  protected readonly bannerId = IMPORT_INTRO_BANNER_ID;
  protected readonly baseRoute = IMPORTS_BASE_ROUTE;
  protected readonly copy = IMPORT_ENTRY_COPY;
  protected readonly introTitle = IMPORT_ENTRY_COPY.introTitle();
  protected readonly introDetail = IMPORT_ENTRY_COPY.introDetail();

  /** Only who may load the module's template cares, and the server answers 403 to the rest. */
  private readonly watched = computed(() =>
    importCanLoadTarget(this.target(), this.auth.userPermissions()) ? this.templateType() : null,
  );

  protected readonly running = toSignal(
    toObservable(this.watched).pipe(switchMap((type) => (type ? this.follow(type) : of(null)))),
    { initialValue: null },
  );

  /**
   * Asks now and each time the person comes back to the tab: an import may have
   * started meanwhile. While one is being followed, coming back adds nothing.
   */
  private follow(type: string): Observable<ImportActiveLock | null> {
    return fromEvent(this.document, 'visibilitychange').pipe(
      filter(() => this.document.visibilityState === 'visible'),
      startWith(null),
      exhaustMap(() => this.watch(type)),
    );
  }

  /** Asks once and, while an import holds the type, again until it ends. */
  private watch(type: string): Observable<ImportActiveLock | null> {
    let last: ImportActiveLock | null = null;
    return defer(() => this.api.active()).pipe(
      map((locks) => {
        const mine = locks.filter((lock) => lock.lock_type === type);
        return mine.find((lock) => lock.public_id) ?? mine[0] ?? null;
      }),
      // A failed check neither hides a running import nor breaks the list.
      catchError(() => of(last)),
      tap((lock) => (last = lock)),
      repeat({ delay: IMPORT_ACTIVE_POLL_MS }),
      takeWhile((lock) => lock !== null, true),
    );
  }
}
