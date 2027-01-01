import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { PAYMENTS_VIEW_PERMISSION } from '../../../payment-center/interfaces/payment-center.interface';
import { ORDER_PAYMENT_STATUS_VIEW, OrderPaymentStatus } from '../../utils/order-payment-status.util';

const UNVALIDATED_HINT = 'El pago fue registrado pero no se ha validado con la cuenta bancaria';
const ACTIVATE_HINT = 'Activa la validación automática (requiere el plan AI Business)';

/**
 * QUI-1551 · «Sin pagar», «Pago pendiente» o «Pagado» al final de la barra. Una transferencia sin
 * comparar con el banco suma «No validado» y lleva al asistente, que muestra el plan que la incluye.
 */
@Component({
  selector: 'app-order-payment-status-badge',
  standalone: true,
  imports: [BadgeComponent, RouterLink, TooltipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex shrink-0' },
  template: `
    @if (!status().unvalidated) {
      <app-badge [variant]="view().variant" size="sm" data-testid="order-payment-status">
        <span class="whitespace-nowrap font-semibold">{{ view().label }}</span>
      </app-badge>
    } @else {
      <app-tooltip [content]="hint()" color="default" size="sm" position="bottom">
        @if (canOpen()) {
          <a
            routerLink="/admin/payments/assistant"
            class="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            [attr.aria-label]="ariaLabel()"
            data-testid="order-payment-status"
          >
            <app-badge [variant]="view().variant" size="sm">
              <span class="whitespace-nowrap"><span class="font-semibold">{{ view().label }}</span>&ngsp;<span class="text-[10px]">· No validado</span></span>
            </app-badge>
          </a>
        } @else {
          <span tabindex="0" class="inline-flex rounded-full" data-testid="order-payment-status">
            <app-badge [variant]="view().variant" size="sm">
              <span class="whitespace-nowrap"><span class="font-semibold">{{ view().label }}</span>&ngsp;<span class="text-[10px]">· No validado</span></span>
            </app-badge>
          </span>
        }
      </app-tooltip>
    }
  `,
})
export class OrderPaymentStatusBadgeComponent {
  private readonly auth = inject(AuthFacade);

  readonly status = input.required<OrderPaymentStatus>();

  readonly view = computed(() => ORDER_PAYMENT_STATUS_VIEW[this.status().kind]);
  readonly canOpen = computed(() => this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION));
  readonly hint = computed(() => (this.canOpen() ? `${UNVALIDATED_HINT}. ${ACTIVATE_HINT}.` : `${UNVALIDATED_HINT}.`));
  readonly ariaLabel = computed(() => `${this.view().label}, no validado. ${this.hint()}`);
}
