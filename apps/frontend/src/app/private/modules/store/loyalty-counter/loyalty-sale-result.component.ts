import { Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { of, startWith, switchMap } from 'rxjs';

import { IconComponent } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { PanelDatePipe } from '../../../../shared/pipes/panel-date.pipe';
import type { LoyaltySaleResult } from './loyalty-counter.model';
import { LoyaltyCounterService } from './loyalty-counter.service';
import { prizeText, reasonText, stampsText } from './loyalty-counter.util';

/** QUI-1492 — lo que la venta cobrada dejó en la tarjeta del cliente. Sin tarjeta no pinta nada. */
@Component({
  selector: 'app-loyalty-sale-result',
  standalone: true,
  imports: [IconComponent, PanelDatePipe],
  styles: ':host { display: contents; }',
  template: `
    @if (done(); as sale) {
      @if (sale.card; as card) {
        <div
          class="my-2 flex items-start gap-2 rounded-2xl border border-success-500/25 bg-success-500/10 p-3 text-left"
          role="status"
          data-testid="loyalty-sale-result"
        >
          <app-icon name="gift" [size]="16" class="mt-0.5 shrink-0 text-success-700"></app-icon>
          <div class="min-w-0">
            <p class="text-sm font-semibold text-text-primary">{{ headline() }}</p>
            <p class="text-xs text-text-secondary">
              Tarjeta de fidelidad · {{ balance() }} de {{ card.stamps_required }}
            </p>
            @for (reward of sale.rewards; track reward.id) {
              <p class="text-xs font-semibold text-text-primary">
                Ganó: {{ prize(reward) }}
                @if (reward.expires_at) {
                  , hasta el {{ reward.expires_at | panelDate: "d 'de' MMMM" }}
                }
              </p>
            }
          </div>
        </div>
      }
    }
  `,
})
export class LoyaltySaleResultComponent {
  private readonly loyalty = inject(LoyaltyCounterService);
  private readonly currency = inject(CurrencyFormatService);

  /** La venta pagada; `null` mientras no lo esté. */
  readonly orderId = input<number | null>(null);

  private readonly asked = computed(() => (this.loyalty.open() ? this.orderId() : null));
  private readonly result = toSignal(
    toObservable(this.asked).pipe(
      switchMap((order_id) =>
        order_id
          ? this.loyalty.saleResult(order_id).pipe(startWith(null as LoyaltySaleResult | null))
          : of(null),
      ),
    ),
    { initialValue: null },
  );

  protected readonly done = computed(() => {
    const result = this.result();
    return result?.status === 'done' ? result : null;
  });
  protected readonly balance = computed(() => Math.max(0, this.done()?.card?.stamps_balance ?? 0));
  protected readonly headline = computed(() => {
    const sale = this.done();
    if (!sale) return '';
    if (sale.stamps > 0) return `Sumó ${stampsText(sale.stamps)}`;
    const reason = reasonText(sale.reason, sale.reason_facts, (value) => this.currency.format(value));
    return reason?.replace('No suma:', 'No sumó:') ?? 'Esta venta no sumó sellos';
  });
  protected readonly prize = (prize: Parameters<typeof prizeText>[0]): string =>
    prizeText(prize, (value) => this.currency.format(value));
}
