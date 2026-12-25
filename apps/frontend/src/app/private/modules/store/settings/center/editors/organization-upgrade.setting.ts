import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { EnvironmentContextService } from '../../../../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../../../../core/services/environment-switch.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../../../../core/store/global.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';

/**
 * QUI-1394 · Turning a one-store account into an organization changes the
 * business, so it lives here and not in «Mi perfil». Only for the owner.
 */
@Component({
  selector: 'app-organization-upgrade-setting',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [ButtonComponent, SettingRowComponent, SettingsGroupComponent],
  template: `
    @if (offered()) {
      <app-settings-group class="mt-4" label="Más tiendas" [titled]="false">
        <app-setting-row
          settingId="convertir-organizacion"
          name="Más tiendas"
          hint="Maneja varias tiendas y sus reportes desde una organización"
        >
          <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="upgrade()">
            Convertir en organización
          </app-button>
        </app-setting-row>
      </app-settings-group>
    }
  `,
})
export class OrganizationUpgradeSetting {
  private readonly auth = inject(AuthFacade);
  private readonly global = inject(GlobalFacade);
  private readonly context = inject(EnvironmentContextService);
  private readonly environment = inject(EnvironmentSwitchService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  protected readonly busy = signal(false);
  protected readonly offered = computed(() => {
    const context = this.global.userContext();
    const own = context?.user?.organizations;
    const organization = context?.organization ?? (Array.isArray(own) ? own[0] : own);
    return organization?.account_type === 'SINGLE_STORE' && this.auth.isOwner();
  });

  async upgrade(): Promise<void> {
    if (this.busy()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Convertir en organización',
      message:
        'Podrás crear más tiendas, manejar a tu equipo en un solo lugar y ver reportes de todas. Tu tienda y sus datos siguen igual.',
      confirmText: 'Convertir',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;

    this.busy.set(true);
    try {
      await firstValueFrom(this.context.upgradeAccountType());
    } catch (error: unknown) {
      this.busy.set(false);
      this.toast.error(parseApiError(error).userMessage);
      return;
    }
    this.toast.success('Tu cuenta ya es una organización.');
    // The new account type reaches the session with the new environment.
    const switched = await this.environment.performEnvironmentSwitch('ORG_ADMIN').catch(() => false);
    this.busy.set(false);
    if (!switched) window.location.reload();
  }
}
