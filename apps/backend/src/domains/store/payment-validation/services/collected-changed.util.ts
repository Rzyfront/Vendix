import type { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import {
  PAYMENT_COLLECTED_CHANGED_EVENT,
  type PaymentCollectedChangedEvent,
} from '../contracts/payment-events.contract';

/** Después de guardar. Un fallo de quien escucha no deshace lo que la persona hizo. */
export function emitCollectedChanged(
  events: EventEmitter2 | undefined,
  logger: Logger,
  event: PaymentCollectedChangedEvent,
): void {
  try {
    events?.emit(PAYMENT_COLLECTED_CHANGED_EVENT, event);
  } catch (error) {
    logger.warn(`[${event.status}] ${event.payment_ref} sin anunciar: ${(error as Error)?.message}`);
  }
}
