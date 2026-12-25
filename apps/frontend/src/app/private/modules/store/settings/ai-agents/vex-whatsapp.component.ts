import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { ToggleComponent } from '../../../../../shared/components/toggle/toggle.component';
import { ConnectedPhonesComponent } from '../../my-notifications/connected-phones.component';
import { MyWhatsappComponent } from '../../my-notifications/my-whatsapp.component';
import { StoreWhatsappState } from '../../my-notifications/store-whatsapp.state';
import { SettingRowComponent } from '../center/components/setting-row.component';
import { SettingsGroupComponent } from '../center/components/settings-group.component';

/**
 * QUI-1380 · «Vex por WhatsApp», inside Vex: the store turns it on and each
 * owner or administrator connects their own phone right here. It is the same
 * connection of «Mi WhatsApp». It does not turn on «Avisos por WhatsApp».
 * Nothing shows while Vendix does not offer the channel to the store.
 */
@Component({
  selector: 'app-vex-whatsapp',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  providers: [StoreWhatsappState],
  imports: [
    ConnectedPhonesComponent,
    MyWhatsappComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    ToggleComponent,
  ],
  template: `
    @if (state.view(); as v) {
      @if (v.available || v.assistant_enabled) {
        <app-settings-group class="mt-6" label="Vex por WhatsApp" [titled]="false">
          <app-setting-row
            settingId="vex-whatsapp"
            name="Vex por WhatsApp"
            hint="Dueños y administradores le preguntan por la tienda desde su celular"
            [warning]="warning()"
          >
            <app-toggle
              ariaLabel="Vex por WhatsApp"
              [checked]="v.assistant_enabled"
              [disabled]="state.busy() || !state.canEdit() || (!v.assistant_available && !v.assistant_enabled)"
              (changed)="state.setChat('assistant', $event)"
            />
          </app-setting-row>
          @if (v.assistant_enabled) {
            @if (v.approvals_available || v.approvals_enabled) {
              <app-setting-row
                settingId="vex-whatsapp-aprobar"
                entry="vex-whatsapp"
                name="Aprobar cambios por el chat"
                hint="Cada quien, solo lo que ya puede hacer en Vendix. El dinero pide escribir el valor"
                [warning]="v.approvals_available ? '' : 'Vendix lo tiene en pausa.'"
              >
                <app-toggle
                  ariaLabel="Aprobar cambios por el chat"
                  [checked]="v.approvals_enabled"
                  [disabled]="state.busy() || !state.canEdit() || (!v.approvals_available && !v.approvals_enabled)"
                  (changed)="state.setChat('approvals', $event)"
                />
              </app-setting-row>
            }
            <!-- After it is saved: before that the server does not let anyone connect. -->
            @if (state.saved()?.assistant_enabled) {
              <app-my-whatsapp #mine [connectionOnly]="true" (connectionChange)="phones.load()" />
              <app-connected-phones #phones empty="Nadie todavía" (changed)="mine.load()" />
            }
          }
        </app-settings-group>
      }
    }
  `,
})
export class VexWhatsappComponent {
  protected readonly state = inject(StoreWhatsappState);

  /** «Usar Vex» of the store: without it the chat only answers the fixed questions. */
  readonly vexOn = input.required<boolean>();

  protected readonly warning = computed(() => {
    const view = this.state.view();
    if (!view?.assistant_available) return 'Vendix lo tiene en pausa.';
    return view.assistant_enabled && !this.vexOn() ? 'Enciende «Usar Vex» para que responda todo.' : '';
  });
}
