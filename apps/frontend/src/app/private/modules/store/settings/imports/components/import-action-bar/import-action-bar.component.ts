import { ChangeDetectionStrategy, Component } from '@angular/core';

import { VexFabClearDirective } from '../../../../../../../shared/components/vex-floating-avatar/vex-fab-clear.directive';
import { keepImportRoom } from './import-screen-room';

/**
 * Bar with what the person does next, always in sight at the bottom of the
 * screen. It takes its own room after the content, so it never hides the last
 * row, and the floating Vex moves up to leave it clear. Its height is said in
 * `ImportScreenRoom`: the rows of a table end where it starts.
 */
@Component({
  selector: 'app-import-action-bar',
  standalone: true,
  imports: [VexFabClearDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: '-mx-2 md:mx-0' },
  template: `
    <div
      appVexFabClear
      class="flex flex-wrap items-center gap-x-2 gap-y-2 border-t border-border bg-surface px-3 py-3 md:rounded-2xl md:gap-x-4 md:border md:px-4 md:shadow-sm"
    >
      <ng-content />
    </div>
  `,
  styles: `
    :host {
      display: block;
      position: sticky;
      bottom: 0;
      z-index: var(--z-sticky);
    }
  `,
})
export class ImportActionBarComponent {
  constructor() {
    keepImportRoom('bottom');
  }
}
