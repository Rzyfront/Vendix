import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import type { ImportRunActionId, ImportRunView } from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_AI_COPY } from '../../../constants/copy/analyze';
import { IMPORT_ACTION_LABELS } from '../../../constants/copy/common';
import { type ImportAiButton, aiReadCount, importWhen } from './analyze-ai-model';

export type ImportAiPauseRun = Pick<
  ImportRunView,
  'sources' | 'ai_consent' | 'available_actions' | 'ai_plan_enabled'
>;

/**
 * Pause of the reading because the AI balance ran out (ODD §8.5, §14.4,
 * §14.9), under the list of stages: an alert inside a list is not read well. It
 * only offers what the server offers and never resumes without a click.
 */
@Component({
  selector: 'app-import-ai-pause-banner',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <app-alert-banner tone="token" variant="warning" icon="pause">
      <span data-testid="pause-text">{{ text() }}</span>
      @if (resumeError(); as error) {
        <span class="mt-1 flex items-start gap-1.5" data-testid="resume-error">
          <app-icon name="alert-circle" [size]="14" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ error }}
        </span>
      }
      @if (scheduled()) {
        <span class="mt-1 flex items-start gap-1.5" data-testid="scheduled">
          <app-icon name="clock" [size]="14" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ copy.scheduled(scheduledWhen()) }}
        </span>
      }
      @if (buttons().length > 0) {
        <div bannerActions class="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          @for (button of buttons(); track button.id) {
            <app-button
              [variant]="button.variant"
              size="sm"
              class="w-full sm:w-auto"
              [fullWidth]="true"
              [loading]="busy() && pressed() === button.id"
              (clicked)="press(button.id)"
            >
              <app-icon slot="icon" [name]="button.icon" [size]="14" />
              {{ button.label }}
            </app-button>
          }
        </div>
      }
    </app-alert-banner>
  `,
})
export class AiPauseBannerComponent {
  private readonly settings = inject(StoreSettingsFacade);

  readonly run = input.required<ImportAiPauseRun>();
  readonly busy = input(false);
  /** The person already asked to go on when the balance is back (known only in this visit). */
  readonly scheduled = input(false);
  readonly scheduledAt = input<string | null>(null);

  readonly topup = output<void>();
  /** `true`: when the balance is back. */
  readonly resume = output<boolean>();
  /** «Continuar con lo leído»: the rest stays unread and the import goes to «Revisar». */
  readonly leave = output<void>();
  /** «Escribir a mano»: the pages keep waiting; only the ones written leave the wait. */
  readonly writeByHand = output<void>();

  readonly copy = IMPORT_AI_COPY;
  readonly pressed = signal<ImportRunActionId | null>(null);

  private readonly when = computed(() => importWhen(this.run().ai_consent?.resets_at, this.settings.timezone()));
  readonly scheduledWhen = computed(() => importWhen(this.scheduledAt(), this.settings.timezone()) ?? this.when());

  private readonly canGoOn = computed(() =>
    (['resume_now', 'resume_at_reset', 'buy_topup'] as const).some((action) => this.offers(action)),
  );

  readonly text = computed(() => {
    const run = this.run();
    const actions = run.available_actions;
    // Only ways out are left: the document is gone, or the plan lost its AI.
    if (actions.length > 0 && !this.canGoOn()) {
      return run.ai_plan_enabled ? this.copy.pausedSourceGone : `${this.copy.pausedNoPlan}.`;
    }
    const { done, total } = aiReadCount(run.sources);
    const when = this.when();
    const parts: string[] = [this.copy.paused];
    if (total > 0) parts.push(this.copy.pausedRead(done, total));
    if (when) parts.push(this.copy.pausedBack(when));
    if (when && actions.length > 0 && !this.offers('resume_at_reset') && !this.offers('resume_now')) {
      parts.push(this.copy.pausedDraftEnds);
    }
    return parts.join(' ');
  });

  readonly resumeError = computed(() => {
    const code = this.run().ai_consent?.resume_error;
    if (!code) return null;
    const text = this.copy.resumeErrors[code] ?? this.copy.resumeErrorOther;
    return text === this.text() ? null : text;
  });

  /** The solid one first (§14.9). */
  readonly buttons = computed<ImportAiButton[]>(() => {
    const out: ImportAiButton[] = [];
    const add = (id: ImportRunActionId, icon: string, solid: ImportAiButton['variant'], label?: string): void => {
      if (!this.offers(id)) return;
      out.push({ id, icon, label: label ?? IMPORT_ACTION_LABELS[id], variant: out.length === 0 ? solid : 'outline' });
    };
    add('resume_now', 'play', 'ai');
    add('buy_topup', 'plus', 'primary');
    const when = this.when();
    if (!this.scheduled()) add('resume_at_reset', 'clock', 'ai', when ? this.copy.resumeAt(when) : undefined);
    add('continue_partial', 'skip-forward', 'primary');
    add('manual_entry', 'pencil', 'outline');
    return out;
  });

  private offers(action: ImportRunActionId): boolean {
    return this.run().available_actions.includes(action);
  }

  press(id: ImportRunActionId): void {
    if (this.busy()) return;
    this.pressed.set(id);
    if (id === 'buy_topup') this.topup.emit();
    else if (id === 'resume_now') this.resume.emit(false);
    else if (id === 'resume_at_reset') this.resume.emit(true);
    else if (id === 'manual_entry') this.writeByHand.emit();
    else this.leave.emit();
  }
}
