import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { SubscriptionFiscalAlertsService } from './subscription-fiscal-alerts.service';
import { SubscriptionFiscalService } from './subscription-fiscal.service';

@Injectable()
export class SubscriptionFiscalListener {
  private readonly logger = new Logger(SubscriptionFiscalListener.name);

  constructor(
    private readonly fiscalService: SubscriptionFiscalService,
    @Optional()
    private readonly fiscalAlerts?: SubscriptionFiscalAlertsService,
  ) {}

  @OnEvent('subscription.payment.succeeded')
  async onSubscriptionPaymentSucceeded(payload: {
    invoiceId?: number;
    paymentId?: number;
    source?: string;
  }): Promise<void> {
    if (!payload?.invoiceId) return;

    try {
      await this.fiscalService.issueForInvoice(payload.invoiceId, {
        source: payload.source ?? 'payment_succeeded',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Non-blocking subscription fiscal issue failed invoice=${payload.invoiceId}: ${message}`,
      );
      // Sigue sin bloquear el pago, pero ya no en silencio (incidente del
      // 18-nov-2026: «No existe la resolución 12…» solo quedó en este warn).
      this.fiscalAlerts?.emissionFailed({
        invoiceId: payload.invoiceId,
        reason: 'exception',
        error: message,
        source: payload.source ?? 'payment_succeeded',
      });
    }
  }
}
