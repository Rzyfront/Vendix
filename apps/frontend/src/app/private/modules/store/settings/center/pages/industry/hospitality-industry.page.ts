import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { HospitalityIcalChannelsComponent } from '../../../../hospitality/channels/components/ical-channels/ical-channels.component';
import { HospitalityGuestMessagesForm } from '../../../general/components/hospitality-guest-messages-form/hospitality-guest-messages-form.component';
import { HospitalitySettingsForm } from '../../../general/components/hospitality-settings-form/hospitality-settings-form.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** Industria › Hotelería: horas, reportes, correos al huésped y calendarios. */
@Component({
  selector: 'app-hospitality-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    HospitalityGuestMessagesForm,
    HospitalityIcalChannelsComponent,
    HospitalitySettingsForm,
    SettingRowComponent,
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
        @if (open().has('hoteleria')) {
          <app-settings-group label="Hotelería">
            <app-hospitality-settings-form
              [settings]="draft.hospitality()"
              (settingsChange)="draft.update('hospitality', $event)"
              (validChange)="draft.setValid('hotel', $event)"
            />
          </app-settings-group>
        }
        @if (open().has('correos-huesped')) {
          <app-settings-group label="Correos al huésped">
            <app-hospitality-guest-messages-form
              [settings]="draft.hospitality()"
              (settingsChange)="draft.update('hospitality', $event)"
              (validChange)="draft.setValid('correos', $event)"
            />
          </app-settings-group>
        }
      }
      @if (open().has('calendarios')) {
        <app-settings-group label="Calendarios externos">
          <app-setting-row
            settingId="calendarios-externos"
            name="Airbnb, Booking y otros"
            hint="Comparten las fechas ocupadas"
          />
          <div class="p-4"><app-hospitality-ical-channels /></div>
        </app-settings-group>
      }
    }
  `,
})
export class HospitalityIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
}
