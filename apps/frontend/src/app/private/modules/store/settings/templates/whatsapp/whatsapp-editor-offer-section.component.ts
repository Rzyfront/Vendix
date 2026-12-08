import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { WA_TEMPLATE_SPECIAL_LIMITS } from '../../../../../../shared/constants/whatsapp-templates';
import type { FieldErrorFn } from './whatsapp-editor.model';

/**
 * QUI-1199 (H27) · «Oferta por tiempo limitado» card of the WhatsApp editor:
 * the offer title and its countdown. The page owns the values.
 */
@Component({
  selector: 'app-wa-offer-section',
  standalone: true,
  imports: [FormsModule, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-offer-section">
      <p class="text-sm font-medium text-text-primary">Oferta por tiempo limitado</p>
      <p class="text-xs text-text-secondary">
        El cliente ve el título de la oferta y, si la activas, una cuenta regresiva hasta que vence. Lleva un
        botón de copiar código (primero) y un botón de enlace.
      </p>
      <app-input
        label="Título de la oferta"
        placeholder="Ej.: Solo por hoy"
        [maxlength]="special.OFFER_TEXT_MAX"
        [disabled]="readOnly()"
        [error]="errorOf()('limited_time_offer.text')"
        [helperText]="text().length + ' / ' + special.OFFER_TEXT_MAX + ' caracteres. Sin variables.'"
        [ngModel]="text()"
        (ngModelChange)="textChange.emit($event)"
      ></app-input>
      <label class="flex items-center gap-2 text-sm text-text-primary">
        <input
          type="checkbox"
          class="h-4 w-4 accent-[var(--color-primary)]"
          data-testid="wa-offer-expires"
          [disabled]="readOnly()"
          [ngModel]="expires()"
          (ngModelChange)="expiresChange.emit(!!$event)"
        />
        Mostrar cuenta regresiva
      </label>
      @if (expires()) {
        <app-input
          label="La oferta vence (horas después de cada envío)"
          type="number"
          data-testid="wa-offer-hours"
          [disabled]="readOnly()"
          [error]="errorOf()('variable_bindings.offer_expiration_hours')"
          [helperText]="'De ' + special.OFFER_HOURS_MIN + ' a ' + special.OFFER_HOURS_MAX + ' horas (30 días). Cada cliente ve su propia cuenta regresiva.'"
          [ngModel]="hours()"
          (ngModelChange)="hoursChange.emit($event)"
        ></app-input>
      }
    </div>
  `,
})
export class WhatsappEditorOfferSectionComponent {
  readonly readOnly = input(false);
  readonly text = input('');
  readonly expires = input(true);
  readonly hours = input('');
  readonly errorOf = input.required<FieldErrorFn>();

  readonly textChange = output<string>();
  readonly expiresChange = output<boolean>();
  readonly hoursChange = output<unknown>();

  protected readonly special = WA_TEMPLATE_SPECIAL_LIMITS;
}
