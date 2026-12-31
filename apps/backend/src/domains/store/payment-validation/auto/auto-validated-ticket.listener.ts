import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { SseNotificationPayload } from '../../notifications/interfaces/notification-events.interface';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import type { ChargeTicketRef } from '../contracts/payment-check.contract';
import { PAYMENT_CONFIRMED_EVENT, type PaymentConfirmedEvent } from '../contracts/payment-events.contract';

/** Señal en vivo sin valores ni nombres. Sin `id`, la campana no la muestra. */
export const PAYMENT_AUTO_VALIDATED_SIGNAL = 'payment.auto_validated';

export interface PaymentAutoValidatedSignal {
  type: typeof PAYMENT_AUTO_VALIDATED_SIGNAL;
  ticket: ChargeTicketRef;
}

/**
 * El asistente validó una transferencia sin nadie en pantalla: el equipo que la cobró
 * saca el ticket. Va aparte del aviso de la campana, que la tienda puede apagar o
 * dirigir a otras personas. Nunca lanza.
 */
@Injectable()
export class AutoValidatedTicketListener {
  private readonly logger = new Logger(AutoValidatedTicketListener.name);

  constructor(private readonly sse: NotificationsSseService) {}

  @OnEvent(PAYMENT_CONFIRMED_EVENT)
  onConfirmed({ source, store_id, ticket }: PaymentConfirmedEvent): void {
    if (source !== 'assistant' || !ticket) return;
    try {
      const signal: PaymentAutoValidatedSignal = { type: PAYMENT_AUTO_VALIDATED_SIGNAL, ticket };
      this.sse.push(store_id, signal as unknown as SseNotificationPayload);
    } catch (error) {
      this.logger.warn(`Auto-validated ticket not sent order=${ticket.order_id}: ${(error as Error)?.message}`);
    }
  }
}
