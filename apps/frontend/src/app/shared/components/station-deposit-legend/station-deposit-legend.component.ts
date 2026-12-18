import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CurrencyPipe } from '../../pipes/currency/currency.pipe';
import type { StationDepositLegend } from '../../utils/station-deposit-legend.util';
import { IconComponent } from '../icon/icon.component';

/**
 * QUI-1283 — small block that explains what a station charges to reserve: icon, name and amount on the first
 * line, one sentence below. The texts come from `stationDepositLegend`. Nothing is painted without a legend.
 */
@Component({
  selector: 'app-station-deposit-legend',
  standalone: true,
  imports: [CurrencyPipe, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.block]': '!!legend()', '[class.hidden]': '!legend()' },
  template: `
    @if (legend(); as l) {
      <div
        class="rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-left"
        role="note"
        data-testid="station-deposit-legend"
      >
        <div class="flex items-start gap-2">
          <app-icon name="wallet" [size]="16" class="mt-0.5 shrink-0 text-primary" />
          <p class="min-w-0 flex-1 text-sm text-text-primary">
            <span class="font-semibold" data-testid="station-deposit-legend-title">{{ l.title }}{{ l.amount === null ? '' : ':' }}</span>
            @if (l.amount !== null) {
              <strong class="font-bold tabular-nums" data-testid="station-deposit-legend-amount"> {{ l.amount | currency }}</strong>&ngsp;
            }
            <span class="inline-block">{{ l.purpose }}</span>
          </p>
        </div>
        @if (l.text) {
          <p class="mt-1 text-xs text-text-primary/75" data-testid="station-deposit-legend-text">{{ l.text }}</p>
        }
      </div>
    }
  `,
})
export class StationDepositLegendComponent {
  readonly legend = input.required<StationDepositLegend | null>();
}
