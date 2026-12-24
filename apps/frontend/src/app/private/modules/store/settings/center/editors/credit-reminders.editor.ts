import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';

import type {
  CreditReminderRule,
  CreditRemindersSettings,
} from '../../../../../../core/models/store-settings.interface';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import {
  DEFAULT_REMINDERS,
  DEFAULT_SETTINGS,
  MAX_DAYS_BEFORE,
} from '../../general/components/credit-reminders-settings-form/credit-reminders-settings-form.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

const dayLabel = (days: number): string =>
  days === 0 ? 'El mismo día' : `${days} ${days === 1 ? 'día' : 'días'} antes`;

/** «Ventas a crédito»: when to remind each installment, and to whom. */
@Component({
  selector: 'app-credit-reminders-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [FormsModule, SelectorComponent, SettingRowComponent, SettingsEditorComponent, ToggleComponent],
  template: `
    <app-settings-editor label="Ventas a crédito">
      <ng-template #rows>
        <app-setting-row
          settingId="recordatorios-cuotas"
          name="Recordatorios de cuotas"
          hint="Avisa antes del vencimiento"
        >
          <app-toggle
            ariaLabel="Recordatorios de cuotas"
            [checked]="value().enabled"
            (toggled)="onEnabled($event)"
          />
        </app-setting-row>
        @if (value().enabled) {
          @for (rule of value().reminders; track $index; let i = $index) {
            <app-setting-row
              [settingId]="'recordatorio-' + i"
              entry="recordatorios-cuotas"
              [name]="'Recordatorio ' + (i + 1)"
              [hint]="dayLabel(rule.days_before)"
            >
              <app-toggle
                [ariaLabel]="'Recordatorio ' + (i + 1)"
                [checked]="rule.enabled"
                (toggled)="onRule(i, { enabled: $event })"
              />
            </app-setting-row>
            @if (rule.enabled) {
              <app-setting-row
                [settingId]="'recordatorio-dias-' + i"
                entry="recordatorios-cuotas"
                name="Cuándo avisar"
                hint="Desde el vencimiento"
                layout="field"
              >
                <div class="w-full" role="group" [attr.aria-labelledby]="'recordatorio-dias-' + i + '-nombre'">
                  <app-selector
                    [options]="days"
                    [ngModel]="rule.days_before"
                    (ngModelChange)="onRule(i, { days_before: $event })"
                  />
                </div>
              </app-setting-row>
              <app-setting-row
                [settingId]="'recordatorio-equipo-' + i"
                entry="recordatorios-cuotas"
                name="Avisar al equipo"
                hint="En la campana"
              >
                <app-toggle
                  ariaLabel="Avisar al equipo"
                  [checked]="rule.notify_staff"
                  (toggled)="onRule(i, { notify_staff: $event })"
                />
              </app-setting-row>
              <app-setting-row
                [settingId]="'recordatorio-cliente-' + i"
                entry="recordatorios-cuotas"
                name="Avisar al cliente"
                hint="Si tiene correo registrado"
              >
                <app-toggle
                  ariaLabel="Avisar al cliente"
                  [checked]="rule.notify_customer"
                  (toggled)="onRule(i, { notify_customer: $event })"
                />
              </app-setting-row>
            }
          }
        }
      </ng-template>
    </app-settings-editor>
  `,
})
export class CreditRemindersEditor {
  private readonly store = inject(SettingsEditorStore);

  protected readonly dayLabel = dayLabel;
  protected readonly days = Array.from({ length: MAX_DAYS_BEFORE + 1 }, (_, days) => ({
    value: days,
    label: dayLabel(days),
  }));
  protected readonly value = computed<CreditRemindersSettings>(() => ({
    ...DEFAULT_SETTINGS,
    ...this.store.value<Partial<CreditRemindersSettings>>('credit_reminders', {}),
  }));

  /** The first time it starts with three days before and the same day, as in General. */
  protected onEnabled(enabled: boolean): void {
    const { reminders } = this.value();
    this.save({ enabled, reminders: enabled && !reminders.length ? DEFAULT_REMINDERS : reminders });
  }

  protected onRule(index: number, patch: Partial<CreditReminderRule>): void {
    this.save({
      reminders: this.value().reminders.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    });
  }

  private save(patch: Partial<CreditRemindersSettings>): void {
    this.store.set('credit_reminders', { ...this.value(), ...patch }, DEFAULT_SETTINGS);
  }
}
