import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CommissionCalculatorService } from './commission-calculator.service';

@Injectable()
export class CommissionEventsListener {
  private readonly logger = new Logger(CommissionEventsListener.name);

  constructor(
    private readonly calculator: CommissionCalculatorService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  @OnEvent('payment.received', { suppressErrors: false })
  async handlePaymentReceived(event: {
    payment_id: number;
    financial_account_id?: number;
    store_id: number;
    organization_id: number;
    amount: number;
    /** Lo que entró de verdad, cuando `amount` solo trae la parte contabilizada. */
    received_amount?: number;
    payment_method: string;
    /** Repetido tras un reinicio: la comisión puede estar ya calculada. */
    replayed?: boolean;
  }) {
    // Un aviso de cobro sin pago registrado (remisión sin orden) no tiene a qué
    // atar la comisión.
    if (!event.payment_id && !event.financial_account_id) return;
    // No entró dinero (venta cubierta por un cupón, parada saldada solo con la
    // retención del cliente): una comisión de valor fijo pagaría por un cobro de $0.
    if (!(Number(event.received_amount ?? event.amount) > 0)) return;
    try {
      const saved = event.replayed
        ? await this.calculator.findForPayment(event.payment_id, event.store_id)
        : null;
      const result = saved ?? await this.calculator.calculateForPayment({
        payment_id: event.payment_id,
        financial_account_id: event.financial_account_id,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        store_id: event.store_id,
      });

      if (result) {
        this.eventEmitter.emit('commission.calculated', {
          store_id: event.store_id,
          organization_id: event.organization_id,
          payment_id: event.payment_id,
          commission_amount: result.commission_amount,
          rule_id: result.rule_id,
        });
        this.logger.log(
          `Commission ${result.commission_amount} calculated for payment #${event.payment_id}`,
        );
      }
    } catch (error) {
      if (event.financial_account_id) throw error;
      this.logger.error(
        `Failed to calculate commission for payment #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }
}
