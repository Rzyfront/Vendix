import { Component, effect, input, output, signal } from '@angular/core';
import {
  AbstractControl,
  FormControl,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';

import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';
import { HospitalitySettings } from '../../../../../../../core/models/store-settings.interface';

/** The backend takes the hours as an integer (`@IsInt()`); empty is left to `required`. */
const wholeNumber = (control: AbstractControl): ValidationErrors | null => {
  const value = String(control.value ?? '').trim();
  return value === '' || /^\d+$/.test(value) ? null : { wholeNumber: true };
};

type GuestEmailFlag =
  | 'guest_email_confirmation'
  | 'guest_email_pre_arrival'
  | 'guest_email_post_stay'
  | 'guest_email_post_stay_review';

/**
 * Hotelería → «Correos al huésped» (H8.2): which automatic emails the guest
 * gets and how many hours before arrival the pre-registration reminder goes
 * out. Autosaved like the rest of the tab (U17): only valid fields are emitted.
 */
@Component({
  selector: 'app-hospitality-guest-messages-form',
  standalone: true,
  imports: [ReactiveFormsModule, InputComponent, SettingRowComponent, ToggleComponent],
  host: { class: 'block' },
  template: `
    <div class="divide-y divide-border">
      <app-setting-row settingId="guest_email_confirmation" entry="correos-huesped" name="Confirmación de la reserva" hint="Al confirmarla en recepción">
        <app-toggle [checked]="confirmation()" ariaLabel="Confirmación de la reserva" (changed)="onFlagChange('guest_email_confirmation', $event)" />
      </app-setting-row>
      <app-setting-row settingId="guest_email_pre_arrival" entry="correos-huesped" name="Recordatorio antes de llegar, con el pre-registro" hint="Con el enlace para registrar sus datos">
        <app-toggle [checked]="preArrival()" ariaLabel="Recordatorio antes de llegar, con el pre-registro" (changed)="onFlagChange('guest_email_pre_arrival', $event)" />
      </app-setting-row>
      @if (preArrival()) {
        <app-setting-row
          settingId="guest_email_pre_arrival_hours"
          entry="correos-huesped"
          name="Horas antes de la llegada"
          hint="De 12 a 168"
          layout="field"
        >
          <app-input
            class="w-full"
            [formControl]="hoursControl"
            [control]="hoursControl"
            [error]="hoursError()"
            [required]="true"
            type="number"
            [min]="12"
            [max]="168"
            ariaLabel="Horas antes de la llegada"
            size="sm"
            (inputChange)="emit()"
          />
        </app-setting-row>
      }
      <app-setting-row settingId="guest_email_post_stay" entry="correos-huesped" name="Agradecimiento al salir" hint="Después del check-out">
        <app-toggle [checked]="postStay()" ariaLabel="Agradecimiento al salir" (changed)="onFlagChange('guest_email_post_stay', $event)" />
      </app-setting-row>
      @if (postStay()) {
        <app-setting-row settingId="guest_email_post_stay_review" entry="correos-huesped" name="Pedir una calificación privada" hint="De 1 a 5 estrellas; solo la ve el hotel">
          <app-toggle [checked]="postStayReview()" ariaLabel="Pedir una calificación privada" (changed)="onFlagChange('guest_email_post_stay_review', $event)" />
        </app-setting-row>
      }
    </div>
  `,
})
export class HospitalityGuestMessagesForm {
  readonly settings = input.required<HospitalitySettings>();
  readonly settingsChange = output<Partial<HospitalitySettings>>();

  /** `false` while the hours have a value that is not emitted. */
  readonly validChange = output<boolean>();

  /** Signals, so the toggles re-render zoneless. */
  protected readonly confirmation = signal(true);
  protected readonly preArrival = signal(true);
  protected readonly postStay = signal(true);
  protected readonly postStayReview = signal(true);

  readonly hoursControl = new FormControl<number>(48, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(12), Validators.max(168), wholeNumber],
  });

  constructor() {
    effect(() => {
      const current = this.settings();
      if (!current) return;
      this.confirmation.set(current.guest_email_confirmation ?? true);
      this.preArrival.set(current.guest_email_pre_arrival ?? true);
      this.postStay.set(current.guest_email_post_stay ?? true);
      this.postStayReview.set(current.guest_email_post_stay_review ?? true);
      // A value the user left invalid keeps what they typed (and its error).
      if (!(this.hoursControl.dirty && this.hoursControl.invalid)) {
        this.hoursControl.setValue(current.guest_email_pre_arrival_hours ?? 48, { emitEvent: false });
      }
    });
  }

  onFlagChange(flag: GuestEmailFlag, checked: boolean): void {
    const target = {
      guest_email_confirmation: this.confirmation,
      guest_email_pre_arrival: this.preArrival,
      guest_email_post_stay: this.postStay,
      guest_email_post_stay_review: this.postStayReview,
    }[flag];
    target.set(checked);
    this.emit();
  }

  /** The decimal error under the field; the other errors keep `app-input`'s own message. */
  protected hoursError(): string | undefined {
    return this.hoursControl.touched && this.hoursControl.hasError('wholeNumber')
      ? 'Escribe un número entero, sin decimales.'
      : undefined;
  }

  emit(): void {
    const patch: Partial<HospitalitySettings> = {
      guest_email_confirmation: this.confirmation(),
      guest_email_pre_arrival: this.preArrival(),
      guest_email_post_stay: this.postStay(),
      guest_email_post_stay_review: this.postStayReview(),
    };
    const hours = this.hoursControl;
    if (hours.dirty) hours.markAsTouched();
    if (hours.valid) patch.guest_email_pre_arrival_hours = Number(hours.value);
    this.settingsChange.emit(patch);
    this.validChange.emit(hours.valid || !this.preArrival());
  }
}
