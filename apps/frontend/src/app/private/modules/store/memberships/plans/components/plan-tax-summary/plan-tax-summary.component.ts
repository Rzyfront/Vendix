import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import type { PlanTaxBreakdown } from '../../interfaces';

/** «precio + impuesto = total» de un plan, en una línea que baja en el celular. */
@Component({
  selector: 'app-plan-tax-summary',
  standalone: true,
  imports: [CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <p
      class="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm text-text-secondary"
      data-testid="plan-tax-summary"
    >
      <span>{{ tax().base | currency }}</span>&ngsp;
      <span>+ {{ tax().name }} {{ tax().tax | currency }}</span>&ngsp;
      <span class="font-semibold text-text-primary">= {{ tax().total | currency }}</span>
    </p>
  `,
})
export class PlanTaxSummaryComponent {
  readonly tax = input.required<PlanTaxBreakdown>();
}
