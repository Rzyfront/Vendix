import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { ReactiveFormsModule, FormGroup } from '@angular/forms';
import { InputComponent } from '../../input/input.component';
import { IconComponent } from '../../icon/icon.component';

/**
 * Onboarding del aliado, paso «Tu empresa» (P9 = A): NIT y razón social de la
 * empresa del aliado y, si el plan trae texto, sus términos con la casilla de
 * aceptación. No pide datos de tienda ni de pago (D17, H8).
 *
 * El formulario (`legal_name`, `tax_id`, `terms_accepted`) lo posee el modal.
 */
@Component({
  selector: 'app-partner-company-step',
  standalone: true,
  imports: [ReactiveFormsModule, InputComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4 pb-2" data-testid="partner-company-step">
      <header class="text-center space-y-1">
        <div class="flex justify-center text-primary">
          <app-icon name="building-2" [size]="28" />
        </div>
        <h3 class="text-lg font-bold text-text-primary">Tu empresa</h3>
        <p class="text-xs text-text-secondary">
          Datos de la empresa aliada que usará {{ planName() || 'el plan' }}.
        </p>
      </header>

      <form class="flex flex-col gap-3" [formGroup]="formGroup()">
        <app-input
          label="Razón social"
          styleVariant="modern"
          formControlName="legal_name"
          placeholder="Mi Empresa S.A.S."
          [required]="true"
        ></app-input>
        <app-input
          label="NIT"
          styleVariant="modern"
          formControlName="tax_id"
          placeholder="900123456-7"
          [required]="true"
        ></app-input>

        @if (termsText()) {
          <section class="rounded-2xl border border-border bg-surface p-3 space-y-2">
            <p class="text-xs font-semibold text-text-primary">
              Términos y condiciones del plan
            </p>
            <div
              class="max-h-40 overflow-y-auto whitespace-pre-line text-xs text-text-secondary"
              data-testid="plan-terms-text"
            >{{ termsText() }}</div>
            <label class="flex items-start gap-2 text-xs text-text-primary min-h-11">
              <input
                type="checkbox"
                class="mt-0.5"
                formControlName="terms_accepted"
                data-testid="plan-terms-checkbox"
              />
              <span>Acepto los términos y condiciones del plan</span>
            </label>
          </section>
        }
      </form>
    </div>
  `,
})
export class PartnerCompanyStepComponent {
  readonly formGroup = input.required<FormGroup>();
  readonly planName = input<string | null>(null);
  readonly termsText = input<string | null>(null);
}
