import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { PAYMENTS_VIEW_PERMISSION } from '../../../payment-center/interfaces/payment-center.interface';
import { OrderPaymentStatus, PAYMENT_NOTE_VIEW, orderPaymentStatusView } from '../../utils/order-payment-status.util';

const ACTIVATE_HINT = 'Activa la validación automática (requiere el plan AI Business)';

/**
 * QUI-1551 · «Sin pagar», «Pago pendiente» o «Pagado» al final de la barra. Una transferencia sin
 * comparar con el banco suma «No validado» y lleva al asistente, que muestra el plan que la incluye.
 */
@Component({
  selector: 'app-order-payment-status-badge',
  standalone: true,
  imports: [BadgeComponent, NgTemplateOutlet, RouterLink, TooltipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex shrink-0' },
  template: `
    <ng-template #pill>
      <app-badge [variant]="view().variant" size="sm">
        <span class="whitespace-nowrap"><span class="font-semibold">{{ view().label }}</span>@if (note(); as n) {&ngsp;<span class="font-normal">· {{ n.label }}</span>}</span>
      </app-badge>
    </ng-template>
    @if (!note()) {
      <span class="inline-flex" data-testid="order-payment-status"><ng-container [ngTemplateOutlet]="pill" /></span>
    } @else {
      <app-tooltip [content]="hint()" color="default" size="sm" position="bottom">
        @if (canActivate()) {
          <a
            routerLink="/admin/payments/assistant"
            class="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            [attr.aria-label]="ariaLabel()"
            data-testid="order-payment-status"
          >
            <ng-container [ngTemplateOutlet]="pill" />
          </a>
        } @else {
          <span tabindex="0" class="inline-flex rounded-full" data-testid="order-payment-status">
            <ng-container [ngTemplateOutlet]="pill" />
          </span>
        }
      </app-tooltip>
    }
  `,
})
export class OrderPaymentStatusBadgeComponent {
  private readonly auth = inject(AuthFacade);

  readonly status = input.required<OrderPaymentStatus>();

  readonly view = computed(() => orderPaymentStatusView(this.status()));
  readonly note = computed(() => {
    const note = this.status().note;
    return note ? PAYMENT_NOTE_VIEW[note] : null;
  });
  /** Lo que ya se revisó y no llegó no se arregla activando la validación. */
  readonly canActivate = computed(
    () => this.status().note === 'unvalidated' && this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION),
  );
  readonly hint = computed(() => `${this.note()?.hint ?? ''}.${this.canActivate() ? ` ${ACTIVATE_HINT}.` : ''}`);
  readonly ariaLabel = computed(() => `${this.view().label}, ${this.note()?.label.toLowerCase()}. ${this.hint()}`);
}
