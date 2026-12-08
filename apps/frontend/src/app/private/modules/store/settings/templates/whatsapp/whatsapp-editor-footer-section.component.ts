import { ChangeDetectionStrategy, Component, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { WA_TEMPLATE_LIMITS } from '../../../../../../shared/constants/whatsapp-templates';
import type { FieldErrorFn } from './whatsapp-editor.model';

/** QUI-1199 (H27) · Optional «Pie de mensaje» card of the standard WhatsApp format. */
@Component({
  selector: 'app-wa-footer-section',
  standalone: true,
  imports: [FormsModule, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4">
      <label class="flex items-center gap-2 text-sm font-medium text-text-primary">
        <input
          type="checkbox"
          class="h-4 w-4 accent-[var(--color-primary)]"
          [disabled]="readOnly()"
          [ngModel]="enabled()"
          (ngModelChange)="enabled.set(!!$event)"
        />
        Pie de mensaje (opcional)
      </label>
      @if (enabled()) {
        <app-input
          label="Pie"
          placeholder="Ej.: Responde STOP para dejar de recibir mensajes"
          [maxlength]="limits.FOOTER_MAX"
          [disabled]="readOnly()"
          [error]="errorOf()('footer.text')"
          [helperText]="text().length + ' / ' + limits.FOOTER_MAX + ' caracteres. No admite variables.'"
          [ngModel]="text()"
          (ngModelChange)="textChange.emit($event)"
        ></app-input>
      }
    </div>
  `,
})
export class WhatsappEditorFooterSectionComponent {
  readonly readOnly = input(false);
  readonly errorOf = input.required<FieldErrorFn>();
  /** The template has a footer. */
  readonly enabled = model(false);
  readonly text = input('');
  readonly textChange = output<string>();

  protected readonly limits = WA_TEMPLATE_LIMITS;
}
