import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import type { CartItem } from '../../models/cart.model';
import { PosCartService } from '../../services/pos-cart.service';
import { canStepPlanLinePax, planLinePax, planLinePaxMin } from '../../utils/plan-pax.util';

/**
 * QUI-1164 — quantity of a per-person package line in the POS cart: the group size.
 * + / − add or remove one adult and the cart re-quotes the line; children change from
 * the service schedule. A saved booking keeps its people, so it shows the number only.
 */
@Component({
  selector: 'app-pos-plan-pax-stepper',
  standalone: true,
  imports: [QuantityControlComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (editable()) {
      <div
        class="flex flex-col gap-0.5"
        title="El + / − suma o resta un adulto. Los niños se ajustan desde la agenda del servicio."
      >
        <div class="cart-stepper-sm">
          <app-quantity-control
            [value]="shownPax()"
            [min]="minPax()"
            [editable]="true"
            [loading]="pending()"
            [size]="'sm'"
            (valueChange)="onPaxChange($event)"
          ></app-quantity-control>
        </div>
        <span class="text-[10px] font-medium text-blue-700 leading-none" data-testid="cart-plan-pax">
          {{ paxLabel() }}
        </span>
      </div>
    } @else {
      <span
        class="text-xs font-bold text-slate-600 px-2 py-1 rounded-lg bg-slate-100"
        data-testid="cart-plan-pax"
        >{{ paxLabel() }}</span
      >
    }
  `,
})
export class PosPlanPaxStepperComponent {
  readonly item = input.required<CartItem>();

  private readonly cartService = inject(PosCartService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly editable = computed(() =>
    canStepPlanLinePax(this.item(), this.cartService.cartState().linkedOrderId),
  );
  readonly pending = computed(() => this.cartService.planPaxPending().has(this.item().id));
  /** People asked for while the quote is on its way; otherwise the people of the line. */
  readonly shownPax = computed(
    () => this.cartService.planPaxPending().get(this.item().id) ?? planLinePax(this.item()),
  );
  readonly minPax = computed(() => planLinePaxMin(this.item()));
  readonly paxLabel = computed(() => {
    const pax = this.shownPax();
    return `${pax} ${pax === 1 ? 'persona' : 'personas'}`;
  });

  onPaxChange(totalPax: number): void {
    this.cartService
      .updatePlanLinePax(this.item().id, totalPax)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: (err: unknown) => {
          const message =
            err instanceof Error ? err.message : extractApiErrorMessage(err);
          this.toastService.error(message || 'No se pudo cambiar las personas del servicio.');
        },
      });
  }
}
