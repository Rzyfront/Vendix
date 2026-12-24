import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import type { ScheduledOrdersSettings } from '../../../../../../core/models/store-settings.interface';
import { ScheduledOrdersSettingsForm } from '../../general/components/scheduled-orders-settings-form/scheduled-orders-settings-form.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

/** «Pedidos programados»: same form as General, without «Adiciones». */
@Component({
  selector: 'app-scheduled-orders-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [ScheduledOrdersSettingsForm, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Pedidos programados">
      <ng-template #rows>
        <div class="p-4">
          <app-scheduled-orders-settings-form
            [settings]="value()"
            [showProductOptions]="false"
            (settingsChange)="store.set('scheduled_orders', $event)"
          />
        </div>
      </ng-template>
    </app-settings-editor>
  `,
})
export class ScheduledOrdersEditor {
  protected readonly store = inject(SettingsEditorStore);
  protected readonly value = computed(() =>
    this.store.value<ScheduledOrdersSettings | undefined>('scheduled_orders'),
  );
}
