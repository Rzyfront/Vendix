import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';

import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ImportProgressBarComponent } from '../../../components/import-progress-bar/import-progress-bar.component';
import { IMPORT_ANALYZE_COPY, IMPORT_ANALYZE_STAGES } from '../../../constants/copy/analyze';
import { isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import {
  analyzeOverallPercent,
  analyzePosition,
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

/** Wait before reading again an import the stream already took out of the analysis. */
export const IMPORT_ANALYZE_RECHECK_MS = 4_000;

/**
 * Screen «Analizando» for Excel and CSV (ODD §14.4, §13.1, §18.4): one bar,
 * the stages and one time, all from the server. It only reads the store, which
 * follows the import by stream with polling as backup; the run shell moves to
 * «Revisar» or to the closure on its own and owns «Descartar importación» and
 * the lost connection notice. Reading with AI (permission, pause) is u5-02.
 */
@Component({
  selector: 'app-import-analyze-step',
  standalone: true,
  imports: [IconComponent, ImportProgressBarComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      <h1 tabindex="-1" class="text-lg font-bold text-text-primary focus:outline-none md:text-xl">
        {{ copy.title }}
      </h1>

      @if (analyzing()) {
        <section class="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-4">
          <div class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <span class="text-sm font-bold text-text-primary" aria-hidden="true">{{ copy.percent(percent()) }}</span>
              <span class="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary" data-testid="time">
                <app-icon name="timer" [size]="14" aria-hidden="true" />
                {{ timeText() }}
              </span>
            </div>
            <app-import-progress-bar [percent]="percent()" [valueText]="valueText()" [label]="copy.progressLabel" />
          </div>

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
                  [spin]="stage.state === 'current'"
                  aria-hidden="true"
                />
                <span>{{ stage.label }}<span class="sr-only">, {{ copy.stageState[stage.state] }}</span></span>
              </li>
            }
          </ol>

          <p class="sr-only" aria-live="polite">{{ announcement() }}</p>
        </section>

        <!-- «Está tardando…» already says the person can leave. -->
        @if (!foreign() && !slow()) {
          <p class="text-xs text-text-secondary">{{ copy.canLeave }}</p>
        }
      }
    </div>
  `,
})
export class AnalyzeStepComponent {
  private readonly store = inject(ImportRunStore);

  readonly copy = IMPORT_ANALYZE_COPY;

  readonly analyzing = computed(() => this.store.view()?.status === 'analyzing');
  readonly foreign = computed(() => {
    const view = this.store.view();
    return !!view && isForeignImport(view);
  });

  /** The view carries the last stage, whether it came by stream or by polling. */
  private readonly position = computed(() => analyzePosition(this.store.view()?.message_key ?? ''));

  readonly slow = computed(() => this.position().slow);

  readonly percent = computed(() => {
    const view = this.store.view();
    if (!view) return 0;
    const { index, stage } = this.position();
    const known = [stagePercentOf(view, this.store.progress()), recallStagePercent(view)].find(
      (progress) => progress?.stage === stage,
    );
    return analyzeOverallPercent(index, known?.percent ?? 0);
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
    const current = this.position().index;
    return IMPORT_ANALYZE_STAGES.map((key, index) => {
      const state: StageState = index < current ? 'done' : index === current ? 'current' : 'pending';
      return { key, state, label: this.copy.stages[key], icon: STAGE_ICONS[state] };
    });
  });

  /** Changes only with the stage: never read out per percentage (P7). */
  readonly announcement = computed(() => {
    const { index, stage } = this.position();
    return this.copy.stageAnnouncement(this.copy.stages[stage], index + 1, IMPORT_ANALYZE_STAGES.length);
  });

  constructor() {
    effect(() => {
      const view = this.store.view();
      const progress = view && stagePercentOf(view, this.store.progress());
      if (progress) rememberStagePercent(progress);
    });

    // The stream said the analysis ended but reading the import failed: with
    // the stream open nobody polls, so the screen would stay here for good.
    effect((onCleanup) => {
      const event = this.store.progress();
      if (!event || event.status === 'analyzing' || !this.analyzing()) return;
      const timer = setInterval(() => void this.store.refresh(), IMPORT_ANALYZE_RECHECK_MS);
      onCleanup(() => clearInterval(timer));
    });
  }
}
