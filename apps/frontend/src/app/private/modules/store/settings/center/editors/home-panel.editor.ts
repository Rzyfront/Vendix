import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import type { HomePanelSettings } from '../../../../../../shared/constants/home-panels';
import { HomePanelSettingsForm } from '../../general/components/home-panel-settings-form/home-panel-settings-form.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

/** «Panel principal»: what the team sees first. Same form as General. */
@Component({
  selector: 'app-home-panel-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [HomePanelSettingsForm, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Panel principal">
      <ng-template #rows>
        <div class="p-4">
          <app-home-panel-settings-form
            [settings]="value()"
            (settingsChange)="store.set('home_panel', $event)"
          />
        </div>
      </ng-template>
    </app-settings-editor>
  `,
})
export class HomePanelEditor {
  protected readonly store = inject(SettingsEditorStore);
  protected readonly value = computed(() => this.store.value<HomePanelSettings | undefined>('home_panel'));
}
