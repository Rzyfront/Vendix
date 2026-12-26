import { Component, computed, effect, input, output, signal } from '@angular/core';

import { ReactiveFormsModule, FormGroup, FormControl } from '@angular/forms';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';
import { panelClock } from '../../../../../../../shared/utils/panel-reading.util';

export interface OperationsSettings {
  default_preparation_time_minutes: number;
  ticket_closing_hour?: number;
}

const DEFAULT_PREP_MINUTES = 15;
const DEFAULT_CLOSING_HOUR = 3;

const CLOSING_HOURS: SelectorOption[] = Array.from({ length: 24 }, (_, hour) => ({
  value: hour,
  label: `${String(hour).padStart(2, '0')}:00`,
}));

@Component({
  selector: 'app-operations-settings-form',
  standalone: true,
  imports: [ReactiveFormsModule, InputComponent, SelectorComponent, SettingRowComponent],
  host: { class: 'block' },
  templateUrl: './operations-settings-form.component.html',
})
export class OperationsSettingsForm {
  readonly settings = input.required<OperationsSettings>();
  readonly settingsChange = output<OperationsSettings>();
  /** Industria shows only the closing hour; the preparation time is in Ventas y POS. */
  readonly only = input<'closing' | null>(null);
  protected readonly closingHours = CLOSING_HOURS.map((hour) => ({
    ...hour,
    label: panelClock(hour.label),
  }));

  form: FormGroup = new FormGroup({
    default_preparation_time_minutes: new FormControl<number>(DEFAULT_PREP_MINUTES, {
      nonNullable: true,
    }),
    ticket_closing_hour: new FormControl<number>(DEFAULT_CLOSING_HOUR, { nonNullable: true }),
  });

  /**
   * Signal mirror of the live form value. `FormControl.value` is a plain getter,
   * so a `computed()` reading it would never recompute; every write path (the
   * `settings` effect below and `onFieldChange`) refreshes this signal instead,
   * and the on-screen warnings derive from it.
   */
  private readonly currentValue = signal<OperationsSettings>({
    default_preparation_time_minutes: DEFAULT_PREP_MINUTES,
    ticket_closing_hour: DEFAULT_CLOSING_HOUR,
  });

  readonly prepMinutes = computed(() => {
    const raw = Number(this.currentValue().default_preparation_time_minutes);
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
  });

  readonly closingHour = computed(() => {
    const raw = Number(this.currentValue().ticket_closing_hour ?? DEFAULT_CLOSING_HOUR);
    if (!Number.isFinite(raw)) return DEFAULT_CLOSING_HOUR;
    return Math.min(23, Math.max(0, Math.trunc(raw)));
  });

  /** True when the closing hour lands in the middle of a typical service. */
  readonly closingHourInServiceWindow = computed(() => {
    const hour = this.closingHour();
    return hour >= 7 && hour <= 22;
  });

  get defaultPrepTimeControl(): FormControl<number> {
    return this.form.get('default_preparation_time_minutes') as FormControl<number>;
  }

  get ticketClosingHourControl(): FormControl<number> {
    return this.form.get('ticket_closing_hour') as FormControl<number>;
  }

  constructor() {
    effect(() => {
      const current = this.settings();
      if (current) {
        this.form.patchValue(current, { emitEvent: false });
        this.currentValue.set({
          default_preparation_time_minutes:
            current.default_preparation_time_minutes ?? DEFAULT_PREP_MINUTES,
          ticket_closing_hour: current.ticket_closing_hour ?? DEFAULT_CLOSING_HOUR,
        });
      }
    });
  }

  onFieldChange() {
    if (this.form.valid) {
      const value = this.form.value as OperationsSettings;
      this.currentValue.set(value);
      this.settingsChange.emit(value);
    }
  }
}
