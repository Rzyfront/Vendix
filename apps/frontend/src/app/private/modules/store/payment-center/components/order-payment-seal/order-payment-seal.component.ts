import { ChangeDetectionStrategy, Component, Injectable, computed, inject, input } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { Observable, catchError, map, of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { OrderPaymentSeal, PAYMENTS_VIEW_PERMISSION } from '../../interfaces/payment-center.interface';
import { PaymentCenterService } from '../../services/payment-center.service';

export interface SealableOrder {
  readonly id: number | string;
  readonly payments?: ReadonlyArray<{
    store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
  }> | null;
}

/** Limit of ids per request (`OrderSealsQueryDto`). */
const MAX_ORDERS = 100;

/**
 * Seals of the orders on screen. Only transfers are validated, so an order known to have none is not
 * asked for; the sales list does not carry `payments` and the server decides.
 */
@Injectable({ providedIn: 'root' })
export class OrderPaymentSealsReader {
  private readonly api = inject(PaymentCenterService);

  read(orders: ReadonlyArray<SealableOrder>): Observable<ReadonlyMap<number, OrderPaymentSeal>> {
    const ids = orders
      .filter((order) =>
        !order.payments || order.payments.some((p) => p.store_payment_method?.system_payment_method?.type === 'bank_transfer'),
      )
      .map((order) => Number(order.id))
      .slice(0, MAX_ORDERS);
    if (!ids.length) return of(new Map<number, OrderPaymentSeal>());
    return this.api.orderSeals(ids).pipe(
      map((seals) => new Map(seals.map((seal) => [seal.order_id, seal]))),
      // Without the seal the order is shown the same.
      catchError(() => of(new Map<number, OrderPaymentSeal>())),
    );
  }
}

/**
 * QUI-1520 · «Pagado y validado por Vendix» or «Posible estafa · Validar pago» with its score or reason.
 * One click opens the payment with its analysis; without access to Pagos it only informs.
 */
@Component({
  selector: 'app-order-payment-seal',
  standalone: true,
  imports: [IconComponent, NgTemplateOutlet, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex min-w-0 max-w-full' },
  template: `
    <ng-template #content>
      <app-icon [name]="fraud() ? 'triangle-alert' : 'shield-check'" [size]="14" class="shrink-0" />
      <span class="min-w-0">{{ label() }}</span>&ngsp;
      @if (detail(); as text) {
        <span class="shrink-0 font-bold tabular-nums" data-testid="order-payment-seal-detail">· {{ text }}</span>
      }
    </ng-template>
    @if (canOpen()) {
      <a
        [routerLink]="['/admin/payments/detail', seal().payment_ref]"
        class="hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        [class]="pill()"
        [attr.aria-label]="ariaLabel()"
        data-testid="order-payment-seal"
        (click)="$event.stopPropagation()"
        (keydown.enter)="$event.stopPropagation()"
      >
        <ng-container [ngTemplateOutlet]="content" />
      </a>
    } @else {
      <span [class]="pill()" data-testid="order-payment-seal">
        <ng-container [ngTemplateOutlet]="content" />
      </span>
    }
  `,
})
export class OrderPaymentSealComponent {
  private readonly auth = inject(AuthFacade);

  readonly seal = input.required<OrderPaymentSeal>();
  /**
   * Visual tone of the fraud pill (`possible_fraud`):
   * - `default`: soft amber pill (orders list).
   * - `danger`: soft red pill (order details payment card and strip dropdown, QUI-1551).
   * - `on-danger`: high-contrast surface pill on the strong red strip (desktop, QUI-1551).
   */
  readonly appearance = input<'default' | 'danger' | 'on-danger'>('default');

  readonly canOpen = computed(() => this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION));
  readonly fraud = computed(() => this.seal().status === 'possible_fraud');
  readonly label = computed(() => (this.fraud() ? 'Posible estafa · Validar pago' : 'Pagado y validado por Vendix'));
  /**
   * The score only measures how well the payment matches the bank notice: a reused or scheduled receipt
   * can score 100/100. There, and when there is no score, the reason is shown instead.
   */
  readonly detail = computed(() => {
    const { score, alert } = this.seal();
    if (!this.fraud()) return null;
    if (alert === 'reused') return 'Comprobante repetido';
    if (alert === 'scheduled') return 'Transferencia programada';
    if (score !== null) return `Puntaje ${score}/100`;
    return alert === 'altered' ? 'Comprobante sospechoso' : null;
  });
  readonly ariaLabel = computed(() => {
    const detail = this.detail();
    return `${this.label()}${detail ? `, ${detail}` : ''}. Ver el análisis del pago`;
  });
  readonly pill = computed(() => {
    const base = 'inline-flex min-h-6 max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold leading-tight ';
    if (!this.fraud()) return base + 'border-success/25 bg-success/15 text-green-700';
    switch (this.appearance()) {
      case 'danger':
        return base + 'border-error/40 bg-error/15 text-red-700';
      case 'on-danger':
        return base + 'border-red-200 bg-red-50 text-red-700';
      default:
        return base + 'border-warning/25 bg-warning/15 text-amber-700';
    }
  });
}
