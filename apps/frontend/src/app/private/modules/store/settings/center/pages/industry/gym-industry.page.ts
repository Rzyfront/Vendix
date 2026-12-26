import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { AccessDeviceFormComponent } from '../../../../memberships/access/components/access-device-form/access-device-form.component';
import { CapacitySettingsFormComponent } from '../../../../memberships/access/components/capacity-settings-form/capacity-settings-form.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** Industria › Gimnasio: avisos de acceso, aforo y lectores. */
@Component({
  selector: 'app-gym-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AccessDeviceFormComponent,
    CapacitySettingsFormComponent,
    SettingRowComponent,
    ToggleComponent,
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
        @if (open().has('gimnasio')) {
          <app-settings-group label="Avisos de acceso" [titled]="false">
            <app-setting-row
              settingId="acceso-segundo-plano"
              name="Validación de acceso en segundo plano"
              hint="Avisa mientras usas otras pantallas"
            >
              <app-toggle
                [checked]="draft.membership().ambient_access_enabled"
                ariaLabel="Validación de acceso en segundo plano"
                (changed)="draft.update('membership', { ambient_access_enabled: $event })"
              />
            </app-setting-row>
          </app-settings-group>
        }
        @if (open().has('accesos-gimnasio')) {
          <app-settings-group label="Aforo y reingreso">
            <app-capacity-settings-form
              [settings]="draft.membership()"
              (settingsChange)="draft.update('membership', $event)"
            />
          </app-settings-group>
          <app-settings-group label="Escáner y lector">
            <app-access-device-form
              [settings]="draft.membership()"
              (settingsChange)="draft.update('membership', $event)"
              (validChange)="draft.setValid('lector', $event)"
            />
          </app-settings-group>
        }
      }
    }
  `,
})
export class GymIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
}
