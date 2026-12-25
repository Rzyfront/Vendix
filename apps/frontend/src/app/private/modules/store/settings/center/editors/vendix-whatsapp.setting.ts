import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { ConnectedPhonesComponent } from '../../../my-notifications/connected-phones.component';
import { StoreWhatsappState } from '../../../my-notifications/store-whatsapp.state';
import { SettingLinkComponent } from '../components/setting-link.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsCenterService } from '../settings-center.service';
import { settingLink } from '../settings-link';

/**
 * QUI-1380 · «Avisos por WhatsApp»: the store turns on the number of Vendix for
 * its staff, sees what it used of its monthly limit and who is connected.
 * Nothing shows while Vendix does not offer the channel to the store.
 */
@Component({
  selector: 'app-vendix-whatsapp-setting',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  providers: [StoreWhatsappState],
  imports: [ConnectedPhonesComponent, SettingLinkComponent, SettingRowComponent, SettingsGroupComponent, ToggleComponent],
  template: `
    @if (state.view(); as v) {
      @if (v.available || v.enabled) {
        <app-settings-group class="mt-4" label="Avisos por WhatsApp" [titled]="false">
          <app-setting-row
            settingId="avisos-whatsapp"
            name="Avisos por WhatsApp"
            hint="Al celular de tu equipo, desde el número de Vendix"
            [warning]="v.available ? '' : 'Vendix lo tiene en pausa. Siguen el correo y la campana.'"
          >
            <app-toggle
              ariaLabel="Avisos por WhatsApp"
              [checked]="v.enabled"
              [disabled]="state.busy() || !state.canEdit()"
              (changed)="state.setNotices($event)"
            />
          </app-setting-row>
          @if (v.enabled) {
            <div class="flex flex-col gap-2 px-4 py-3" data-testid="whatsapp-usage">
              <p class="text-sm text-text-primary">
                {{ count(v.usage.messages) }} de {{ count(v.usage.monthly_limit) }} mensajes este mes
              </p>
              <div class="h-2 overflow-hidden rounded-full bg-border" aria-hidden="true">
                <div
                  class="h-full rounded-full"
                  [class]="v.usage.limit_reached ? 'bg-warning' : 'bg-primary'"
                  [style.width.%]="used()"
                ></div>
              </div>
              @if (v.usage.limit_reached) {
                <p class="text-xs font-medium text-warning" role="status">
                  Llegaste al tope del mes. Siguen el correo y la campana.
                </p>
              }
            </div>
            @if (state.saved()?.enabled) {
              <app-connected-phones />
            }
          }
          @if (vexLink(); as link) {
            <app-setting-row settingId="avisos-whatsapp-vex" name="Vex por WhatsApp">
              <app-setting-link name="Vex por WhatsApp" [route]="link.route" [queryParams]="link.queryParams" />
            </app-setting-row>
          }
        </app-settings-group>
      }
    }
  `,
})
export class VendixWhatsappSetting {
  protected readonly state = inject(StoreWhatsappState);
  private readonly center = inject(SettingsCenterService);

  protected readonly used = computed(() => {
    const usage = this.state.view()?.usage;
    if (!usage) return 0;
    return usage.limit_reached ? 100 : Math.min(100, (usage.messages / usage.monthly_limit) * 100);
  });
  /** Only for whoever can open the settings of Vex. */
  protected readonly vexLink = computed(() => {
    const entry = this.center.entries().find(({ id }) => id === 'vex-whatsapp');
    return entry && this.state.view()?.available ? settingLink(entry) : null;
  });

  protected count(value: number): string {
    return value.toLocaleString('es-CO');
  }
}
