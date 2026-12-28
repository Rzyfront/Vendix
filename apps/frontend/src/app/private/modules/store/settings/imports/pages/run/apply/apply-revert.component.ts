import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_PERMISSIONS,
  type ImportRevertDocuments,
  type ImportRevertPreview,
} from '../../../../../../../../shared/constants/imports-contract';
import { formatStoreDate } from '../../../../../../../../shared/utils/date.util';
import { ImportRevertApprovalComponent } from '../../../components/import-revert-dialog/import-revert-approval.component';
import { ImportRevertBlockedComponent } from '../../../components/import-revert-dialog/import-revert-blocked.component';
import { ImportRevertDownloadComponent } from '../../../components/import-revert-dialog/import-revert-download.component';
import { ImportRevertDialogComponent } from '../../../components/import-revert-dialog/import-revert-dialog.component';
import {
  canRevertNode,
  canUndoImport,
  importCountersAreRecords,
  importRevertTally,
} from '../../../components/import-revert-dialog/import-revert-model';
import { importShortDate } from '../../../constants/copy/history';
import { IMPORT_REVERT_COPY } from '../../../constants/copy/revert';
import {
  ImportRevertApi,
  type ImportRevertRequest,
  type ImportRevertRetry,
  type ImportRevertView,
} from '../../../services/revert.api';
import { ImportRunStore } from '../../../state/import-run.store';

/** What «Listo» counts after an undo, in records. */
export interface ImportRevertFigures {
  reverted: number;
  stays: number;
  waiting: number;
  settled: number;
}

const EVERYTHING: ImportRevertRequest = { scope: 'all' };
/** The longest wait of a browser timer; the window is of 7 days. */
const MAX_TIMER_MS = 2_147_483_647;

/** Where each document opens: the list, and the query that opens one. */
const DOCUMENT_ROUTES: Readonly<Record<ImportRevertDocuments['kind'], { route: string; param: string }>> = {
  adjustment: { route: '/admin/inventory/adjustments', param: 'adjustmentId' },
  entry: { route: '/admin/accounting/journal-entries', param: 'entryId' },
};

/**
 * «Deshacer» of «Listo» (ODD §14.4): until when, how the last undo ended,
 * what stayed and why, and what can be tried again. Every action opens the
 * dialog, which shows the figures before anything changes.
 */
@Component({
  selector: 'app-import-apply-revert',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ImportRevertApprovalComponent,
    ImportRevertBlockedComponent,
    ImportRevertDialogComponent,
    ImportRevertDownloadComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (view(); as run) {
      @if (canUndo() || undone()) {
        <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4 text-sm" data-testid="revert">
          <h2 class="text-sm font-bold text-text-primary">{{ copy.sectionTitle }}</h2>
          @if (undone()) {
            <p class="font-medium text-text-primary" role="status" data-testid="revert-summary">{{ summary() }}</p>
            @if (tally()?.reverted?.extra; as extra) {
              <p class="text-text-secondary" data-testid="revert-extra">{{ copy.extra(extra) }}</p>
            }
            @if (last()?.stop; as stop) {
              <p class="flex items-start gap-2 text-text-primary" data-testid="revert-stop">
                <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                <span class="min-w-0">{{ copy.stops[stop] }}</span>
              </p>
            }
            @if (last()?.unrecognised; as rows) {
              <p class="text-text-primary" data-testid="revert-unrecognised">{{ copy.unrecognised(rows) }}</p>
            }
            @if (rest(); as rest) {
              <app-import-revert-approval
                [publicId]="run.public_id"
                [request]="everything"
                [preview]="rest"
                (requested)="again()"
              />
              <app-import-revert-blocked [preview]="rest" [inFile]="canDownload()" />
            }
            @if (canDownload()) {
              <app-import-revert-download [publicId]="run.public_id" [number]="run.number" />
              @if (tally()?.failed; as failed) {
                <p class="text-text-secondary" data-testid="download-without">{{ copy.blockedFileWithout(failed) }}</p>
              }
            }
            @for (group of documents(); track group.kind) {
              <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-text-secondary" data-testid="revert-document">
                <span>{{ group.title }}</span>
                @for (link of group.links; track link.id) {
                  <a
                    class="font-medium text-text-primary underline"
                    [routerLink]="group.route"
                    [queryParams]="link.query"
                    >{{ link.text }}</a
                  >
                }
                @if (group.more) {
                  <a class="underline" [routerLink]="group.route">{{ group.more }}</a>
                }
              </p>
            }
          }
          @if (showUntil()) {
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="flex min-w-0 items-start gap-2 text-text-secondary" data-testid="undo-until">
                <app-icon name="rotate-ccw" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0">{{ untilText() }}</span>
              </p>
              <div class="flex flex-wrap gap-2">
                @for (action of actions(); track action.label) {
                  <app-button
                    [variant]="action.retry ? 'outline' : 'outline-danger'"
                    size="sm"
                    (clicked)="dialog.set({ retry: action.retry })"
                  >
                    <app-icon slot="icon" [name]="action.retry ? 'refresh-cw' : 'rotate-ccw'" [size]="14" />
                    {{ action.label }}
                  </app-button>
                }
              </div>
            </div>
          }
        </section>
      }
      @if (dialog(); as options) {
        <app-import-revert-dialog
          [publicId]="run.public_id"
          [number]="run.number"
          [retry]="options.retry"
          (closed)="dialog.set(null)"
          (started)="onStarted()"
          (refused)="refresh()"
        />
      }
    }
  `,
})
export class ApplyRevertComponent {
  private readonly store = inject(ImportRunStore);
  private readonly api = inject(ImportRevertApi);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);

  readonly copy = IMPORT_REVERT_COPY;
  readonly everything = EVERYTHING;
  readonly view = this.store.view;
  readonly dialog = signal<{ retry: ImportRevertRetry | null } | null>(null);
  /** The last undo of the import, from this tab or another, once it ended. */
  readonly last = signal<ImportRevertView | null>(null);
  /** What is left after an undo, as the server sees it now. */
  readonly left = signal<ImportRevertPreview | null>(null);
  /** `left` was asked for and has not come yet. */
  private readonly reading = signal(false);
  private readonly attempt = signal(0);
  /** Changes when the window ends, also with the screen left open. */
  private readonly clock = signal(0);

  private readonly inTime = computed(() => {
    this.clock();
    const until = this.view()?.undo_until;
    return !!until && Date.now() < new Date(until).getTime();
  });

  readonly canUndo = computed(() => {
    const view = this.view();
    return !!view && this.inTime() && canUndoImport(view, (name) => this.can(name));
  });
  /**
   * What to list of `left`: its figures are of before the deadline, so past it
   * only the summary and the file speak, as when the import is opened then.
   */
  readonly rest = computed(() => (this.canUndo() ? this.left() : null));
  /** The import has been through an undo, even one that changed nothing. */
  readonly undone = computed(() => {
    const view = this.view();
    if (!view) return false;
    return (
      view.status === 'reverted' ||
      view.status === 'partially_reverted' ||
      view.counters.reverted + view.counters.blocked > 0 ||
      this.last() !== null
    );
  });

  /**
   * How the undos left the import. While it can still be undone, the ones of
   * the preview: what waited for an approval and was sold since is blocked.
   */
  private readonly rows = computed(() => this.rest()?.so_far ?? this.last()?.so_far ?? this.left()?.so_far ?? null);

  /** How the undos left the import, counted like the preview; `null` when the server did not say. */
  readonly tally = computed(() => {
    const rows = this.rows();
    if (!rows) return null;
    return {
      reverted: importRevertTally(rows, 'reverted'),
      blocked: importRevertTally(rows, 'blocked').count,
      approval: importRevertTally(rows, 'approval').count,
      failed: importRevertTally(rows, 'failed').count,
      gone: importRevertTally(rows, 'gone').total,
    };
  });

  /**
   * The figures of «Listo», the ones of the summary; `null` when nobody can
   * say them in records. `stays` is what the file of the blocked has: neither
   * the ones that still wait for an approval nor, in time, the ones already
   * approved (`settled`). Out of time they just stay.
   */
  readonly figures = computed<ImportRevertFigures | null>(() => {
    const view = this.view();
    const tally = this.tally();
    if (tally) {
      const left = this.left();
      const held = this.inTime() ? tally.approval : 0;
      const waiting = !left
        ? held
        : left.records
          ? Math.min(held, importRevertTally(left.records, 'approval').count)
          : left.approval
            ? held
            : 0;
      return {
        reverted: tally.reverted.count,
        stays: tally.blocked + tally.approval - held,
        waiting,
        settled: held - waiting,
      };
    }
    if (!view || !importCountersAreRecords(view)) return null;
    return { reverted: view.counters.reverted, stays: view.counters.blocked, waiting: 0, settled: 0 };
  });

  readonly summary = computed(() => {
    const view = this.view();
    const figures = this.figures();
    if (!view) return '';
    if (!figures) {
      if (view.status === 'reverted') return this.copy.revertedAll;
      return view.status === 'partially_reverted' ? this.copy.revertedPart : this.copy.revertedNone;
    }
    const tally = this.tally();
    const { stays, waiting, settled } = figures;
    const failed = tally ? tally.failed : this.left()?.retryable?.failed || this.last()?.counts.failed || 0;
    return [
      figures.reverted === 0
        ? this.copy.revertedNone
        : tally
          ? this.copy.revertedText(tally.reverted.text, tally.reverted.count)
          : this.copy.reverted(figures.reverted),
      ...(stays > 0 ? [this.copy.resultBlocked(stays)] : []),
      ...(waiting > 0 ? [this.copy.resultApproval(waiting)] : []),
      ...(settled > 0 ? [this.copy.resultSettled(settled)] : []),
      ...(failed > 0 || view.status === 'partially_reverted' ? [this.copy.resultFailed(failed)] : []),
      ...(tally && tally.gone > 0 ? [this.copy.resultGone(tally.gone)] : []),
    ].join(' · ');
  });

  readonly untilText = computed(() => {
    const view = this.view();
    if (!view?.undo_until) return '';
    const tz = this.settings.timezone();
    const date = importShortDate(formatStoreDate(view.undo_until, tz), formatStoreDate(new Date(), tz));
    return view.status === 'partial' ? this.copy.partialUntil(date) : this.copy.until(date);
  });

  readonly actions = computed<{ label: string; retry: ImportRevertRetry | null }[]>(() => {
    const left = this.left();
    // Nothing of what stayed can be undone now, or it is not known yet.
    if (left?.to_revert === 0 || this.reading()) return [];
    if (this.view()?.status !== 'partially_reverted') return [{ label: this.copy.action, retry: null }];
    // It could not be read: the dialog says what is left.
    if (!left) return [{ label: this.copy.rest, retry: null }];
    const { blocked, failed } = left.retryable ?? { blocked: 0, failed: 0 };
    return [
      ...(blocked > 0 ? [{ label: this.copy.retryBlocked, retry: 'blocked' as const }] : []),
      ...(failed > 0 ? [{ label: this.copy.retryFailed, retry: 'failed' as const }] : []),
      ...(left.to_revert > blocked + failed ? [{ label: this.copy.rest, retry: null }] : []),
    ];
  });
  /** The deadline matters while something can still be undone, now or once approved. */
  readonly showUntil = computed(
    () => this.canUndo() && !this.reading() && (this.actions().length > 0 || (this.figures()?.waiting ?? 0) > 0),
  );

  /** The file has what the last undo left blocked, also out of time; the server asks for the permission of each module in it. */
  readonly canDownload = computed(() => {
    const stay = (this.rows() ?? []).filter(({ blocked, approval }) => blocked + (this.inTime() ? 0 : approval) > 0);
    return (
      !!this.last()?.so_far &&
      stay.length > 0 &&
      this.can(IMPORT_PERMISSIONS.revert) &&
      stay.every(({ target }) => canRevertNode(target, (name) => this.can(name)))
    );
  });

  /** Only what this person can open: the server leaves out the rest. */
  readonly documents = computed(() =>
    (this.last()?.documents ?? []).map(({ kind, total, first }) => {
      const { route, param } = DOCUMENT_ROUTES[kind];
      const copy = this.copy.documents[kind];
      return {
        kind,
        route,
        title: copy.title(total),
        links: first.map(({ id, number }) => ({ id, text: copy.link(id, number), query: { [param]: id } })),
        more: total > first.length ? copy.more(total - first.length) : '',
      };
    }),
  );

  /** Changes when an undo ended: the same import read again asks nothing. */
  private readonly outcomeKey = computed(() => {
    const view = this.view();
    return view ? [view.public_id, view.status, view.counters.reverted, view.counters.blocked].join(':') : '';
  });

  constructor() {
    effect((onCleanup) => {
      this.outcomeKey();
      this.attempt();
      const view = untracked(this.view);
      if (!view) return;
      const id = view.public_id;
      untracked(() => {
        this.last.set(null);
        this.left.set(null);
        this.reading.set(false);
      });
      if (!IMPORT_ENABLED_SCOPE.undo || view.confirm_mode === 'save_only') return;
      const latest = this.api.latest(id).subscribe({
        next: (last) => this.last.set(last?.finished_at ? last : null),
        // The counters of the import already tell the result.
        error: () => undefined,
      });
      onCleanup(() => latest.unsubscribe());
      const touched = view.status === 'partially_reverted' || view.counters.blocked > 0;
      if (!touched || !untracked(this.canUndo)) return;
      this.reading.set(true);
      const left = this.api.preview(id, EVERYTHING).subscribe({
        next: (preview) => {
          this.left.set(preview);
          this.reading.set(false);
        },
        error: () => this.reading.set(false),
      });
      onCleanup(() => left.unsubscribe());
    });

    effect((onCleanup) => {
      this.clock();
      const until = this.view()?.undo_until;
      const wait = until ? new Date(until).getTime() - Date.now() : 0;
      if (wait <= 0) return;
      const timer = setTimeout(() => this.clock.update((n) => n + 1), Math.min(wait, MAX_TIMER_MS));
      onCleanup(() => clearTimeout(timer));
    });
  }

  again(): void {
    this.attempt.update((n) => n + 1);
  }

  async onStarted(): Promise<void> {
    this.dialog.set(null);
    await this.refresh();
  }

  async refresh(): Promise<void> {
    await this.store.refresh();
    // An undo that already ended, so quick or from another tab, may leave the same figures: nothing else reads its result.
    if (this.view()?.status !== 'reverting') this.again();
  }

  private can(permission: string): boolean {
    return this.auth.isOwner() || this.auth.hasPermission(permission);
  }
}
