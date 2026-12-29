import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { IMPORT_DUPLICATE_VIA_LABELS } from '../../constants/copy/common';
import type { ImportHistoryVia } from '../../constants/copy/history';

/** Icon of each «Vía» (ODD §14.7). */
export const IMPORT_VIA_ICONS: Readonly<Record<ImportHistoryVia, string>> = {
  importer: 'upload-cloud',
  template: 'file-spreadsheet',
  vex: 'bot',
};

/** Where a load came from: icon and text, without color meaning nor interaction. */
@Component({
  selector: 'app-import-origin-badge',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span class="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-text-secondary">
      <app-icon [name]="icon()" [size]="14" aria-hidden="true" />
      <span>{{ label() }}</span>
    </span>
  `,
})
export class ImportOriginBadgeComponent {
  readonly via = input.required<ImportHistoryVia>();
  readonly label = computed(() => IMPORT_DUPLICATE_VIA_LABELS[this.via()]);
  readonly icon = computed(() => IMPORT_VIA_ICONS[this.via()]);
}
