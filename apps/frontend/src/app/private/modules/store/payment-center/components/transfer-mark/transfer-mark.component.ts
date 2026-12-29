import { ChangeDetectionStrategy, Component, Injectable, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Observable, catchError, combineLatest, map, of, shareReplay, switchMap } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { PAYMENTS_VIEW_PERMISSION, TransferMark, VALIDATION_VARIANTS } from '../../interfaces/payment-center.interface';
import { PaymentCenterService } from '../../services/payment-center.service';
import { validationLabel } from '../../utils/payment-center-view.util';

type OrderRef = { readonly id: number | string };

/** One request per loaded order, shared by the marks of all its transfers. */
@Injectable({ providedIn: 'root' })
export class TransferMarksStore {
  private readonly api = inject(PaymentCenterService);
  private readonly loaded = new WeakMap<OrderRef, Observable<TransferMark[]>>();

  of(order: OrderRef): Observable<TransferMark[]> {
    let marks = this.loaded.get(order);
    if (!marks) {
      // Without the mark the order is shown the same.
      marks = this.api.orderVerification(Number(order.id)).pipe(
        catchError(() => of<TransferMark[]>([])),
        shareReplay(1),
      );
      this.loaded.set(order, marks);
    }
    return marks;
  }
}

/** QUI-1488 · «Por verificar», «Verificado» or «No llegó» next to a transfer of an order. */
@Component({
  selector: 'app-transfer-mark',
  standalone: true,
  imports: [BadgeComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (mark(); as m) {
      <div class="mt-1 flex flex-wrap items-center gap-2" data-testid="transfer-mark">
        <app-badge [variant]="variant()" size="sm">{{ label() }}</app-badge>
        <a
          [routerLink]="['/admin/payments/detail', m.ref]"
          class="inline-flex min-h-8 items-center text-xs font-semibold text-primary hover:underline"
        >
          Ver en Pagos
        </a>
      </div>
    }
  `,
})
export class TransferMarkComponent {
  private readonly store = inject(TransferMarksStore);
  private readonly auth = inject(AuthFacade);

  /** The loaded order: a new object reads the marks again. */
  readonly order = input.required<OrderRef>();
  readonly paymentId = input.required<number>();

  readonly mark = toSignal(
    combineLatest([toObservable(this.order), toObservable(this.paymentId)]).pipe(
      switchMap(([order, id]) =>
        this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION)
          ? this.store.of(order).pipe(map((marks) => marks.find((m) => m.payment_id === id) ?? null))
          : of(null),
      ),
    ),
    { initialValue: null },
  );
  readonly label = computed(() => {
    const m = this.mark();
    return m ? validationLabel(m) : '';
  });
  readonly variant = computed(() => VALIDATION_VARIANTS[this.mark()?.validation_state ?? 'not_required']);
}
