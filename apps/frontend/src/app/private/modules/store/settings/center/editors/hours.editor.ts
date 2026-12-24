import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';

import type { PosSettings } from '../../../../../../core/models/store-settings.interface';
import { WeeklyHoursEditorComponent } from '../../../../../../shared/components/weekly-hours-editor/weekly-hours-editor.component';
import {
  type WeekHoursDay,
  validateWeek,
  weekFromPosHours,
  weekToPosHours,
} from '../../../../../../shared/components/weekly-hours-editor/weekly-hours.util';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import type { SettingField } from '../settings-fields';

const HOURS = 'pos.business_hours';
const MODE = 'pos.schedule_mode';

/** The schedule of the store: the same one the POS, Agenda and bookings follow. */
@Component({
  selector: 'app-hours-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [SettingsEditorComponent, SettingFieldsComponent, WeeklyHoursEditorComponent],
  template: `
    <app-settings-editor label="Horarios">
      <ng-template #rows>
        <app-setting-fields [fields]="fields" />
        <div class="p-3 md:p-4">
          <app-weekly-hours-editor [days]="week()" (daysChange)="onWeek($event)" />
        </div>
      </ng-template>
    </app-settings-editor>
  `,
})
export class HoursEditor {
  private readonly store = inject(SettingsEditorStore);

  protected readonly fields: readonly SettingField[] = [
    {
      kind: 'toggle', setting: 'horario-atencion', path: 'pos.enable_schedule_validation', fallback: false,
      name: 'Vender solo en horario', hint: 'Fuera de él, el POS no cobra',
    },
  ];

  private readonly saved = computed(
    () => {
      this.store.revision();
      return {
        hours: this.store.savedValue(HOURS) as PosSettings['business_hours'] | undefined,
        mode: this.store.savedValue(MODE) as PosSettings['schedule_mode'],
      };
    },
  );
  /** A week with problems stays here, shown by the editor, and is not saved. */
  protected readonly week = linkedSignal<WeekHoursDay[]>(() =>
    weekFromPosHours(this.saved().hours, this.saved().mode),
  );

  protected onWeek(week: WeekHoursDay[]): void {
    this.week.set(week);
    const valid = validateWeek(week).count === 0;
    this.store.setValid('horario-atencion', valid);
    if (!valid) return;
    const { hours, mode } = this.saved();
    // Back to the saved week: nothing to save, whatever way it was written.
    if (JSON.stringify(week) === JSON.stringify(weekFromPosHours(hours, mode))) {
      this.store.set(HOURS, hours);
      this.store.set(MODE, mode);
      return;
    }
    const next = weekToPosHours(week, mode);
    this.store.set(HOURS, next.business_hours);
    this.store.set(MODE, next.schedule_mode);
  }
}
