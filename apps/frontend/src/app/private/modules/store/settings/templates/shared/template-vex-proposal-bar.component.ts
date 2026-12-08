import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

/**
 * QUI-1199 (S9, D14) · Bar over an editor's preview while it shows a Vex
 * proposal: what Vex changed, «Aplicar» and «Descartar». The same decision as
 * the buttons of the proposal in the chat.
 */
@Component({
  selector: 'app-template-vex-proposal-bar',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="mb-3 flex flex-col gap-2 rounded-xl border border-primary/40 bg-primary/5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
      role="region"
      aria-label="Propuesta de Vex"
      aria-live="polite"
      data-testid="template-vex-proposal-bar"
    >
      <div class="flex min-w-0 items-start gap-2 text-sm text-text-primary">
        <app-icon name="sparkles" [size]="16" class="mt-0.5 shrink-0 text-primary" />
        <p class="min-w-0">
          <span class="font-semibold">Vista previa de la propuesta de Vex.</span>
          <span class="text-text-secondary"> {{ summary() }}</span>
          @if (applyHint()) {
            <span class="mt-0.5 block text-xs text-text-secondary" data-testid="template-vex-proposal-hint">{{ applyHint() }}</span>
          }
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <app-button
          size="sm"
          variant="outline"
          [disabled]="busy()"
          data-testid="template-vex-proposal-discard"
          (clicked)="discard.emit()"
        >
          <app-icon slot="icon" name="rotate-ccw" [size]="14" />
          Descartar
        </app-button>
        <app-button
          size="sm"
          variant="ai"
          [disabled]="busy()"
          data-testid="template-vex-proposal-apply"
          (clicked)="apply.emit()"
        >
          <app-icon slot="icon" name="check" [size]="14" />
          Aplicar
        </app-button>
      </div>
    </div>
  `,
})
export class TemplateVexProposalBarComponent {
  readonly summary = input.required<string>();
  /** Vex is still answering: the proposal can still change. */
  readonly busy = input(false);
  /** What «Aplicar» does in this editor, under the summary. */
  readonly applyHint = input('');

  readonly apply = output<void>();
  readonly discard = output<void>();
}
