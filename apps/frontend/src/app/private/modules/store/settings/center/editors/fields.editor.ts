import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { type SettingsFieldsGroup, settingsFieldsOf } from '../settings-fields';

/** A tab that is only a list of fields; the route says which. */
@Component({
  selector: 'app-fields-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [SettingsEditorComponent, SettingFieldsComponent],
  template: `
    <app-settings-editor label="Ajustes">
      <ng-template #rows><app-setting-fields [fields]="fields" /></ng-template>
    </app-settings-editor>
  `,
})
export class FieldsEditor {
  protected readonly fields = settingsFieldsOf(
    inject(ActivatedRoute).snapshot.data['fields'] as SettingsFieldsGroup,
  );
}
