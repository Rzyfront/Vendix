import { ChangeDetectionStrategy, Component, signal } from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { EmailChannelSettingsModalComponent } from '../../../customers/crm/inbox/components/email-channel-settings-modal.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';

/** Conectores › Correo de la Bandeja: the same window the Bandeja opens. */
@Component({
  selector: 'app-inbox-email-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    EmailChannelSettingsModalComponent,
    SettingRowComponent,
    SettingsGroupComponent,
  ],
  template: `
    <app-settings-group label="Correo de la Bandeja" [titled]="false">
      <app-setting-row
        settingId="correo-bandeja"
        name="Correo de la Bandeja"
        hint="A dónde llegan las respuestas de tus clientes"
      >
        <app-button variant="outline" size="sm" (clicked)="open.set(true)">Editar</app-button>
      </app-setting-row>
    </app-settings-group>
    <app-crm-email-channel-settings-modal [(isOpen)]="open" />
  `,
})
export class InboxEmailPage {
  protected readonly open = signal(false);
}
