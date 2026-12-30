import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  PAYMENT_ATTEMPT_BLOCKED_EVENT,
  PAYMENT_CONFIRMED_EVENT,
  type PaymentAttemptBlockedEvent,
  type PaymentConfirmedEvent,
} from '../payment-validation/contracts/payment-events.contract';
import type { PaymentReceivedEvent } from '../notifications/interfaces/notification-events.interface';
import type { PaymentRequestPaidEvent } from '../payment-requests/payment-requests.service';
import { PaymentVoiceService } from './payment-voice.service';

/**
 * Efectivo y datáfono, como los nombra el aviso de cobro (nombre del sistema o
 * tipo). Nunca suenan: se descartan sin ir a la base (tope de consultas de
 * cobrar). Cualquier otro nombre lo decide el servicio con el pago guardado.
 */
const SILENT_METHODS = new Set(['efectivo', 'cash', 'datáfono', 'voucher']);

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

  /**
   * Cobros que no pasan por el módulo Pagos: caja, mesa, cuenta dividida,
   * «Registrar pago» y pasarela. El servicio descarta el efectivo y los demás
   * medios. No devuelve la promesa: quien cobra con `emitAsync` no espera a la voz.
   */
  @OnEvent('payment.received')
  onReceived(event: PaymentReceivedEvent): void {
    const { payment_id, store_id, replayed, payment_method, bank_verified } = event;
    // Lo verificado en Pagos lo anuncia `onConfirmed`.
    if (!payment_id || replayed || bank_verified || SILENT_METHODS.has(payment_method?.trim().toLowerCase())) return;
    this.received(store_id, `order_payment:${payment_id}`);
  }

  /** QUI-1488: la venta espera a que su transferencia llegue al banco. */
  @OnEvent('payment.awaiting_transfer')
  onAwaitingTransfer(event: { store_id: number; payment_id: number }): void {
    this.received(event.store_id, `order_payment:${event.payment_id}`);
  }

  /** Solicitudes de pago y anticipos, por transferencia confirmada o en línea. */
  @OnEvent('payment_request.paid')
  onRequestPaid(event: PaymentRequestPaidEvent): void {
    if (event.bank_verified) return;
    this.received(event.store_id, `payment_request:${event.payment_request_id}`);
  }

  // Las demás transferencias que se cobran fuera de una orden (QUI-1488).
  @OnEvent('layaway.payment_received')
  onLayaway(event: { store_id: number; payment_id: number }): void {
    this.received(event.store_id, `layaway_payment:${event.payment_id}`);
  }

  @OnEvent('ar.payment_registered')
  onReceivable(event: { store_id: number | null; ar_payment_id: number }): void {
    if (event.store_id) this.received(event.store_id, `ar_payment:${event.ar_payment_id}`);
  }

  @OnEvent('lodging.deposit.received')
  onLodgingDeposit(event: { store_id: number; deposit_id: number }): void {
    this.received(event.store_id, `lodging_deposit:${event.deposit_id}`);
  }

  @OnEvent('service_deposit.received')
  onServiceDeposit(event: { store_id: number; deposit_id: number }): void {
    this.received(event.store_id, `service_deposit:${event.deposit_id}`);
  }

  @OnEvent('wallet.credited')
  onWalletTopUp(event: { store_id: number; reference_type: string; wallet_transaction_id: number }): void {
    if (event.reference_type === 'topup') this.received(event.store_id, `wallet_topup:${event.wallet_transaction_id}`);
  }

  private received(store_id: number, payment_ref: string): void {
    void this.safely({ event_id: payment_ref, store_id }, () =>
      this.voice.publishReceived(store_id, payment_ref),
    );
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
