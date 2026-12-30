import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  PAYMENT_COLLECTED_CHANGED_EVENT,
  PAYMENT_CONFIRMED_EVENT,
} from '../../payment-validation/contracts/payment-events.contract';
import { LoyaltyEvaluatorService } from './loyalty-evaluator.service';

interface SaleEvent {
  store_id?: number;
  order_id?: number;
  /** En un abono a crédito es el número de la orden. */
  credit_id?: number;
}

/**
 * QUI-1492 — lo que puede cambiar los sellos de una venta. Aquí no se decide nada: se
 * pide volver a medirla. Los métodos no devuelven promesa: varios cobros esperan a
 * quienes escuchan (`emitAsync`), y a este no lo deben esperar.
 */
@Injectable()
export class LoyaltyEvaluateListener {
  constructor(private readonly evaluator: LoyaltyEvaluatorService) {}

  @OnEvent('order.paid')
  @OnEvent('order.completed')
  @OnEvent('order.status_changed')
  @OnEvent('order.zero_total_sale')
  @OnEvent('payment.received')
  @OnEvent('payment.voided')
  @OnEvent('installment_payment.received')
  @OnEvent('credit.completed')
  @OnEvent('credit_sale.voided')
  @OnEvent('credit_sale.reactivated')
  @OnEvent('refund.completed')
  onOrder(event: SaleEvent): void {
    const id = event?.order_id ?? event?.credit_id;
    if (id) void this.evaluator.wake(event.store_id, { type: 'order', id });
  }

  @OnEvent('layaway.completed')
  @OnEvent('layaway.cancelled')
  onLayaway(event: { store_id?: number; plan_id?: number }): void {
    if (event?.plan_id) void this.evaluator.wake(event.store_id, { type: 'layaway', id: event.plan_id });
  }

  /** «No llegó», y cuando se deshace: el pago no cambia, su verificación sí. */
  @OnEvent(PAYMENT_CONFIRMED_EVENT)
  @OnEvent(PAYMENT_COLLECTED_CHANGED_EVENT)
  onPaymentVerification(event: { store_id?: number; payment_ref?: string }): void {
    if (event?.payment_ref) void this.evaluator.wakeByPayment(event.store_id, event.payment_ref);
  }
}
