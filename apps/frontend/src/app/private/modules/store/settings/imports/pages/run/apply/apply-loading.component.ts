import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type { ImportTargetKey } from '../../../../../../../../shared/constants/imports-contract';
import { importOriginalNotices } from '../../../components/import-original-file/import-original-notices';
import { ImportProgressBarComponent } from '../../../components/import-progress-bar/import-progress-bar.component';
import { ImportVexComponent } from '../../../components/import-vex/import-vex.component';
import { IMPORT_ANALYZE_COPY } from '../../../constants/copy/analyze';
import { IMPORT_APPLY_COPY } from '../../../constants/copy/apply';
import { IMPORT_SCREEN_PRIMARY, IMPORT_TARGET_LABELS, importThousands } from '../../../constants/copy/common';
import { IMPORT_REVERT_COPY } from '../../../constants/copy/revert';
import { ImportRunApi } from '../../../services/import-run.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { importTableStaysOut } from '../review/review-model';
import {
  importApplySlow,
  importWritten,
  nextApplyProgress,
  recallApplyProgress,
  rememberApplyProgress,
} from './apply-progress';

type TableState = 'done' | 'current' | 'waiting';

const STATE_ICONS: Readonly<Record<TableState, { name: string; css: string }>> = {
  done: { name: 'check-circle', css: 'text-success' },
  current: { name: 'loader-2', css: 'text-info' },
  waiting: { name: 'circle', css: 'text-text-secondary' },
};

/** Wait before reading again an import the stream already took out of the load. */
export const IMPORT_APPLY_RECHECK_MS = 4_000;

/**
 * «Cargando» (ODD §14.4, §13.1): waiting for its turn, loading and waiting for
 * an approval. The server does the work: closing the tab changes nothing and
 * the bell tells the end. It only reads the store, which follows the import.
 */
@Component({
  selector: 'app-import-apply-loading',
  standalone: true,
  imports: [ButtonComponent, ConfirmationModalComponent, IconComponent, ImportProgressBarComponent, ImportVexComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section
      class="mx-auto flex max-w-2xl flex-col items-center gap-5 rounded-2xl border border-border bg-surface p-5 text-center md:p-8"
    >
      <app-import-vex [pose]="phase() === 'loading' ? 'working' : 'hello'" class="h-40 md:h-52" />
      <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">
        {{ title() }}
      </h1>

      @for (notice of notices(); track notice.code) {
        <p class="flex items-start gap-1.5 text-left text-sm text-text-primary" data-testid="notice">
          <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <span class="min-w-0">{{ notice.message }}</span>
        </p>
      }

      @switch (phase()) {
        @case ('queued') {
          <p class="flex items-center gap-2 text-sm text-text-primary" role="status">
            <app-icon name="hourglass" [size]="16" class="shrink-0 text-text-secondary" aria-hidden="true" />
            {{ copy.queued }}
          </p>
        }
        @case ('approval') {
          <p class="flex items-start gap-2 text-sm text-text-primary" role="status">
            <app-icon name="shield-alert" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            {{ copy.approvalText }}
          </p>
          @if (!foreign()) {
            <app-button variant="primary" (clicked)="store.refresh()">{{ approvalAction }}</app-button>
          }
        }
        @default {
          @if (undoing(); as text) {
            <p class="flex items-center gap-2 text-sm text-text-primary" aria-live="polite" data-testid="undoing">
              <app-icon name="loader-2" [size]="16" [spin]="true" class="shrink-0 text-info" aria-hidden="true" />
              {{ text }}
            </p>
          }
          <!-- The stream is only of who loaded the file: another person has no percentage to follow. -->
          @if (!(reverting() && foreign())) {
            <div class="flex w-full flex-col gap-3">
              @if (doneOf(); as text) {
                <p class="text-sm text-text-secondary" data-testid="done-of">{{ text }}</p>
              }
              <app-import-progress-bar
                [large]="true"
                [percent]="percent()"
                [valueText]="valueText()"
                [label]="progressLabel()"
              />
              <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <span class="text-2xl font-bold tabular-nums text-text-primary" aria-hidden="true">{{
                  time.percent(percent())
                }}</span>
                <span class="flex min-w-0 items-center gap-1.5 text-sm text-text-secondary" data-testid="time">
                  <app-icon name="timer" [size]="14" aria-hidden="true" />
                  {{ timeText() }}
                </span>
              </div>
            </div>
          }

          @if (tables().length > 0) {
            <ul
              class="w-full divide-y divide-border border-y border-border text-left text-sm"
              [attr.aria-label]="copy.tablesLabel"
            >
              @for (table of tables(); track table.target) {
                <li class="flex items-center gap-3 py-3" [attr.data-state]="table.state">
                  <app-icon
                    [name]="table.icon.name"
                    [size]="20"
                    [class]="'shrink-0 ' + table.icon.css"
                    [spin]="table.state === 'current'"
                    aria-hidden="true"
                  />
                  <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div class="flex items-baseline justify-between gap-3">
                      <span
                        class="min-w-0 break-words"
                        [class]="table.state === 'waiting' ? 'text-text-secondary' : 'font-semibold text-text-primary'"
                        >{{ table.label }}<span class="sr-only">, {{ copy.tableState[table.state] }}</span></span
                      >
                      <span class="shrink-0 tabular-nums text-text-secondary" data-testid="module-count">{{
                        table.count
                      }}</span>
                    </div>
                    @if (table.percent !== null) {
                      <!-- The figure beside it says the same. -->
                      <app-import-progress-bar aria-hidden="true" [compact]="true" [percent]="table.percent" />
                    }
                  </div>
                </li>
              }
            </ul>
            <p class="sr-only" aria-live="polite">{{ announcement() }}</p>
          }

          @if (counters().length > 0) {
            <ul
              class="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm text-text-secondary"
              data-testid="counters"
            >
              @for (counter of counters(); track counter.icon) {
                <li class="flex items-center gap-1.5">
                  <app-icon [name]="counter.icon" [size]="14" aria-hidden="true" />
                  {{ counter.text }}
                </li>
              }
            </ul>
          }
        }
      }

      <!-- «Está tardando…» already says the person can leave. -->
      @if (reverting()) {
        <p class="text-sm text-text-secondary">{{ revertCopy.canLeave }}</p>
      } @else if (!foreign() && !slow()) {
        <p class="text-sm text-text-secondary">{{ copy.canLeave }}</p>
      }

      @if (stopping()) {
        <p class="text-sm text-text-secondary" role="status">{{ copy.stopping }}</p>
      } @else if (canStop()) {
        <app-button variant="outline" size="sm" data-testid="stop" (clicked)="stopOpen.set(true)">
          <app-icon slot="icon" name="square" [size]="14" />
          {{ copy.stop }}
        </app-button>
      }
    </section>

    @if (stopOpen()) {
      <app-confirmation-modal
        [(isOpen)]="stopOpen"
        [title]="copy.stopTitle"
        [message]="copy.stopText"
        [confirmText]="copy.stop"
        [cancelText]="copy.stopBack"
        (confirm)="stop()"
        (cancel)="stopOpen.set(false)"
      />
    }
  `,
})
export class ApplyLoadingComponent {
  readonly store = inject(ImportRunStore);
  private readonly api = inject(ImportRunApi);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_APPLY_COPY;
  readonly revertCopy = IMPORT_REVERT_COPY;
  /** Same words for the time as «Analizando». */
  readonly time = IMPORT_ANALYZE_COPY;
  readonly approvalAction = IMPORT_SCREEN_PRIMARY.approval;
  readonly stopOpen = signal(false);

  private readonly view = this.store.view;
  private readonly loadKey = computed(() => {
    const view = this.view();
    return view ? `${view.public_id}:${view.revision}:${view.status === 'reverting'}` : '';
  });
  /** «Detener» was sent: the load ends after the page it is writing. */
  readonly stopping = linkedSignal<string, boolean>({ source: this.loadKey, computation: () => false });

  readonly foreign = computed(() => {
    const view = this.view();
    return !!view && isForeignImport(view);
  });
  readonly notices = computed(() => importOriginalNotices(this.view()));
  readonly phase = computed<'queued' | 'approval' | 'loading'>(() => {
    const { status, confirm_mode } = this.view() ?? {};
    // Keeping a file waits for nobody (§18.2).
    if (confirm_mode === 'save_only') return 'loading';
    return status === 'queued' ? 'queued' : status === 'needs_input' ? 'approval' : 'loading';
  });
  readonly title = computed(() => {
    const view = this.view();
    if (view?.status === 'reverting') return this.copy.reverting;
    if (this.phase() === 'approval') return this.copy.approvalTitle;
    return view?.confirm_mode === 'save_only' ? this.copy.savingTitle : this.copy.title;
  });

  readonly reverting = computed(() => this.view()?.status === 'reverting');
  /** Module being undone, in words: changes only with the module (P7). */
  readonly undoing = computed(() => {
    if (!this.reverting()) return '';
    const current = this.progress().current;
    return current ? this.revertCopy.undoing(IMPORT_TARGET_LABELS[current]) : this.copy.reverting;
  });
  readonly progressLabel = computed(() => (this.reverting() ? this.revertCopy.progressLabel : this.copy.progressLabel));

  readonly slow = computed(() => importApplySlow(this.view()?.message_key ?? ''));

  private readonly progress = linkedSignal({
    source: this.loadKey,
    computation: () => {
      const view = untracked(this.view);
      const saved = recallApplyProgress(view ?? { public_id: '', revision: -1 });
      // Nothing is written yet: from here on it is known what each module takes.
      return view && !saved.current && importWritten(view) === 0 ? { ...saved, base: 0 } : saved;
    },
  });
  readonly percent = computed(() => this.progress().percent);

  readonly timeText = computed(() => {
    if (this.slow()) return this.foreign() ? this.time.slowForeign : this.time.slow;
    const range = this.view()?.eta_range;
    return range ? this.time.timeLeft(range) : this.time.timeUnknown;
  });
  readonly valueText = computed(() => {
    const percent = this.time.percent(this.percent());
    if (this.slow()) return `${percent}, ${this.time.slowSpoken}`;
    const range = this.view()?.eta_range;
    return range ? `${percent}, ${this.time.timeLeftSpoken(range)}` : percent;
  });

  /** Records each module is going to write, in the order of the file. */
  private readonly planned = computed(() => {
    const planned = new Map<ImportTargetKey, number>();
    for (const table of this.view()?.tables ?? []) {
      if (!table.target || importTableStaysOut(table)) continue;
      planned.set(table.target, (planned.get(table.target) ?? 0) + table.counts.create + table.counts.update);
    }
    return planned;
  });

  /** One line per module: the stream says which one is being written, not which sheet. */
  readonly tables = computed(() => {
    // An undo may be only of some modules, and its figures are not the ones of the load.
    if (this.reverting()) return [];
    const view = this.view();
    const { current, done, base } = this.progress();
    return [...this.planned()].map(([target, total]) => {
      const state: TableState = target === current ? 'current' : done.includes(target) ? 'done' : 'waiting';
      const known = state === 'current' && base !== null && !!view && total > 0;
      const written = known ? Math.min(total, Math.max(0, importWritten(view) - base)) : 0;
      return {
        target,
        state,
        label: IMPORT_TARGET_LABELS[target],
        icon: STATE_ICONS[state],
        count: known ? this.copy.moduleOf(written, total) : importThousands(total),
        percent: known ? (written / total) * 100 : null,
      };
    });
  });
  /** Changes only with the module: never read out per percentage (P7). */
  readonly announcement = computed(() => {
    const current = this.progress().current;
    return current ? this.copy.tableAnnouncement(IMPORT_TARGET_LABELS[current]) : '';
  });

  readonly counters = computed(() => {
    const counters = this.view()?.counters;
    if (!counters || this.reverting()) return [];
    return [
      { icon: 'check-circle', count: counters.created, text: this.copy.created(counters.created) },
      { icon: 'refresh-cw', count: counters.updated, text: this.copy.updated(counters.updated) },
      { icon: 'ban', count: counters.skipped, text: this.copy.skipped(counters.skipped) },
      { icon: 'x-circle', count: counters.errors, text: this.copy.errors(counters.errors) },
    ].filter((counter) => counter.count > 0);
  });

  /** «930 de 1.500 registros»; nothing while the figures of the server cannot say it. */
  readonly doneOf = computed(() => {
    const view = this.view();
    if (!view || this.reverting() || view.confirm_mode === 'save_only') return '';
    const done = importWritten(view);
    const total = [...this.planned().values()].reduce((sum, count) => sum + count, 0);
    return done > 0 && done <= total ? this.copy.doneOf(done, total) : '';
  });

  /** Before its first load, a queued import is discarded (the shell offers it), not stopped. */
  readonly canStop = computed(() => {
    const view = this.view();
    if (!view || this.foreign()) return false;
    return (
      (view.status === 'applying' && view.confirm_mode !== 'save_only') ||
      ((view.status === 'queued' || view.status === 'needs_input') && view.completed_at !== null)
    );
  });

  constructor() {
    effect(() => {
      const event = this.store.progress();
      untracked(() => {
        const view = this.view();
        if (!view) return;
        const next = nextApplyProgress(this.progress(), view, event, (target) => this.planned().get(target) ?? 0);
        if (next === this.progress()) return;
        this.progress.set(next);
        rememberApplyProgress(view, next);
      });
    });

    // The stream said the load ended but reading the import failed: with the
    // stream open nobody polls, so the screen would stay here for good.
    effect((onCleanup) => {
      const event = this.store.progress();
      const view = this.view();
      if (!event || !view || event.public_id !== view.public_id || event.status === view.status) return;
      const timer = setInterval(() => void this.store.refresh(), IMPORT_APPLY_RECHECK_MS);
      onCleanup(() => clearInterval(timer));
    });
  }

  stop(): void {
    this.stopOpen.set(false);
    const id = this.view()?.public_id;
    if (!id || this.stopping()) return;
    this.stopping.set(true);
    this.api
      .cancel(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => void this.store.refresh(),
        error: () => {
          this.stopping.set(false);
          this.toast.error(this.copy.stopError);
          // It may have just ended.
          void this.store.refresh();
        },
      });
  }
}
