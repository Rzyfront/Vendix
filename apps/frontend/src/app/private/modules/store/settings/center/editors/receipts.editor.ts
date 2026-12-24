import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { catchError, map, of } from 'rxjs';

import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { settingsFieldsOf } from '../settings-fields';

/** «Recibos». A store that already invoices sends the invoice, not the receipt, as in General. */
@Component({
  selector: 'app-receipts-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [SettingFieldsComponent, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Recibos">
      <ng-template #rows><app-setting-fields [fields]="fields()" /></ng-template>
    </app-settings-editor>
  `,
})
export class ReceiptsEditor {
  /** Unknown counts as «not yet»: hiding the receipt from who needs it is worse. */
  private readonly invoices = toSignal(
    inject(InvoicingService)
      .getDianEmissionStatus()
      .pipe(
        map(({ data }) => data?.is_live === true),
        catchError(() => of(false)),
      ),
    { initialValue: false },
  );
  protected readonly fields = computed(() =>
    settingsFieldsOf('recibos').filter(({ setting }) => setting !== 'recibo-correo' || !this.invoices()),
  );
}
