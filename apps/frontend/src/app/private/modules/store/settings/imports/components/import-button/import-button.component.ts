import { Component, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { IMPORT_MENU_ACTION } from '../../../../../../../shared/services/import-entry';

/**
 * «Importar» outside a menu (ODD §14.2, rules 3 and 4): lists with a single
 * action keep it as a direct button and this one goes to its left. On a phone
 * it is only the icon, with its name for screen readers.
 */
@Component({
  selector: 'app-import-button',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  host: { class: 'inline-flex shrink-0' },
  template: `
    <app-button variant="outline" size="sm" [ariaLabel]="action.label" (clicked)="launch.emit()">
      <app-icon slot="icon" name="upload-cloud" [size]="16" aria-hidden="true" />
      <span class="hidden sm:inline">{{ action.label }}</span>
    </app-button>
  `,
})
export class ImportButtonComponent {
  readonly launch = output<void>();

  protected readonly action = IMPORT_MENU_ACTION;
}
