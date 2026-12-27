import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { importStatusBadge, type ImportStatusBadgeInput } from './import-status-badge';

/**
 * Status badge of an import (header, history, Vex block). Reads the single
 * map of `importStatusBadge`; it is a `span` without interaction.
 */
@Component({
  selector: 'app-import-status-badge',
  standalone: true,
  imports: [BadgeComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-badge [variant]="badge().variant" size="sm">
      <span class="inline-flex items-center gap-1">
        <app-icon [name]="badge().icon" [size]="12" aria-hidden="true" />
        <span>{{ badge().label }}</span>
      </span>
    </app-badge>
  `,
})
export class ImportStatusBadgeComponent {
  readonly state = input.required<ImportStatusBadgeInput>();
  readonly badge = computed(() => importStatusBadge(this.state()));
}
