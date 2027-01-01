import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import type { ImportLargeMode } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_LARGE_COPY } from '../../constants/copy/large-files';
import { ImportRunStore } from '../../state/import-run.store';

/** What can be done with a file over the reading cap, each with what it means (ODD §18.2, u6-12). */
@Component({
  selector: 'app-import-large-file-options',
  standalone: true,
  imports: [ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <ul class="flex flex-col gap-3">
      @for (mode of options(); track mode) {
        <li class="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
          <app-button
            class="shrink-0"
            variant="outline"
            size="sm"
            [loading]="store.busy() === mode"
            [disabled]="!!store.busy()"
            [attr.data-mode]="mode"
            (clicked)="store.chooseLarge(mode)"
            >{{ copy.options[mode] }}</app-button
          >
          <span class="text-xs text-text-secondary">{{ copy.hints[mode] }}</span>
        </li>
      }
    </ul>
  `,
})
export class ImportLargeFileOptionsComponent {
  readonly store = inject(ImportRunStore);
  readonly options = input.required<readonly ImportLargeMode[]>();
  readonly copy = IMPORT_LARGE_COPY;
}
