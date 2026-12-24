import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import type { MembershipSettings } from '../../../../../../../core/models/store-settings.interface';
import { QuantityControlComponent } from '../../../../../../../shared/components/quantity-control/quantity-control.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingChoiceComponent } from '../../../../settings/center/components/setting-choice.component';
import { SettingRowComponent } from '../../../../settings/center/components/setting-row.component';

export type ReEntryMode = NonNullable<MembershipSettings['re_entry_mode']>;

const RE_ENTRY_HINTS: Readonly<Record<ReEntryMode, string>> = {
  off: 'El socio entra las veces que quiera',
  warn: 'Avisa si el socio ya había entrado',
  block: 'No deja entrar al socio que ya entró',
};

/** What the area does while the store has not saved it. */
const DEFAULT_CAPACITY = {
  capacity_control_enabled: false,
  max_capacity: 0,
  turnstile_mode: false,
  auto_leveling_enabled: false,
  auto_leveling_interval_hours: 2,
  re_entry_mode: 'warn',
  re_entry_window_hours: 2,
} as const satisfies Partial<MembershipSettings>;

/**
 * Zona Fit: capacity, turnstile, leveling and re-entry. Same editor in
 * Accesos and in Configuración › Industria; whoever shows it saves.
 */
@Component({
  selector: 'app-capacity-settings-form',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [QuantityControlComponent, SettingChoiceComponent, SettingRowComponent, ToggleComponent],
  host: { class: 'block' },
  template: `
    <div class="divide-y divide-border">
      <app-setting-row
        settingId="control-aforo"
        entry="control-acceso"
        name="Control de aforo"
        hint="Cuenta los ingresos y se reinicia al cerrar el día"
      >
        <app-toggle
          [checked]="value().capacity_control_enabled"
          ariaLabel="Control de aforo"
          (changed)="settingsChange.emit({ capacity_control_enabled: $event })"
        />
      </app-setting-row>
      @if (value().capacity_control_enabled) {
        <app-setting-row
          settingId="capacidad-maxima"
          entry="control-acceso"
          name="Capacidad máxima"
          hint="0 = sin límite"
        >
          <app-quantity-control
            [value]="value().max_capacity"
            [min]="0"
            [max]="null"
            [step]="1"
            (valueChange)="settingsChange.emit({ max_capacity: whole($event, 0) })"
          />
        </app-setting-row>
      }
      <app-setting-row
        settingId="modo-torniquete"
        entry="control-acceso"
        name="Modo torniquete"
        hint="El torniquete cuenta entradas y salidas"
      >
        <app-toggle
          [checked]="value().turnstile_mode"
          ariaLabel="Modo torniquete"
          (changed)="onTurnstile($event)"
        />
      </app-setting-row>
      @if (!value().turnstile_mode) {
        <app-setting-row
          settingId="nivelacion"
          entry="control-acceso"
          name="Nivelación automática"
          hint="Descuenta 1 persona cada cierto tiempo"
        >
          <app-toggle
            [checked]="value().auto_leveling_enabled"
            ariaLabel="Nivelación automática"
            (changed)="settingsChange.emit({ auto_leveling_enabled: $event })"
          />
        </app-setting-row>
        @if (value().auto_leveling_enabled) {
          <app-setting-row
            settingId="intervalo-nivelacion"
            entry="control-acceso"
            name="Intervalo de nivelación"
            layout="field"
          >
            <app-setting-choice
              class="w-full"
              [options]="intervals"
              [value]="value().auto_leveling_interval_hours"
              ariaLabel="Intervalo de nivelación"
              (changed)="settingsChange.emit({ auto_leveling_interval_hours: $event })"
            />
          </app-setting-row>
        }
      }
      <app-setting-row
        settingId="reingreso"
        entry="control-acceso"
        name="Detección de reingreso"
        [hint]="reEntryHint()"
        layout="stacked"
      >
        <app-setting-choice
          [options]="reEntryModes"
          [value]="value().re_entry_mode"
          ariaLabel="Detección de reingreso"
          (changed)="settingsChange.emit({ re_entry_mode: $event })"
        />
      </app-setting-row>
      @if (value().re_entry_mode !== 'off') {
        <app-setting-row
          settingId="ventana-reingreso"
          entry="control-acceso"
          name="Ventana de reingreso (horas)"
          hint="Pasado ese tiempo, es un ingreso nuevo"
        >
          <app-quantity-control
            [value]="value().re_entry_window_hours"
            [min]="1"
            [max]="null"
            [step]="1"
            (valueChange)="settingsChange.emit({ re_entry_window_hours: whole($event, 1) })"
          />
        </app-setting-row>
      }
    </div>
  `,
})
export class CapacitySettingsFormComponent {
  readonly settings = input.required<Partial<MembershipSettings> | undefined>();
  /** Only the keys that changed. */
  readonly settingsChange = output<Partial<MembershipSettings>>();

  protected readonly intervals = [
    { value: 1, label: 'Cada hora' },
    { value: 2, label: 'Cada 2 horas' },
  ];
  protected readonly reEntryModes: readonly { value: ReEntryMode; label: string }[] = [
    { value: 'off', label: 'Desactivado' },
    { value: 'warn', label: 'Advertir' },
    { value: 'block', label: 'Bloquear' },
  ];

  protected readonly value = computed(() => capacityOf(this.settings()));
  protected readonly reEntryHint = computed(() => RE_ENTRY_HINTS[this.value().re_entry_mode]);

  /** The turnstile counts entries and exits itself: leveling goes off with it. */
  protected onTurnstile(enabled: boolean): void {
    this.settingsChange.emit({
      turnstile_mode: enabled,
      ...(enabled ? { auto_leveling_enabled: false } : {}),
    });
  }

  protected whole(value: number, min: number): number {
    return Math.max(min, Math.round(value));
  }
}

/** Every capacity setting with a usable value. */
export function capacityOf(settings: Partial<MembershipSettings> | undefined) {
  const hours = settings?.re_entry_window_hours;
  const turnstile = settings?.turnstile_mode ?? DEFAULT_CAPACITY.turnstile_mode;
  return {
    capacity_control_enabled:
      settings?.capacity_control_enabled ?? DEFAULT_CAPACITY.capacity_control_enabled,
    max_capacity: settings?.max_capacity ?? DEFAULT_CAPACITY.max_capacity,
    turnstile_mode: turnstile,
    auto_leveling_enabled: turnstile
      ? false
      : (settings?.auto_leveling_enabled ?? DEFAULT_CAPACITY.auto_leveling_enabled),
    auto_leveling_interval_hours: settings?.auto_leveling_interval_hours === 1 ? 1 : 2,
    re_entry_mode: settings?.re_entry_mode ?? DEFAULT_CAPACITY.re_entry_mode,
    re_entry_window_hours:
      hours != null && hours >= 1 ? hours : DEFAULT_CAPACITY.re_entry_window_hours,
  };
}
