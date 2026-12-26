import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { PosCashRegisterService } from '../../../pos/services/pos-cash-register.service';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { type SettingField, settingsFieldsOf } from '../settings-fields';
import { CashCloseSendSetting } from './cash-close-send.setting';

const CASH_ENABLED = 'pos.cash_register.enabled';

/** «Reglas de caja». The registers themselves are in Finanzas (P5). */
@Component({
  selector: 'app-cash-rules-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [CashCloseSendSetting, SettingFieldsComponent, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Reglas de caja">
      <ng-template #rows><app-setting-fields [fields]="fields" (changed)="onChanged($event)" /></ng-template>
    </app-settings-editor>
    <app-cash-close-send-setting class="mt-4" />
  `,
})
export class CashRulesEditor {
  private readonly store = inject(SettingsEditorStore);
  private readonly registers = inject(PosCashRegisterService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);

  protected readonly fields = settingsFieldsOf('reglas-caja');

  /**
   * Cash registers cannot be switched off with an open one: said at once, not
   * on save. The server rejects it anyway, so a failed check lets it go on.
   */
  protected async onChanged({ path }: SettingField): Promise<void> {
    if (path !== CASH_ENABLED || this.store.value(CASH_ENABLED, false)) return;
    const open = await firstValueFrom(this.registers.getSessionHistory({ status: 'open', limit: 100 })).then(
      ({ data }) => data,
      () => [],
    );
    if (!open.length) return;
    this.store.set(CASH_ENABLED, true, false);
    const names = [...new Set(open.map(({ register }) => register?.name).filter(Boolean))].join(', ');
    const goToRegisters = await this.dialog.confirm({
      title: 'Hay caja abierta',
      message: `Cierra ${names || 'las cajas abiertas'} con su conteo antes de apagar las cajas.`,
      confirmText: 'Ir a Cajas',
      cancelText: 'Entendido',
    });
    if (goToRegisters) void this.router.navigate(['/admin/cash-registers']);
  }
}
