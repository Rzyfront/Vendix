import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { DispatchSettingsForm } from '../../../general/components/dispatch-settings-form/dispatch-settings-form.component';
import { SettingLinkComponent } from '../../components/setting-link.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** Industria › Despachos: cómo se entrega un pedido y la tarifa del repartidor. */
@Component({
  selector: 'app-dispatch-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DispatchSettingsForm,
    SettingLinkComponent,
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
        @if (open().has('despachos')) {
          <app-settings-group label="Entrega de pedidos">
            <app-dispatch-settings-form
              [settings]="draft.dispatch()"
              (settingsChange)="draft.update('dispatch', $event)"
            />
          </app-settings-group>
        }
        @if (open().has('reparto')) {
          <app-settings-group label="Reparto" [titled]="false">
            <app-setting-row
              settingId="tarifa-repartidor"
              name="Tarifa del repartidor"
              hint="Cuánto gana por entrega"
            >
              <app-setting-link
                route="/admin/settings/general/logistica"
                fragment="section-reparto"
                name="Tarifa del repartidor"
              />
            </app-setting-row>
          </app-settings-group>
        }
      }
    }
  `,
})
export class DispatchIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
}
