import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { type Observable, map, of, switchMap } from 'rxjs';

import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import type { ImportRevertPreview } from '../../../../../../../../shared/constants/imports-contract';
import { formatStoreDate } from '../../../../../../../../shared/utils/date.util';
import { ImportRevertApprovalComponent } from '../../../components/import-revert-dialog/import-revert-approval.component';
import { ImportRevertBlockedComponent } from '../../../components/import-revert-dialog/import-revert-blocked.component';
import { ImportRevertDialogComponent } from '../../../components/import-revert-dialog/import-revert-dialog.component';
import {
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
  recallImportRevert,
} from '../../../services/revert.api';
import { ImportRunStore } from '../../../state/import-run.store';

/** What is left after an undo, as the server sees it now. */
interface RevertLeft {
  preview: ImportRevertPreview;
  /** Of what can be undone now: blocked or failed the last time. */
  blocked: number;
  failed: number;
}

const EVERYTHING: ImportRevertRequest = { scope: 'all' };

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
            @if (left(); as rest) {
              <app-import-revert-approval
                [publicId]="run.public_id"
                [request]="everything"
                [preview]="rest.preview"
                (requested)="again()"
              />
              <app-import-revert-blocked [preview]="rest.preview" />
            }
          }
          @if (canUndo()) {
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
  /** The undo this tab started, once it ended. */
  readonly last = signal<ImportRevertView | null>(null);
  readonly left = signal<RevertLeft | null>(null);
  private readonly attempt = signal(0);

  readonly canUndo = computed(() => {
    const view = this.view();
    return !!view && canUndoImport(view, (name) => this.auth.isOwner() || this.auth.hasPermission(name));
  });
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

  /** How the undos left the import, counted like the preview; `null` when the server did not say. */
  readonly tally = computed(() => {
    const rows = this.left()?.preview.so_far ?? this.last()?.so_far;
    if (!rows) return null;
    return {
      reverted: importRevertTally(rows, 'reverted'),
      blocked: importRevertTally(rows, 'blocked').count,
      approval: importRevertTally(rows, 'approval').count,
      failed: importRevertTally(rows, 'failed').count,
      gone: importRevertTally(rows, 'gone').total,
    };
  });

  /** The two figures of «Listo»; `null` when nobody can say them in records. */
  readonly figures = computed<{ reverted: number; stays: number } | null>(() => {
    const view = this.view();
    const tally = this.tally();
    if (tally) return { reverted: tally.reverted.count, stays: tally.blocked + tally.approval };
    if (!view || !importCountersAreRecords(view)) return null;
    return { reverted: view.counters.reverted, stays: view.counters.blocked };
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
    const left = this.left();
    // Approved meanwhile, or out of time: it no longer waits, it is just still there.
    const waiting = (left ? left.preview.approval : this.canUndo()) ? (tally?.approval ?? 0) : 0;
    const stays = figures.stays - waiting;
    const failed = tally ? tally.failed : left?.failed || this.last()?.counts.failed || 0;
    return [
      figures.reverted === 0
        ? this.copy.revertedNone
        : tally
          ? this.copy.revertedText(tally.reverted.text, tally.reverted.count)
          : this.copy.reverted(figures.reverted),
      ...(stays > 0 ? [this.copy.resultBlocked(stays)] : []),
      ...(waiting > 0 ? [this.copy.resultApproval(waiting)] : []),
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
    if (this.view()?.status !== 'partially_reverted') return [{ label: this.copy.action, retry: null }];
    const left = this.left();
    // Still being read, or it could not be: the dialog says what is left.
    if (!left) return [{ label: this.copy.rest, retry: null }];
    const { to_revert } = left.preview;
    return [
      ...(left.blocked > 0 ? [{ label: this.copy.retryBlocked, retry: 'blocked' as const }] : []),
      ...(left.failed > 0 ? [{ label: this.copy.retryFailed, retry: 'failed' as const }] : []),
      ...(to_revert > left.blocked + left.failed ? [{ label: this.copy.rest, retry: null }] : []),
    ];
  });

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
      const revertId = recallImportRevert(id);
      untracked(() => {
        this.last.set(null);
        this.left.set(null);
      });
      if (revertId) {
        const status = this.api.status(id, revertId).subscribe({
          next: (last) => this.last.set(last.finished_at ? last : null),
          // The counters of the import already tell the result.
          error: () => undefined,
        });
        onCleanup(() => status.unsubscribe());
      }
      const touched = view.status === 'partially_reverted' || view.counters.blocked > 0;
      if (!touched || !untracked(this.canUndo)) return;
      const left = this.readLeft(id, view.counters.blocked > 0).subscribe({
        next: (value) => this.left.set(value),
        error: () => undefined,
      });
      onCleanup(() => left.unsubscribe());
    });
  }

  again(): void {
    this.attempt.update((n) => n + 1);
  }

  async onStarted(): Promise<void> {
    this.dialog.set(null);
    await this.store.refresh();
    // So quick that it ended before this answer: nothing else reads its result.
    if (this.view()?.status !== 'reverting') this.again();
  }

  refresh(): void {
    void this.store.refresh();
  }

  /** Asks apart for the blocked and the failed ones only while something can be undone. */
  private readLeft(id: string, hasBlocked: boolean): Observable<RevertLeft> {
    const count = (retry: ImportRevertRetry): Observable<number> =>
      this.api.preview(id, { ...EVERYTHING, retry }).pipe(map(({ to_revert }) => to_revert));
    return this.api.preview(id, EVERYTHING).pipe(
      switchMap((preview) =>
        (hasBlocked && preview.to_revert > 0 ? count('blocked') : of(0)).pipe(
          switchMap((blocked) =>
            (preview.to_revert > blocked ? count('failed') : of(0)).pipe(map((failed) => ({ preview, blocked, failed }))),
          ),
        ),
      ),
    );
  }
}
