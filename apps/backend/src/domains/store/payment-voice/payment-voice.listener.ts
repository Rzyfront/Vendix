import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  PAYMENT_ATTEMPT_BLOCKED_EVENT,
  PAYMENT_CONFIRMED_EVENT,
  type PaymentAttemptBlockedEvent,
  type PaymentConfirmedEvent,
} from '../payment-validation/contracts/payment-events.contract';
import { PaymentVoiceService } from './payment-voice.service';

/**
 * QUI-1465 — corre en el proceso que confirmó el pago (API o worker) y después
 * de guardarlo. Nunca lanza: sin voz, el cobro sigue igual.
 */
@Injectable()
export class PaymentVoiceListener {
  private readonly logger = new Logger(PaymentVoiceListener.name);

  constructor(private readonly voice: PaymentVoiceService) {}

  @OnEvent(PAYMENT_CONFIRMED_EVENT, { async: true })
  onConfirmed(event: PaymentConfirmedEvent): Promise<void> {
    return this.safely(event, () => this.voice.publishConfirmed(event));
  }

  @OnEvent(PAYMENT_ATTEMPT_BLOCKED_EVENT, { async: true })
  onBlocked(event: PaymentAttemptBlockedEvent): Promise<void> {
    return this.safely(event, () => this.voice.publishBlocked(event));
  }

  private async safely(
    event: { event_id: string; store_id: number },
    publish: () => Promise<void>,
  ): Promise<void> {
    try {
      await RequestContextService.runIsolated(
        { store_id: event.store_id, is_super_admin: false, is_owner: false },
        publish,
      );
    } catch (error) {
      this.logger.warn(`Payment voice ${event.event_id} not announced: ${(error as Error)?.message}`);
    }
  }
}
