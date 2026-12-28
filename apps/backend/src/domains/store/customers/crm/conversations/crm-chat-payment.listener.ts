import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { PaymentRequestPaidEvent } from '../../../payment-requests/payment-requests.service';
import { formatMoney } from '../../../documents/templates/template-tokens';
import { CrmConversationsService } from './crm-conversations.service';
import { conversationIdFromPurpose } from './crm-chat-actions.service';

const METHOD_LABEL: Record<PaymentRequestPaidEvent['method'], string> = {
  wompi: 'pago en línea',
  addi: 'pago con Addi',
  transfer: 'transferencia confirmada',
  manual: 'confirmado manualmente',
};

/**
 * QUI-1218 · A payment link sent from the chat that gets paid leaves a
 * «Pago recibido» system line in its conversation. Nothing goes to the
 * customer. Requests of other consumers (deposits, rentals) are not ours.
 */
@Injectable()
export class CrmChatPaymentListener {
  private readonly logger = new Logger(CrmChatPaymentListener.name);

  constructor(
    private readonly conversations: CrmConversationsService,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly prisma: StorePrismaService,
  ) {}

  @OnEvent('payment_request.paid')
  async onPaymentRequestPaid(event: PaymentRequestPaidEvent): Promise<void> {
    const conversationId = conversationIdFromPurpose(event.purpose);
    if (conversationId == null) return;
    try {
      await this.storeContextRunner.runInStoreContext(event.store_id, async () => {
        // The event carries no currency: the request's own (the link's).
        const request = await this.prisma.payment_requests.findFirst({
          where: { id: event.payment_request_id },
          select: { currency: true },
        });
        const body = `Pago recibido: ${formatMoney(Number(event.amount), request?.currency || 'COP')} (${METHOD_LABEL[event.method] ?? event.method}).`;
        return this.conversations.addSystemNote(conversationId, body, {
          business_ref_type: 'payment_request',
          business_ref_id: event.payment_request_id,
        });
      });
    } catch (err: unknown) {
      this.logger.error(
        `«Pago recibido» of payment request ${event.payment_request_id} not written in conversation ${conversationId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}
