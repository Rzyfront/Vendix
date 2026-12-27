import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  type TemplateRef,
  contentChild,
  inject,
  input,
} from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { SettingsGroupComponent } from './settings-group.component';

/** Card of an editor: loading, the error with its retry, or the rows. */
@Component({
  selector: 'app-settings-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  // While it saves nothing can change: it would be lost when the saved values come back.
  host: { class: 'block', '[inert]': 'store.saving()' },
  imports: [NgTemplateOutlet, ButtonComponent, SettingsGroupComponent],
  template: `
    <app-settings-group [label]="label()" [titled]="false">
      @if (store.stored()) {
        <ng-container [ngTemplateOutlet]="rows()" />
      } @else if (store.error()) {
        <div class="flex items-center justify-between gap-4 px-4 py-3" role="alert">
          <p class="text-sm text-text-primary">{{ store.error() }}</p>
          <app-button variant="outline" (clicked)="store.load()">Reintentar</app-button>
        </div>
      } @else {
        <p class="px-4 py-6 text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </app-settings-group>
  `,
})
export class SettingsEditorComponent {
  protected readonly store = inject(SettingsEditorStore);
  readonly label = input.required<string>();
  protected readonly rows = contentChild.required<TemplateRef<unknown>>('rows');
}
