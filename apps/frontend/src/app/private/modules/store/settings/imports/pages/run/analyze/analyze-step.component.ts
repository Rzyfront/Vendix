import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';

import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import type { ImportProgressEvent, ImportRunView } from '../../../../../../../../shared/constants/imports-contract';
import { AiTopupModalComponent } from '../../../../../subscription/components/ai-topup/ai-topup-modal.component';
import { ImportAiConsentCardComponent } from '../../../components/import-ai-consent-card/import-ai-consent-card.component';
import { ImportEditsLostConfirmComponent } from '../../../components/import-reread-confirm/import-edits-lost-confirm.component';
import { ImportAiUsageChipComponent } from '../../../components/import-ai-usage-chip/import-ai-usage-chip.component';
import { ImportProgressBarComponent } from '../../../components/import-progress-bar/import-progress-bar.component';
import { ImportVexComponent } from '../../../components/import-vex/import-vex.component';
import { IMPORT_ANALYZE_COPY, type ImportAnalyzeStage } from '../../../constants/copy/analyze';
import type { ImportAiAnswerResult, ImportAiReadAnswer } from '../../../services/analyze.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore, importWaitsForAi } from '../../../state/import-run.store';
import { AddedFilesComponent } from './added-files.component';
import { AnalyzeManualEntryComponent } from './analyze-manual-entry.component';
import { AiPauseBannerComponent } from './ai-pause-banner.component';
import { importAiOn } from './analyze-ai-model';
import {
  type AnalyzeAiReading,
  analyzeAiReading,
  analyzeOverallPercent,
  analyzePosition,
  analyzeQueued,
  analyzeReadsWithAi,
  analyzeStages,
  recallStagePercent,
  rememberStagePercent,
  stagePercentOf,
} from './analyze-progress';

type StageState = 'done' | 'current' | 'pending';

const STAGE_ICONS: Readonly<Record<StageState, { name: string; css: string }>> = {
  done: { name: 'check-circle', css: 'text-success' },
  current: { name: 'loader-2', css: 'text-info' },
  pending: { name: 'circle', css: 'text-text-secondary' },
};
const PAUSED_ICON = { name: 'pause', css: 'text-warning' };

/** Wait before reading again an import the stream already took out of the analysis. */
export const IMPORT_ANALYZE_RECHECK_MS = 4_000;

/** Once the time the balance comes back arrives, the import is read again this often, this many times. */
export const IMPORT_AI_WAKE_MS = 30_000;
export const IMPORT_AI_WAKE_TRIES = 10;
/** Longest wait a browser timer holds. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Screen «Analizando» (ODD §14.4, §13.1): one bar, the stages and one time,
 * all from the server. When it needs the person, the permission card takes the
 * place of the bar (`ai_consent`) or the pause goes under the stages
 * (`ai_quota`); nothing is read with AI without a click there (SP8). The
 * run shell moves to «Revisar» or to the closure on its own and owns
 * «Descartar importación» and the lost connection notice.
 */
@Component({
  selector: 'app-import-analyze-step',
  standalone: true,
  imports: [
    AddedFilesComponent,
    AiPauseBannerComponent,
    AiTopupModalComponent,
    AnalyzeManualEntryComponent,
    IconComponent,
    ImportAiConsentCardComponent,
    ImportAiUsageChipComponent,
    ImportEditsLostConfirmComponent,
    ImportProgressBarComponent,
    ImportVexComponent,
    NgTemplateOutlet,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="mx-auto flex max-w-2xl flex-col gap-3 md:gap-4">
      @if (analyzing()) {
        <section
          class="flex flex-col items-center gap-5 rounded-2xl border border-border bg-surface p-5 text-center md:p-8"
        >
          <app-import-vex pose="working" class="h-40 md:h-52" />
          <ng-container [ngTemplateOutlet]="heading" />
          <div class="flex w-full flex-col gap-3">
            <app-import-progress-bar
              [large]="true"
              [percent]="percent()"
              [valueText]="valueText()"
              [label]="copy.progressLabel"
            />
            <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <span class="text-2xl font-bold tabular-nums text-text-primary" aria-hidden="true">{{
                copy.percent(percent())
              }}</span>
              <span class="flex min-w-0 items-center gap-1.5 text-left text-sm text-text-secondary" data-testid="time">
                <app-icon name="timer" [size]="14" class="shrink-0" aria-hidden="true" />
                {{ timeText() }}
              </span>
            </div>
          </div>

          <div class="w-fit text-left">
            <ng-container [ngTemplateOutlet]="stageList" />
          </div>
          <ng-container [ngTemplateOutlet]="aiLine" />

          <!-- «Está tardando…» already says the person can leave. -->
          @if (!foreign() && !slow()) {
            <p class="text-sm text-text-secondary">{{ copy.canLeave }}</p>
          }
          <p class="sr-only" aria-live="polite">{{ announcement() }}</p>
        </section>
      } @else {
        <div class="flex items-center gap-3">
          @if (waiting()) {
            <app-import-vex pose="checklist" class="h-16" />
          }
          <ng-container [ngTemplateOutlet]="heading" />
        </div>
      }
      @if (!analyzing() && waiting() && store.view(); as view) {
        @if (view.needs_input_reason === 'ai_consent') {
          <ng-container [ngTemplateOutlet]="stageList" />
          <app-import-ai-consent-card
            [run]="view"
            [busy]="store.busy() === 'ai'"
            (answered)="answer($event)"
            (topup)="topupOpen.set(true)"
          />
        } @else {
          <section class="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-4">
            <ng-container [ngTemplateOutlet]="stageList" />
            <app-import-ai-pause-banner
              [run]="view"
              [busy]="store.busy() === 'ai'"
              [scheduled]="scheduled() !== null"
              [scheduledAt]="scheduled()?.at ?? null"
              (resume)="resume($event)"
              (leave)="answer({ mode: 'skip' })"
              (writeByHand)="manual()?.open()"
              (topup)="topupOpen.set(true)"
            />
            <ng-container [ngTemplateOutlet]="aiLine" />
          </section>
          <app-import-analyze-manual-entry />
        }
        @if (canAdd()) {
          <app-import-analyze-added-files [scheduled]="scheduled() !== null" />
        }
      }
    </div>

    <ng-template #heading>
      <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">
        {{ copy.title }}
      </h1>
    </ng-template>

    <ng-template #stageList>
      <ol class="flex flex-col gap-2" [attr.aria-label]="copy.stagesLabel">
        @for (stage of stages(); track stage.key) {
          <li
            class="flex items-center gap-2 text-sm"
            [class]="stage.state === 'current' ? 'font-medium text-text-primary' : 'text-text-secondary'"
            [attr.aria-current]="stage.state === 'current' ? 'step' : null"
            [attr.data-state]="stage.state"
          >
            <app-icon
              [name]="stage.icon.name"
              [size]="16"
              [class]="stage.icon.css"
              [spin]="stage.state === 'current' && !paused()"
              aria-hidden="true"
            />
            <span
              >{{ stage.label }}@if (stage.state === 'current' && !paused() && aiDetail(); as detail) {
                <span class="tabular-nums" data-testid="page"> · {{ detail }}</span>
              }<span class="sr-only">, {{ copy.stageState[stage.state] }}</span></span
            >
          </li>
        }
      </ol>
    </ng-template>

    <ng-template #aiLine>
      @if (aiRun(); as view) {
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="ai-line">
          <app-import-ai-usage-chip [run]="view" (topupPurchased)="store.refresh()" />
          @if (columnsEstimate(); as text) {
            <span class="text-xs text-text-secondary">{{ text }}</span>
          }
        </div>
      }
    </ng-template>

    @if (losing(); as edits) {
      <app-import-edits-lost-confirm by="skip_ai" [edits]="edits" (confirmed)="skipAnyway()" (closed)="losing.set(null)" />
    }
    @if (waiting() || topupOpen()) {
      <app-ai-topup-modal [isOpen]="topupOpen()" (isOpenChange)="onTopupOpen($event)" (purchased)="store.refresh()" />
    }
  `,
})
export class AnalyzeStepComponent {
  readonly store = inject(ImportRunStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly copy = IMPORT_ANALYZE_COPY;
  readonly topupOpen = signal(false);
  /** Corrections «Seguir sin IA» would take, waiting for the person to accept it. */
  readonly losing = signal<number | null>(null);
  private countingEdits = false;
  readonly manual = viewChild(AnalyzeManualEntryComponent);

  readonly analyzing = computed(() => this.store.view()?.status === 'analyzing');
  readonly waiting = computed(() => {
    const view = this.store.view();
    return !!view && importWaitsForAi(view);
  });
  readonly paused = computed(() => {
    const view = this.store.view();
    return view && importWaitsForAi(view) && view.needs_input_reason === 'ai_quota' ? view : null;
  });
  readonly foreign = computed(() => {
    const view = this.store.view();
    return !!view && isForeignImport(view);
  });
  readonly canAdd = computed(() => !this.foreign() && (this.store.view()?.available_actions.length ?? 0) > 0);

  private readonly withAi = computed(() => {
    const view = this.store.view();
    return !!view && analyzeReadsWithAi(view);
  });

  /** The view carries the last stage, whether it came by stream or by polling. */
  private readonly position = computed(() => {
    const key = this.paused() ? 'imports.progress.reading_ai' : (this.store.view()?.message_key ?? '');
    return analyzePosition(key, this.withAi());
  });

  readonly slow = computed(() => this.position().slow);

  /** Pages read with AI across the jobs of this analysis; it never goes back. */
  private readonly aiReading = linkedSignal<
    { view: ImportRunView | null; event: ImportProgressEvent | null },
    AnalyzeAiReading | null
  >({
    source: () => ({ view: this.store.view(), event: this.store.progress() }),
    computation: ({ view, event }, previous) =>
      view && this.position().stage === 'reading_ai'
        ? analyzeAiReading(view, event, previous?.value ?? undefined)
        : null,
  });

  readonly percent = computed(() => {
    const view = this.store.view();
    if (!view) return 0;
    const { index, stage } = this.position();
    const reading = this.aiReading();
    if (reading) return analyzeOverallPercent(index, reading.percent, analyzeStages(this.withAi()).length);
    const known = [stagePercentOf(view, this.store.progress()), recallStagePercent(view)].find(
      (progress) => progress?.stage === stage,
    );
    return analyzeOverallPercent(index, known?.percent ?? 0, analyzeStages(this.withAi()).length);
  });

  readonly timeText = computed(() => {
    if (this.position().slow) return this.foreign() ? this.copy.slowForeign : this.copy.slow;
    const range = this.store.view()?.eta_range;
    return range ? this.copy.timeLeft(range) : this.copy.timeUnknown;
  });

  /** «58 %, faltan 1 a 2 minutos». */
  readonly valueText = computed(() => {
    const percent = this.copy.percent(this.percent());
    if (this.position().slow) return `${percent}, ${this.copy.slowSpoken}`;
    const range = this.store.view()?.eta_range;
    return range ? `${percent}, ${this.copy.timeLeftSpoken(range)}` : percent;
  });

  readonly stages = computed(() => {
    const list = analyzeStages(this.withAi());
    // The permission card takes the place of what is left: only what is done stays above it.
    if (this.waiting() && !this.paused()) return [this.stage('reading', 'done')];
    const current = this.position().index;
    return list.map((key, index) =>
      this.stage(key, index < current ? 'done' : index === current ? 'current' : 'pending'),
    );
  });

  /** «página 12 de 40» of the file being read with AI, or its wait for a turn. */
  readonly aiDetail = computed(() => {
    const view = this.store.view();
    if (!view || this.position().stage !== 'reading_ai') return null;
    if (analyzeQueued(view.message_key)) return this.copy.waitingTurn;
    const reading = this.aiReading();
    if (!reading) return null;
    const next = view.sources.find(({ source_id }) => {
      const file = reading.files[source_id];
      return file && file.read < file.total;
    });
    const file = reading.files[reading.current ?? next?.source_id ?? -1];
    return file ? this.copy.page(Math.min(file.read + 1, file.total), file.total) : null;
  });

  /** The AI line: only while the importer uses AI and there is something to say (§14.4, D21). */
  readonly aiRun = computed(() => {
    const view = this.store.view();
    if (!view || !importAiOn()) return null;
    const known =
      !!view.classifier_estimate || view.counters.ai_tokens > 0 || this.withAi() || view.ai_plan_enabled === false;
    return known ? view : null;
  });

  readonly columnsEstimate = computed(() => {
    const percent = this.store.view()?.classifier_estimate?.percent_of_available;
    return percent ? this.copy.columnsEstimate(percent) : null;
  });

  /** Asked in this visit to go on when the balance is back; the server view does not say it. */
  private readonly schedule = signal<{ public_id: string; at: string | null } | null>(null);
  readonly scheduled = computed(() => {
    const [asked, view] = [this.schedule(), this.paused()];
    return asked && view && asked.public_id === view.public_id && !view.ai_consent?.resume_error ? asked : null;
  });

  /** When the balance is back; a text, so reading the import again does not restart the wait. */
  private readonly wakeAt = computed(() => {
    const view = this.store.view();
    if (!view || !this.waiting()) return null;
    const scheduled = this.scheduled();
    // «Reanudar ahora» is already on screen: nothing else to wait for.
    if (!scheduled && view.available_actions.includes('resume_now')) return null;
    return scheduled?.at ?? view.ai_consent?.resets_at ?? null;
  });

  /** Changes only with the stage: never read out per percentage (P7). */
  readonly announcement = computed(() => {
    const { index, stage } = this.position();
    return this.copy.stageAnnouncement(this.copy.stages[stage], index + 1, analyzeStages(this.withAi()).length);
  });

  constructor() {
    effect(() => {
      const view = this.store.view();
      const progress = view && stagePercentOf(view, this.store.progress());
      const reading = this.aiReading();
      if (view && reading && this.analyzing()) {
        const { public_id, revision, percent } = reading;
        rememberStagePercent({ public_id, revision, stage: 'reading_ai', percent });
      } else if (progress) rememberStagePercent(progress);
    });

    // Waiting has no stream: when the balance is back the import is read
    // again, so what was scheduled (or «Reanudar ahora») shows on its own.
    // It only reads the import; it never resumes the reading (SP8).
    effect((onCleanup) => {
      const at = Date.parse(this.wakeAt() ?? '');
      if (Number.isNaN(at)) return;
      let tries = 0;
      let timer: ReturnType<typeof setTimeout>;
      const wait = (ms: number): void => {
        timer = setTimeout(() => {
          const left = at - Date.now();
          if (left > 0) return wait(left);
          void this.store.refresh();
          tries += 1;
          if (tries < IMPORT_AI_WAKE_TRIES) wait(IMPORT_AI_WAKE_MS);
        }, Math.min(ms, MAX_TIMER_MS));
      };
      wait(Math.max(0, at - Date.now()));
      onCleanup(() => clearTimeout(timer));
    });

    // The stream said the analysis ended but reading the import failed: with
    // the stream open nobody polls, so the screen would stay here for good.
    effect((onCleanup) => {
      const event = this.store.progress();
      if (!event || event.status === 'analyzing' || !this.analyzing()) return;
      const timer = setInterval(() => void this.store.refresh(), IMPORT_ANALYZE_RECHECK_MS);
      onCleanup(() => clearInterval(timer));
    });

    // The card, the pause and the bar replace each other inside this screen:
    // whoever was on a button that left keeps the focus here (P7).
    let previous: string | null = null;
    effect(() => {
      const view = this.store.view();
      const phase = `${view?.status}:${view?.needs_input_reason}`;
      if (previous !== null && previous !== phase) this.keepFocus();
      previous = phase;
    });
  }

  /** «Seguir sin IA» leaves out the pages read in part: with corrections in their rows, it says so before. */
  async answer(answer: ImportAiReadAnswer): Promise<void> {
    if (answer.mode === 'skip') {
      if (this.countingEdits) return;
      this.countingEdits = true;
      const edits = await this.store.editsLost();
      this.countingEdits = false;
      if (edits === null) return;
      if (edits > 0) {
        this.losing.set(edits);
        return;
      }
    }
    await this.send(answer);
  }

  async skipAnyway(): Promise<void> {
    this.losing.set(null);
    await this.send({ mode: 'skip' });
  }

  private async send(answer: ImportAiReadAnswer): Promise<void> {
    const result = await this.store.readWithAi(answer);
    if (result && answer.at_reset) this.remember(result);
    this.keepFocus();
  }

  async resume(atReset: boolean): Promise<void> {
    const result = await this.store.resumeAi(atReset);
    if (result && atReset) this.remember(result);
    this.keepFocus();
  }

  /** Closed with or without a purchase: the import is read again; it never reads with AI on its own. */
  onTopupOpen(open: boolean): void {
    this.topupOpen.set(open);
    if (!open) void this.store.refresh();
  }

  private remember(result: ImportAiAnswerResult): void {
    const view = this.store.view();
    if (!view || result.status !== 'needs_input') return;
    this.schedule.set({ public_id: view.public_id, at: result.resume_at ?? null });
  }

  /** Only when the focused control left or got disabled: it never takes the focus from somewhere else. */
  private keepFocus(): void {
    afterNextRender(
      () => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        const host = this.host.nativeElement;
        (host.querySelector<HTMLElement>('[data-ai-heading]') ?? host.querySelector<HTMLElement>('h1'))?.focus();
      },
      { injector: this.injector },
    );
  }

  private stage(key: ImportAnalyzeStage, state: StageState) {
    return { key, state, label: this.copy.stages[key], icon: state === 'current' && this.paused() ? PAUSED_ICON : STAGE_ICONS[state] };
  }
}
