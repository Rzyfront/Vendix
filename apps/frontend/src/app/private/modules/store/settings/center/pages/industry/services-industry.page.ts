import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { ReservationsSettingsForm } from '../../../general/components/reservations-settings-form/reservations-settings-form.component';
import { ScheduleManagementComponent } from '../../../../reservations/components/schedule-management/schedule-management.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** Industria › Reservas y servicios: citas y equipo que atiende. */
@Component({
  selector: 'app-services-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReservationsSettingsForm,
    ScheduleManagementComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
  ],
  providers: [StoreSettingsDraft],
  host: { class: 'flex flex-col gap-4' },
  template: `
    @if (draft.loading() || draft.error()) {
      <app-settings-page-state [error]="draft.error()" (retry)="draft.load()" />
    } @else {
      @for (revision of [draft.revision()]; track revision) {
        @if (open().has('reservas')) {
          <app-settings-group label="Citas">
            <app-reservations-settings-form
              [settings]="draft.reservations()"
              (settingsChange)="draft.update('reservations', $event)"
            />
          </app-settings-group>
        }
      }
    }
    @if (open().has('equipo-servicio')) {
      <app-schedule-management [embedded]="true" />
    }
  `,
})
export class ServicesIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
}
