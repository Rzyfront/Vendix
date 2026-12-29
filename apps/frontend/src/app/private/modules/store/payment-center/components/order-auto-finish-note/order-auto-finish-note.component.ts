import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, of, switchMap } from 'rxjs';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { PaymentCenterService } from '../../services/payment-center.service';

interface OrderRef {
  readonly id: number | string;
  readonly state?: string | null;
  readonly payment_form?: string | null;
  readonly payments?: ReadonlyArray<{
    store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
  }> | null;
}

const CLOSED = ['finished', 'cancelled', 'refunded'];

/** Only an open order with a transfer, or on credit, can be waiting to finish by itself. */
function mayWait(order: OrderRef): boolean {
  return (
    !CLOSED.includes(order.state ?? '') &&
    (order.payment_form === '2' ||
      (order.payments ?? []).some((p) => p.store_payment_method?.system_payment_method?.type === 'bank_transfer'))
  );
}

/** QUI-1489 · Why an order with its payment validated is still open. */
@Component({
  selector: 'app-order-auto-finish-note',
  standalone: true,
  imports: [AlertBannerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (status(); as s) {
      <app-alert-banner class="mb-6" [variant]="failed() ? 'warning' : 'info'" [icon]="failed() ? 'alert-triangle' : 'clock'">
        {{ s.message }}
        @if (!failed()) {
          <span class="block text-xs">La orden se finaliza sola cuando no falte nada.</span>
        }
      </app-alert-banner>
    }
  `,
})
export class OrderAutoFinishNoteComponent {
  private readonly api = inject(PaymentCenterService);

  /** The loaded order: a new object reads it again. */
  readonly order = input.required<OrderRef>();

  readonly status = toSignal(
    toObservable(this.order).pipe(
      switchMap((order) =>
        // Without the note the order is shown the same.
        mayWait(order) ? this.api.orderAutoFinish(Number(order.id)).pipe(catchError(() => of(null))) : of(null),
      ),
    ),
    { initialValue: null },
  );
  readonly failed = computed(() => this.status()?.status === 'failed');
}
