import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { PanelUiModulesEditorComponent } from '../../../../../../shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component';
import {
  type StoreIndustry,
  getModulesHiddenByIndustries,
} from '../../../../../../shared/constants/industry-modules.constant';
import { sameValue } from '../same-value';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

const MODULES = 'panel_ui.STORE_ADMIN';

type Modules = Record<string, boolean>;

/** Only what is off is saved: an absent module is visible. */
const switchedOff = (modules: Modules): Modules =>
  Object.fromEntries(Object.entries(modules).filter(([, on]) => on === false));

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

  protected onChange(next: Modules): void {
    const saved = (this.store.savedValue(MODULES) ?? {}) as Modules;
    const wereOff = switchedOff(saved);
    // The list leaves out the modules of other industries: they keep what they had.
    const others = Object.fromEntries(Object.entries(wereOff).filter(([key]) => !(key in next)));
    const off = { ...others, ...switchedOff(next) };
    this.store.set(MODULES, sameValue(off, wereOff) ? saved : off, {});
  }
}
