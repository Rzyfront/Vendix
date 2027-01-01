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
import { firstValueFrom } from 'rxjs';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type { ImportLoadModule, ImportTargetKey } from '../../../../../../../../shared/constants/imports-contract';
import { importOriginalNotices } from '../../../components/import-original-file/import-original-notices';
import { ImportProgressBarComponent } from '../../../components/import-progress-bar/import-progress-bar.component';
import { ImportVexComponent } from '../../../components/import-vex/import-vex.component';
import { IMPORT_ANALYZE_COPY } from '../../../constants/copy/analyze';
import { IMPORT_APPLY_COPY } from '../../../constants/copy/apply';
import { IMPORT_SCREEN_PRIMARY, IMPORT_TARGET_LABELS } from '../../../constants/copy/common';
import { IMPORT_REVERT_COPY } from '../../../constants/copy/revert';
import { parseApiError } from '../../../../../../../../core/utils/parse-api-error';
import { ImportApplyApi } from '../../../services/apply.api';
import { ImportRunApi } from '../../../services/import-run.api';
import { importInLoadOrder, importLoadWrote, isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { importTableStaysOut } from '../review/review-model';
import {
  importApplySlow,
  nextApplyProgress,
  recallApplyProgress,
  rememberApplyProgress,
} from './apply-progress';

type TableState = 'done' | 'current' | 'waiting';

const MODULE_STATES: Readonly<Record<ImportLoadModule['state'], TableState>> = {
  done: 'done',
  loading: 'current',
  waiting: 'waiting',
};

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
      class="mx-auto overflow-hidden rounded-2xl border border-border bg-surface"
      [class]="many() ? 'max-w-5xl md:flex' : 'max-w-2xl'"
      [attr.data-layout]="many() ? 'modules' : 'one'"
    >
      <!-- Vex and how far the whole load is -->
      <div
        class="flex flex-col items-center gap-4 p-5 text-center md:p-8"
        [class]="many() ? 'bg-primary/10 md:w-2/5 md:shrink-0 md:justify-center' : ''"
      >
        <app-import-vex [pose]="phase() === 'loading' ? 'working' : 'hello'" class="h-36 md:h-52" />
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
            <p class="flex items-start gap-2 text-left text-sm text-text-primary" role="status">
              <app-icon name="shield-alert" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
              <span class="flex min-w-0 flex-col gap-1">
                <span data-testid="approval">{{ copy.approvalText(view()?.approval?.required ?? 0) }}</span>
                @if (view()?.approval; as approval) {
                  <span class="font-medium" data-testid="approved">{{
                    copy.approved(approval.approved, approval.required)
                  }}</span>
                }
                <span class="text-xs text-text-secondary">{{ copy.approvalNext }}</span>
              </span>
            </p>
            @if (!foreign()) {
              <div class="flex flex-wrap items-center justify-center gap-2">
                <app-button variant="primary" data-testid="check-approvals" [loading]="checking()" (clicked)="checkApprovals()">{{
                  approvalAction
                }}</app-button>
                @if (adjustments() > 0) {
                  <app-button
                    variant="outline"
                    data-testid="exclude"
                    [loading]="excluding()"
                    (clicked)="excludeOpen.set(true)"
                    >{{ copy.exclude }}</app-button
                  >
                }
              </div>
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
                @if (!many() && tables()[0]?.rows; as rows) {
                  <p class="text-sm text-text-secondary" [attr.data-state]="tables()[0].state">
                    <span class="sr-only">{{ tables()[0].label }}: </span>
                    <span data-testid="table-rows">{{ rows }}</span>
                  </p>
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
                  <span class="flex min-w-0 items-center gap-1.5 text-left text-sm text-text-secondary" data-testid="time">
                    <app-icon name="timer" [size]="14" class="shrink-0" aria-hidden="true" />
                    {{ timeText() }}
                  </span>
                </div>
              </div>
            }

            @if (counters().length > 0) {
              <ul class="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm text-text-secondary" data-testid="counters">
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
          <p class="flex items-start gap-2 text-left text-sm text-text-secondary">
            <app-icon name="bell" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
            {{ revertCopy.canLeave }}
          </p>
        } @else if (!foreign() && !slow()) {
          <p class="flex items-start gap-2 text-left text-sm text-text-secondary">
            <app-icon name="bell" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
            {{ copy.canLeave }}
          </p>
        }

        @if (stopping()) {
          <p class="text-sm text-text-secondary" role="status">{{ copy.stopping }}</p>
        } @else if (canStop()) {
          <app-button
            variant="outline"
            size="sm"
            customClasses="bg-surface"
            data-testid="stop"
            (clicked)="stopOpen.set(true)"
          >
            <app-icon slot="icon" name="square" [size]="14" />
            {{ copy.stop }}
          </app-button>
        }
      </div>

      <!-- Module by module, in the order they load -->
      @if (many()) {
        <ul class="flex min-w-0 flex-1 flex-col p-3 md:justify-center md:p-6" [attr.aria-label]="copy.tablesLabel">
          @for (table of tables(); track table.target) {
            <li
              class="flex flex-col gap-2 rounded-xl px-3 py-2.5 text-sm"
              [class]="table.state === 'current' ? 'bg-primary/10 font-semibold text-text-primary' : 'text-text-secondary'"
              [attr.data-state]="table.state"
            >
              <span class="flex items-center gap-3">
                <app-icon
                  class="shrink-0"
                  [name]="table.icon.name"
                  [size]="18"
                  [class]="table.icon.css"
                  [spin]="table.state === 'current'"
                  aria-hidden="true"
                />
                <span class="min-w-0 flex-1" [class.text-text-primary]="table.state === 'done'"
                  >{{ table.label }}@if (table.state !== 'waiting') {
                    <span class="sr-only">, {{ copy.tableState[table.state] }}</span>
                  }</span
                >
                @if (table.rows) {
                  <span class="shrink-0 text-xs tabular-nums" data-testid="table-rows">{{ table.rows }}</span>
                }
              </span>
              @if (table.state === 'current' && table.percent !== null) {
                <span class="block h-1 w-full overflow-hidden rounded-full bg-primary/15" aria-hidden="true">
                  <span
                    class="block h-full w-full origin-left rounded-full bg-primary motion-safe:transition-transform motion-safe:duration-500"
                    [style.transform]="'scaleX(' + table.percent / 100 + ')'"
                  ></span>
                </span>
              }
            </li>
          }
        </ul>
      }
      <p class="sr-only" aria-live="polite">{{ announcement() }}</p>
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

    @if (excludeOpen() && adjustments() > 0) {
      <app-confirmation-modal
        [(isOpen)]="excludeOpen"
        [title]="copy.excludeTitle"
        [message]="excludeText()"
        [confirmText]="copy.exclude"
        [cancelText]="copy.excludeBack"
        (confirm)="exclude()"
        (cancel)="excludeOpen.set(false)"
      />
    }
  `,
})
export class ApplyLoadingComponent {
  readonly store = inject(ImportRunStore);
  private readonly api = inject(ImportRunApi);
  private readonly applyApi = inject(ImportApplyApi);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_APPLY_COPY;
  readonly revertCopy = IMPORT_REVERT_COPY;
  /** Same words for the time as «Analizando». */
  readonly time = IMPORT_ANALYZE_COPY;
  readonly approvalAction = IMPORT_SCREEN_PRIMARY.approval;
  readonly stopOpen = signal(false);
  readonly checking = signal(false);
  readonly excluding = signal(false);

  protected readonly view = this.store.view;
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
  /** What «Excluir ajustes y seguir» leaves out; only while the load waits for approvals. */
  readonly adjustments = computed(() => (this.phase() === 'approval' ? (this.view()?.approval?.adjustments ?? 0) : 0));
  /** Closes with the wait it was asked in: another wait asks again. */
  readonly excludeOpen = linkedSignal<boolean, boolean>({ source: () => this.adjustments() > 0, computation: () => false });
  readonly excludeText = computed(() => {
    const left = this.adjustments();
    return this.copy.excludeText(left, Math.min(this.view()?.approval?.approved ?? 0, left));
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
      return recallApplyProgress(view ?? { public_id: '', revision: -1 });
    },
  });
  /** The stream says it; opened before its first event, what the server already counted, never «0 %» beside «5 de 7». */
  readonly percent = computed(() => this.progress().percent || this.counted());
  private readonly counted = computed(() => {
    const [done, total] = this.tables().reduce((sum, table) => [sum[0] + table.done, sum[1] + table.total], [0, 0]);
    // Only the server says when it ended.
    return total === 0 ? 0 : Math.min(99, Math.floor((done / total) * 100));
  });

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

  /** What the server says of each module; the stream keeps it up to date in the view. */
  private readonly modules = computed(() => this.view()?.load_modules ?? []);
  /** One line per module, in the order they load. */
  readonly tables = computed(() => {
    const view = this.view();
    // An undo may be only of some modules, and its figures are not the ones of the load.
    if (!view || this.reverting()) return [];
    const totals = new Map<ImportTargetKey, number>();
    for (const table of view.tables) {
      if (!table.target || importTableStaysOut(table)) continue;
      totals.set(table.target, (totals.get(table.target) ?? 0) + table.counts.create + table.counts.update);
    }
    const modules = new Map(this.modules().map((module) => [module.target, module]));
    const { current } = this.progress();
    return importInLoadOrder(view, [...totals], ([target]) => target).map(([target, total]) => {
      const module = modules.get(target);
      const state: TableState = module ? MODULE_STATES[module.state] : target === current ? 'current' : 'waiting';
      const { written, errors } = module ?? {};
      const rows =
        written === undefined || errors === undefined
          ? ''
          : state === 'waiting' && written + errors === 0
            ? this.copy.tableWaiting
            : total > 0
              ? this.copy.tableRows(Math.min(written, total), total, errors)
              : '';
      const percent = written === undefined || errors === undefined || total === 0 ? null : Math.min(100, ((written + errors) / total) * 100);
      const done = Math.min(total, (written ?? 0) + (errors ?? 0));
      return { target, state, rows, percent, done, total, label: IMPORT_TARGET_LABELS[target], icon: STATE_ICONS[state] };
    });
  });
  /** Several modules: each one has its line; a single one is told by the bar. */
  readonly many = computed(() => this.tables().length > 1);
  /** Changes only with the module: never read out per percentage (P7). */
  readonly announcement = computed(() => {
    const tables = this.tables();
    const current = tables.find((table) => table.state === 'current');
    const finished = tables.filter((table) => table.state === 'done').at(-1);
    return current ? this.copy.tableAnnouncement(finished?.label ?? '', current.label) : '';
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

  /** Before its first load, a queued import is discarded (the shell offers it), not stopped. */
  readonly canStop = computed(() => {
    const view = this.view();
    if (!view || this.foreign()) return false;
    return (
      (view.status === 'applying' && view.confirm_mode !== 'save_only') ||
      (view.status === 'queued' && view.completed_at !== null) ||
      (view.status === 'needs_input' && importLoadWrote(view))
    );
  });

  constructor() {
    effect(() => {
      const event = this.store.progress();
      untracked(() => {
        const view = this.view();
        if (!view) return;
        const next = nextApplyProgress(this.progress(), view, event);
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

  /** «Revisar aprobaciones»: the server asks for them now; with none left the load goes on (§5.3.2). */
  async checkApprovals(): Promise<void> {
    const id = this.view()?.public_id;
    if (!id || this.checking() || this.excluding()) return;
    const seen = (): string => {
      const { approved, required } = this.view()?.approval ?? {};
      return `${approved}/${required}`;
    };
    const before = seen();
    this.checking.set(true);
    const outcome = await firstValueFrom(this.applyApi.checkApprovals(id)).then(
      (answer) => answer.outcome,
      () => null,
    );
    const read = await this.store.refresh();
    this.checking.set(false);
    if (!outcome) this.toast.error(this.copy.approvalError);
    // Without this the button seems to do nothing.
    else if (read && this.view()?.status === 'needs_input' && seen() === before) {
      this.toast.info(outcome === 'checking' ? this.copy.approvalChecking : this.copy.approvalUnchanged);
    }
  }

  /** «Excluir ajustes y seguir»: the server decides whether the load was still waiting. */
  async exclude(): Promise<void> {
    this.excludeOpen.set(false);
    const view = this.view();
    if (!view || this.excluding()) return;
    this.excluding.set(true);
    const failed = await firstValueFrom(this.applyApi.excludeAdjustments(view.public_id, view.revision)).then(
      () => null,
      (error: unknown) => error,
    );
    if (failed) {
      const { errorCode } = parseApiError(failed);
      if (errorCode === 'IMPORT_RUN_STATE_CONFLICT') this.toast.info(this.copy.excludeChanged);
      else if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') this.toast.info(this.copy.excludeStale);
      // The server kept the answer and only the launch failed.
      else if (errorCode === 'IMPORT_RUN_ENQUEUE_FAILED') this.toast.error(this.copy.excludeNotLaunched);
      else this.toast.error(this.copy.excludeError);
    }
    // Also when it failed: the load may have gone on by itself.
    await this.store.refresh();
    this.excluding.set(false);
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
