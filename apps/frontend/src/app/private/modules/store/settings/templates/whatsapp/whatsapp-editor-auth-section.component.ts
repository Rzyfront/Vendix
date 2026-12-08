import { ChangeDetectionStrategy, Component, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { WA_TEMPLATE_LIMITS } from '../../../../../../shared/constants/whatsapp-templates';
import type { FieldErrorFn } from './whatsapp-editor.model';

/**
 * QUI-1199 (H27) · «Código de verificación» card of an authentication
 * template (Meta fixes its text). Its three settings are two-way models the
 * page binds to its own signals.
 */
@Component({
  selector: 'app-wa-auth-section',
  standalone: true,
  imports: [FormsModule, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-auth-section">
      <p class="text-sm font-medium text-text-primary">Código de verificación</p>
      <p class="text-xs text-text-secondary">
        Meta fija el mensaje de autenticación: el código llega en el cuerpo y el cliente lo copia con un botón.
      </p>
      <label class="flex items-center gap-2 text-sm text-text-primary">
        <input
          type="checkbox"
          class="h-4 w-4 accent-[var(--color-primary)]"
          data-testid="wa-auth-security"
          [disabled]="readOnly()"
          [ngModel]="security()"
          (ngModelChange)="security.set(!!$event)"
        />
        Recomendación de seguridad
      </label>
      <app-input
        label="Vence en (minutos)"
        type="number"
        placeholder="Opcional, de 1 a 90"
        [disabled]="readOnly()"
        [error]="errorOf()('authentication.code_expiration_minutes')"
        [ngModel]="expiry()"
        (ngModelChange)="expiry.set($event === null || $event === undefined ? '' : '' + $event)"
      ></app-input>
      <app-input
        label="Texto del botón"
        [maxlength]="limits.BUTTON_TEXT_MAX"
        [disabled]="readOnly()"
        [error]="errorOf()('authentication.button_text')"
        [ngModel]="buttonText()"
        (ngModelChange)="buttonText.set($event ?? '')"
      ></app-input>
    </div>
  `,
})
export class WhatsappEditorAuthSectionComponent {
  readonly readOnly = input(false);
  readonly errorOf = input.required<FieldErrorFn>();
  readonly security = model(true);
  /** Minutes the code lasts, as typed (empty for none). */
  readonly expiry = model('');
  readonly buttonText = model('');

  protected readonly limits = WA_TEMPLATE_LIMITS;
}
