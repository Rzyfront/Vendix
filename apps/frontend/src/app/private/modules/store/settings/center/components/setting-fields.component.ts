import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { SettingsEditorStore } from '../settings-editor.store';
import type { SettingField } from '../settings-fields';
import { SettingFieldComponent, settingContext } from './setting-field.component';

/** Rows of a list of fields, without those that do not apply now. */
@Component({
  selector: 'app-setting-fields',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block divide-y divide-border' },
  imports: [SettingFieldComponent],
  template: `
    @for (row of rows(); track row.id) {
      <app-setting-field [rowId]="row.id" [field]="row.field" (changed)="changed.emit(row.field)" />
    }
  `,
})
export class SettingFieldsComponent {
  private readonly context = settingContext(inject(SettingsEditorStore), inject(AuthFacade));

  readonly fields = input.required<readonly SettingField[]>();
  /** The field the person just changed. */
  readonly changed = output<SettingField>();

  private readonly all = computed(() => {
    const seen = new Set<string>();
    return this.fields().map((field, index) => {
      const id = seen.has(field.setting) ? `${field.setting}-${index}` : field.setting;
      seen.add(field.setting);
      return { id, field };
    });
  });
  protected readonly rows = computed(() => this.all().filter(({ field }) => field.when?.(this.context) ?? true));
}
