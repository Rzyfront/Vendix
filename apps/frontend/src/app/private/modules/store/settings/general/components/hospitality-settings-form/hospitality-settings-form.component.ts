import { Component, type WritableSignal, effect, input, output, signal } from '@angular/core';
import {
  AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';

import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';
import { HospitalitySettings } from '../../../../../../../core/models/store-settings.interface';

/** Same `HH:mm` rule the backend DTO enforces. */
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The backend takes these as integers (`@IsInt()`): `app-input` emits the typed text, so «20.5»
 * would pass `min/max` and reject the whole PATCH. Empty is left to `required`.
 */
const wholeNumber = (control: AbstractControl): ValidationErrors | null => {
  const value = String(control.value ?? '').trim();
  return value === '' || /^\d+$/.test(value) ? null : { wholeNumber: true };
};
const WHOLE_NUMBER_ERROR = 'Escribe un número entero, sin decimales.';

/** H4.4 — Fontur rate per mil: up to 3 decimals, dot or comma («2,5»). */
const RATE = /^\d{1,3}([.,]\d{1,3})?$/;
const rateNumber = (control: AbstractControl): ValidationErrors | null => {
  const value = String(control.value ?? '').trim();
  return value === '' || RATE.test(value) ? null : { rate: true };
};
const RATE_ERROR = 'Escribe la tarifa por mil, por ejemplo 2,5.';
const NUMERIC_FIELDS = new Set([
  'default_overbooking_allowance',
  'sire_overdue_hours',
  'booking_hold_minutes',
  'payment_resubmit_minutes',
  'ical_import_interval_minutes',
]);

/** Usual room-charge origins; «Otro» keeps the setting free text (U17). */
const ROOM_CHARGE_ORIGINS = ['Restaurante', 'Bar', 'Cafetería', 'Minibar', 'Servicio a la habitación'];
const OTHER_ORIGIN = '__other__';

type HotelFlag = 'rnt_renewal_reminder' | 'tra_enabled' | 'sire_enabled' | 'folio_invoice_verification';

interface HotelRow {
  readonly key: keyof HospitalitySettings;
  /** Setting of the catalog of Configuración, for the search. */
  readonly entry: string;
  readonly name: string;
  readonly hint: string;
  readonly type: 'time' | 'text' | 'number' | 'toggle' | 'origin';
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

const ROWS: readonly HotelRow[] = [
  { key: 'check_in_time', entry: 'horas-hotel', type: 'time', name: 'Hora de llegada (check-in)', hint: 'Desde cuándo entra el huésped' },
  { key: 'check_out_time', entry: 'horas-hotel', type: 'time', name: 'Hora de salida (check-out)', hint: 'Hasta cuándo entrega la habitación' },
  { key: 'no_show_time', entry: 'horas-hotel', type: 'time', name: 'Hora para marcar «No se presentó»', hint: 'Al día siguiente; libera sus noches' },
  { key: 'night_audit_time', entry: 'horas-hotel', type: 'time', name: 'Hora del cierre del día', hint: 'Suma la noche a la cuenta del huésped' },
  { key: 'rnt_number', entry: 'reportes-huespedes', type: 'text', name: 'Registro Nacional de Turismo (RNT)', hint: 'Sale en la reserva, los tickets y las facturas' },
  { key: 'rnt_renewal_reminder', entry: 'reportes-huespedes', type: 'toggle', name: 'Recordarme renovar el RNT en marzo', hint: 'Aviso en la campana' },
  { key: 'tra_enabled', entry: 'reportes-huespedes', type: 'toggle', name: 'Reportar huéspedes a la TRA del MinCIT', hint: 'Solo, en cada llegada y salida' },
  { key: 'sire_enabled', entry: 'reportes-huespedes', type: 'toggle', name: 'Listar huéspedes extranjeros para el SIRE', hint: 'Quedan en Hotelería › Cumplimiento' },
  { key: 'sire_overdue_hours', entry: 'reportes-huespedes', type: 'number', min: 1, max: 720, step: 1, name: 'Horas para marcar un reporte SIRE como atrasado', hint: 'Después se ve en rojo' },
  { key: 'fontur_rate_per_mil', entry: 'reportes-huespedes', type: 'number', min: 0, max: 100, step: 0.1, name: 'Tarifa Fontur (por mil)', hint: 'Confírmala con tu contador' },
  { key: 'default_overbooking_allowance', entry: 'reservas-de-mas', type: 'number', min: 0, max: 99, name: 'Reservas de más por tipo de habitación', hint: 'Para tipos nuevos; 0 = nunca' },
  { key: 'booking_hold_minutes', entry: 'pago-reserva-linea', type: 'number', min: 5, max: 120, name: 'Minutos para pagar una reserva en línea', hint: 'De 5 a 120' },
  { key: 'payment_resubmit_minutes', entry: 'pago-reserva-linea', type: 'number', min: 15, max: 1440, name: 'Plazo para reenviar un comprobante rechazado (minutos)', hint: 'De 15 a 1440' },
  { key: 'ical_import_interval_minutes', entry: 'lectura-calendarios', type: 'number', min: 5, max: 1440, name: 'Minutos entre lecturas de calendarios externos', hint: 'De 5 a 1440' },
  { key: 'room_charge_origin', entry: 'origen-cargos', type: 'origin', name: 'Origen de cargos', hint: 'Cómo ve el huésped un consumo' },
  { key: 'folio_invoice_verification', entry: 'revisar-cuenta', type: 'toggle', name: 'Revisar la cuenta antes de facturar', hint: 'Alguien con permiso la aprueba' },
];

/**
 * Hotelería (H0.5/H1.2/H1.6/H3.4/H3.7): check-in/check-out, no-show and night audit hours, the RNT
 * number and the overbooking new room types start with.
 *
 * U17 — every change emits a partial patch with the VALID fields only, so an invalid field shows
 * its error under itself without blocking the others.
 */
@Component({
  selector: 'app-hospitality-settings-form',
  standalone: true,
  imports: [ReactiveFormsModule, InputComponent, SelectorComponent, SettingRowComponent, ToggleComponent],
  host: { class: 'block' },
  template: `
    <div class="divide-y divide-border">
      @for (row of rows; track row.key) {
        <app-setting-row
          [settingId]="row.key"
          [entry]="row.entry"
          [name]="row.name"
          [hint]="row.hint"
          [layout]="row.type === 'toggle' ? 'inline' : 'field'"
        >
          @switch (row.type) {
            @case ('toggle') {
              <app-toggle
                [checked]="flag(row.key)()"
                [ariaLabel]="row.name"
                (changed)="onFlagChange(row.key, $event)"
              />
            }
            @case ('origin') {
              <app-selector
                class="w-full"
                [options]="originOptions"
                [value]="originChoice()"
                [required]="true"
                [ariaLabel]="row.name"
                size="sm"
                (valueChange)="onOriginChoice($event)"
              />
            }
            @default {
              <app-input
                class="w-full"
                [formControl]="field(row.key)"
                [control]="field(row.key)"
                [error]="errorOf(row.key)"
                [required]="row.type !== 'text'"
                [type]="row.type"
                [min]="row.min"
                [max]="row.max"
                [step]="row.step"
                [ariaLabel]="row.name"
                size="sm"
                (inputChange)="onFieldChange()"
              />
            }
          }
        </app-setting-row>
        @if (row.type === 'origin' && originChoice() === OTHER_ORIGIN) {
          <app-setting-row
            settingId="otro-origen"
            entry="origen-cargos"
            name="Nombre del origen"
            hint="El que verá el huésped en su cuenta"
            layout="field"
          >
            <app-input
              class="w-full"
              [formControl]="roomChargeOriginControl"
              [control]="roomChargeOriginControl"
              [required]="true"
              ariaLabel="Nombre del origen"
              placeholder="Spa"
              size="sm"
              (inputChange)="onFieldChange()"
            />
          </app-setting-row>
        }
      }
    </div>
  `,
})
export class HospitalitySettingsForm {
  readonly settings = input.required<HospitalitySettings>();
  readonly settingsChange = output<Partial<HospitalitySettings>>();

  /** `false` while a field has a value that is not emitted. */
  readonly validChange = output<boolean>();

  protected readonly rows = ROWS;
  protected readonly OTHER_ORIGIN = OTHER_ORIGIN;
  protected readonly originOptions: SelectorOption[] = [
    ...ROOM_CHARGE_ORIGINS.map((origin) => ({ value: origin, label: origin })),
    { value: OTHER_ORIGIN, label: 'Otro' },
  ];
  /** Selected option of «Origen de cargos»; `OTHER_ORIGIN` shows the free-text field. */
  protected readonly originChoice = signal<string>('Restaurante');

  readonly checkInControl = new FormControl('15:00', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(HH_MM)],
  });
  readonly checkOutControl = new FormControl('12:00', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(HH_MM)],
  });
  readonly noShowControl = new FormControl('06:00', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(HH_MM)],
  });
  readonly nightAuditControl = new FormControl('02:00', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(HH_MM)],
  });
  readonly rntControl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.maxLength(20)],
  });

  readonly fonturRateControl = new FormControl<number>(2.5, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(0), Validators.max(100), rateNumber],
  });

  readonly sireOverdueControl = new FormControl<number>(24, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(1), Validators.max(720), wholeNumber],
  });

  readonly overbookingControl = new FormControl<number>(0, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(0), Validators.max(99), wholeNumber],
  });

  readonly holdMinutesControl = new FormControl<number>(15, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(5), Validators.max(120), wholeNumber],
  });

  /** QUI-1063c (decision 7) — window to resend a receipt rejected after the hold expired. */
  readonly resubmitMinutesControl = new FormControl<number>(120, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(15), Validators.max(1440), wholeNumber],
  });

  readonly icalIntervalControl = new FormControl<number>(15, {
    nonNullable: true,
    validators: [Validators.required, Validators.min(5), Validators.max(1440), wholeNumber],
  });

  readonly roomChargeOriginControl = new FormControl('Restaurante', {
    nonNullable: true,
    validators: [Validators.required, Validators.maxLength(60)],
  });

  /** H3.7 / D11 — signal, so the toggle re-renders zoneless. */
  readonly verification = signal(true);
  /** H4.3 — March reminder to renew the RNT. */
  readonly renewalReminder = signal(true);
  readonly traEnabled = signal(true);
  readonly sireEnabled = signal(true);

  private readonly flags: Record<HotelFlag, WritableSignal<boolean>> = {
    folio_invoice_verification: this.verification,
    rnt_renewal_reminder: this.renewalReminder,
    tra_enabled: this.traEnabled,
    sire_enabled: this.sireEnabled,
  };

  readonly form = new FormGroup({
    check_in_time: this.checkInControl,
    check_out_time: this.checkOutControl,
    no_show_time: this.noShowControl,
    night_audit_time: this.nightAuditControl,
    rnt_number: this.rntControl,
    fontur_rate_per_mil: this.fonturRateControl,
    sire_overdue_hours: this.sireOverdueControl,
    default_overbooking_allowance: this.overbookingControl,
    booking_hold_minutes: this.holdMinutesControl,
    payment_resubmit_minutes: this.resubmitMinutesControl,
    ical_import_interval_minutes: this.icalIntervalControl,
    room_charge_origin: this.roomChargeOriginControl,
  });

  constructor() {
    effect(() => {
      const current = this.settings();
      if (!current) return;
      for (const [key, control] of Object.entries(this.form.controls)) {
        // A field the user left invalid keeps what they typed (and its error) instead of being
        // silently rewritten with the last saved value.
        if (control.dirty && control.invalid) continue;
        const value = current[key as keyof HospitalitySettings];
        // What is being typed («2.0», «Spa ») already means the current value: leave it alone.
        if (control.dirty && this.outgoing(key, control) === value) continue;
        // As text: `app-input` shows the number 0 as empty; `outgoing` sends it back as a number.
        const shown = value === 0 ? '0' : value;
        if (value !== undefined) (control as FormControl<unknown>).setValue(shown, { emitEvent: false });
        if (key === 'room_charge_origin') {
          const origin = this.roomChargeOriginControl.value;
          this.originChoice.set(ROOM_CHARGE_ORIGINS.includes(origin) ? origin : OTHER_ORIGIN);
        }
      }
      this.verification.set(current.folio_invoice_verification ?? true);
      this.renewalReminder.set(current.rnt_renewal_reminder ?? true);
      this.traEnabled.set(current.tra_enabled ?? true);
      this.sireEnabled.set(current.sire_enabled ?? true);
    });
  }

  protected flag(key: keyof HospitalitySettings): WritableSignal<boolean> {
    return this.flags[key as HotelFlag];
  }

  protected field(key: keyof HospitalitySettings): FormControl {
    return this.form.get(key) as FormControl;
  }

  protected onFlagChange(key: keyof HospitalitySettings, checked: boolean): void {
    this.flag(key).set(checked);
    this.onFieldChange();
  }

  onOriginChoice(choice: string | number | null): void {
    const origin = String(choice ?? '');
    this.originChoice.set(origin);
    const control = this.roomChargeOriginControl;
    control.setValue(origin === OTHER_ORIGIN ? '' : origin);
    control.markAsDirty();
    this.onFieldChange();
  }

  /** The format error under the field; the other errors keep `app-input`'s own message. */
  protected errorOf(key: keyof HospitalitySettings): string | undefined {
    const control = this.field(key);
    if (!control.touched) return undefined;
    if (control.hasError('wholeNumber')) return WHOLE_NUMBER_ERROR;
    return control.hasError('rate') ? RATE_ERROR : undefined;
  }

  /** `app-input` emits text even with type="number": numeric fields go out as numbers. */
  private outgoing(key: string, control: AbstractControl): string | number {
    const text = String(control.value ?? '').trim();
    if (key === 'fontur_rate_per_mil') return Number(text.replace(',', '.'));
    return NUMERIC_FIELDS.has(key) ? Number(text) : text;
  }

  /** Emits the valid fields only; the invalid ones show «Este campo es requerido» & co. */
  onFieldChange(): void {
    const patch: Record<string, unknown> = {
      folio_invoice_verification: this.verification(),
      rnt_renewal_reminder: this.renewalReminder(),
      tra_enabled: this.traEnabled(),
      sire_enabled: this.sireEnabled(),
    };
    for (const [key, control] of Object.entries(this.form.controls)) {
      if (control.dirty) control.markAsTouched();
      if (control.invalid) continue;
      patch[key] = this.outgoing(key, control);
    }
    this.settingsChange.emit(patch as Partial<HospitalitySettings>);
    this.validChange.emit(this.form.valid);
  }
}
