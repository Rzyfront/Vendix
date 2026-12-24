import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { PanelUiModulesEditorComponent } from '../../../../../../shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component';
import {
  type StoreIndustry,
  getModulesHiddenByIndustries,
} from '../../../../../../shared/constants/industry-modules.constant';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

const MODULES = 'panel_ui.STORE_ADMIN';

type Modules = Record<string, boolean>;

/** «Módulos visibles»: what the menu shows to everyone in the store. */
@Component({
  selector: 'app-modules-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [PanelUiModulesEditorComponent, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Módulos visibles">
      <ng-template #rows>
        <div class="p-4">
          <app-panel-ui-modules-editor
            appType="STORE_ADMIN"
            [value]="value()"
            [hiddenByIndustry]="hiddenByIndustry()"
            (valueChange)="onChange($event)"
          />
        </div>
      </ng-template>
    </app-settings-editor>
  `,
})
export class ModulesEditor {
  private readonly store = inject(SettingsEditorStore);

  protected readonly value = computed(() => this.store.value<Modules>(MODULES, {}));
  protected readonly hiddenByIndustry = computed(() => {
    const industries = this.store.value<StoreIndustry[]>('general.industries', []);
    return getModulesHiddenByIndustries(industries.length ? industries : ['retail']);
  });

  /** Only what is off is saved: an absent module is visible. */
  protected onChange(next: Modules): void {
    this.store.set(MODULES, Object.fromEntries(Object.entries(next).filter(([, on]) => on === false)), {});
  }
}
