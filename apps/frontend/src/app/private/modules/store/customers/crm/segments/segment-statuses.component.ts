import { Component, input, output } from '@angular/core';
import { OpportunityStatus } from '../shared/crm-segments.interface';
import { STATUS_OPTIONS } from './segment-conditions.utils';

/**
 * Opportunities a pipeline condition counts (QUI-1480): open ones by default,
 * plus won or lost if the user wants. At least one stays on.
 */
@Component({
  selector: 'app-crm-segment-statuses',
  standalone: true,
  template: `
    <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-text-primary" role="group" aria-label="Oportunidades que cuentan">
      <span class="text-text-secondary">Contar oportunidades:</span>
      @for (option of options; track option.value) {
        <label class="inline-flex min-h-11 cursor-pointer items-center gap-2 md:min-h-0">
          <input
            type="checkbox"
            class="h-4 w-4 accent-[var(--color-primary)]"
            [checked]="statuses().includes(option.value)"
            [disabled]="statuses().length === 1 && statuses()[0] === option.value"
            (change)="toggle(option.value)"
          />
          {{ option.label }}
        </label>
      }
    </div>
  `,
})
export class SegmentStatusesComponent {
  readonly statuses = input.required<readonly OpportunityStatus[]>();
  readonly statusesChange = output<OpportunityStatus[]>();

  protected readonly options = STATUS_OPTIONS;

  protected toggle(status: OpportunityStatus): void {
    const current = this.statuses();
    const next = this.options
      .map((option) => option.value)
      .filter((value) => (value === status ? !current.includes(value) : current.includes(value)));
    if (next.length) this.statusesChange.emit(next);
  }
}
