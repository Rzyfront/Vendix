import { Component, inject, input } from '@angular/core';

import { LoyaltyCounterService } from '../../../loyalty-counter/loyalty-counter.service';
import { LoyaltyPanelComponent } from '../../../loyalty-counter/loyalty-panel.component';
import { PosLoyaltyService } from '../../services/pos-loyalty.service';

/** QUI-1492 — el bloque de la tarjeta de fidelidad con la venta de la caja. */
@Component({
  selector: 'app-pos-loyalty',
  standalone: true,
  imports: [LoyaltyPanelComponent],
  styles: ':host { display: contents; }',
  template: `
    @if (loyalty.open()) {
      <app-loyalty-panel
        [customer]="sale.customer()"
        [lines]="sale.lines()"
        [discounts]="sale.discounts()"
        [orderId]="sale.orderId()"
        [appliedCode]="sale.appliedCode()"
        [busy]="sale.busy() || disabled()"
        [allowUse]="allowUse()"
        [compact]="compact()"
        [note]="sale.note()"
        (use)="sale.use($event)"
        (remove)="sale.remove()"
      />
    }
  `,
})
export class PosLoyaltyComponent {
  protected readonly loyalty = inject(LoyaltyCounterService);
  protected readonly sale = inject(PosLoyaltyService);
  readonly disabled = input(false);
  readonly allowUse = input(true);
  readonly compact = input(false);
}
