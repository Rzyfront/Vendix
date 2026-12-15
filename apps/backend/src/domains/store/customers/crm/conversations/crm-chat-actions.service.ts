import { Injectable, Logger } from '@nestjs/common';
import { Prisma, order_state_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  publicPaymentUrl,
  resolveStorePublicOrigin,
} from '../../../../../common/utils/store-public-origin.util';
import { formatMoney } from '../../../documents/templates/template-tokens';
import { mergeStoreSettingsWithDefaults } from '../../../settings/defaults/default-store-settings';
import { PaymentRequestsService } from '../../../payment-requests/payment-requests.service';
import { QuotationsService } from '../../../quotations/quotations.service';
import { CrmConversationsService } from './crm-conversations.service';
import { resolveInboxViewer } from './crm-inbox-viewer';
import {
  CreateCrmChatPaymentLinkDto,
  ShareCrmChatQuotationDto,
} from './dto/crm-chat-actions.dto';

/** `payment_requests.purpose` of a link sent from a conversation (max 30 chars). */
export const CRM_CHAT_PAYMENT_PURPOSE_PREFIX = 'crm_chat:';

export function crmChatPaymentPurpose(conversationId: number): string {
  return `${CRM_CHAT_PAYMENT_PURPOSE_PREFIX}${conversationId}`;
}

/** Conversation of a `crm_chat:<id>` purpose; null for any other consumer. */
export function conversationIdFromPurpose(purpose: string): number | null {
  const match = /^crm_chat:(\d+)$/.exec(purpose ?? '');
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Sending a quotation (status `sent` + its email) is the quotations module's
 * `update` action (`quotations.controller.ts` → `send`). The inbox permission
 * alone does not grant it: checked in the service because the guard ORs.
 */
export const CRM_CHAT_QUOTATION_SEND_PERMISSION = 'store:quotations:update';

/** Orders that are not a purchase (same rule as the customer's balance). */
export const NON_PURCHASE_ORDER_STATES: order_state_enum[] = [
  order_state_enum.cancelled,
  order_state_enum.refunded,
  order_state_enum.draft,
];

/** Quotations the seller can still send to the customer. */
const SHAREABLE_QUOTATION_STATUSES = ['draft', 'sent'];

/** «31/12/2026» from a date-only value (stored at UTC midnight). */
function dateOnly(value: Date | null): string | null {
  if (!value) return null;
  const [year, month, day] = value.toISOString().slice(0, 10).split('-');
  return `${day}/${month}/${year}`;
}

/**
 * QUI-1218 · Payment link and quotation sent from the inbox composer. Both
 * reuse their module's service and go out through `CrmConversationsService.send`,
 * so the 24 h WhatsApp window, the idempotency key and the outbound queue are
 * the inbox's. The window is checked up front: outside it nothing is created.
 */
@Injectable()
export class CrmChatActionsService {
  private readonly logger = new Logger(CrmChatActionsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly conversations: CrmConversationsService,
    private readonly paymentRequests: PaymentRequestsService,
    private readonly quotations: QuotationsService,
  ) {}

  /** Orders of the conversation's customer with a pending balance. */
  async payableOrders(conversationId: number) {
    const conversation = await this.conversations.findOne(conversationId);
    if (!conversation.customer) return [];
    const rows = await this.prisma.orders.findMany({
      where: {
        customer_id: conversation.customer.id,
        state: { notIn: NON_PURCHASE_ORDER_STATES },
        remaining_balance: { gt: 0 },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: 20,
      select: {
        id: true,
        order_number: true,
        grand_total: true,
        remaining_balance: true,
        currency: true,
        created_at: true,
      },
    });
    return rows.map((row) => ({
      ...row,
      grand_total: Number(row.grand_total),
      remaining_balance: Number(row.remaining_balance),
    }));
  }

  async sendPaymentLink(conversationId: number, dto: CreateCrmChatPaymentLinkDto) {
    const conversation = await this.conversations.findOne(conversationId);
    this.assertWindowOpen(conversation);

    let amount: Prisma.Decimal;
    let description: string;
    let currency: string;
    if (dto.order_id) {
      const order = conversation.customer
        ? await this.prisma.orders.findFirst({
            where: {
              id: dto.order_id,
              customer_id: conversation.customer.id,
              state: { notIn: NON_PURCHASE_ORDER_STATES },
            },
            select: { order_number: true, remaining_balance: true, currency: true },
          })
        : null;
      const balance = order ? new Prisma.Decimal(order.remaining_balance ?? 0) : null;
      if (!order || !balance || !balance.gt(0)) {
        throw new VendixHttpException(ErrorCodes.CRM_CHAT_PAYMENT_002);
      }
      amount = balance;
      currency = order.currency || (await this.storeCurrency());
      description = dto.description?.trim() || `Pedido ${order.order_number}`;
    } else {
      amount = new Prisma.Decimal(dto.amount ?? 0);
      if (!amount.gt(0)) {
        throw new VendixHttpException(ErrorCodes.CRM_CHAT_PAYMENT_003);
      }
      description = dto.description?.trim() || 'Pago';
      currency = await this.storeCurrency();
    }

    const origin = await resolveStorePublicOrigin(
      this.prisma,
      resolveInboxViewer().store_id,
    );
    if (!origin) throw new VendixHttpException(ErrorCodes.CRM_CHAT_PAYMENT_001);

    const { request, publicToken } = await this.prisma.$transaction((tx) =>
      this.paymentRequests.createInTx(tx, {
        purpose: crmChatPaymentPurpose(conversationId),
        amount,
        currency,
        description,
      }),
    );
    const url = publicPaymentUrl(origin, `/pagar/${publicToken}`) as string;
    const body = `${description}: ${formatMoney(amount.toNumber(), currency)}\nPaga aquí: ${url}`;
    let message: Awaited<ReturnType<CrmConversationsService['send']>>;
    try {
      message = await this.conversations.send(
        conversationId,
        { body, client_request_id: dto.client_request_id },
        { business_ref_type: 'payment_request', business_ref_id: request.id },
      );
    } catch (error) {
      // Cancel only when no message carries the link: once the row exists (a
      // later step of the send failed) the link is in the thread and must
      // keep working.
      if (!(await this.linkInThread(request.id))) {
        await this.cancelUnsent(request.id);
      }
      throw error;
    }
    if ('duplicate' in message && message.duplicate) {
      // Retry of a link already sent: the customer has the first one. The
      // request just created is cancelled and the answer is the original's.
      await this.cancelUnsent(request.id);
      const original = await this.prisma.crm_messages.findFirst({
        where: { id: message.id },
        select: { business_ref_id: true },
      });
      return {
        payment_request_id: original?.business_ref_id ?? null,
        url: /Paga aquí: (\S+)/.exec(message.body ?? '')?.[1] ?? null,
        message,
      };
    }
    return { payment_request_id: request.id, url, message };
  }

  private async linkInThread(paymentRequestId: number): Promise<boolean> {
    const row = await this.prisma.crm_messages
      .findFirst({
        where: {
          business_ref_type: 'payment_request',
          business_ref_id: paymentRequestId,
        },
        select: { id: true },
      })
      // Unknown: keeping a pending request is safer than cancelling a link
      // the customer may have.
      .catch(() => ({ id: 0 }));
    return row !== null;
  }

  private async cancelUnsent(paymentRequestId: number): Promise<void> {
    try {
      await this.paymentRequests.cancel(paymentRequestId);
    } catch (err: unknown) {
      this.logger.error(
        `Unsent chat payment request ${paymentRequestId} not cancelled: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  async shareQuotation(conversationId: number, dto: ShareCrmChatQuotationDto) {
    this.assertCanSendQuotation();
    const conversation = await this.conversations.findOne(conversationId);
    this.assertWindowOpen(conversation);
    // Without a linked customer no quotation can be "theirs" (a draft without
    // customer of the store must not match a conversation without customer).
    const customerId = conversation.customer?.id ?? null;
    if (customerId == null) {
      throw new VendixHttpException(ErrorCodes.CRM_CHAT_QUOTE_002);
    }

    const quotation = await this.prisma.quotations.findFirst({
      where: { id: dto.quotation_id },
      select: {
        id: true,
        quotation_number: true,
        status: true,
        customer_id: true,
        grand_total: true,
        valid_until: true,
        quotation_items: {
          select: { product_name: true, quantity: true, total_price: true },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (
      !quotation ||
      quotation.customer_id !== customerId ||
      !SHAREABLE_QUOTATION_STATUSES.includes(String(quotation.status))
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_CHAT_QUOTE_001);
    }

    const currency = await this.storeCurrency();
    const lines = quotation.quotation_items.map(
      (item) =>
        `- ${item.quantity} × ${item.product_name}: ${formatMoney(Number(item.total_price), currency)}`,
    );
    const validUntil = dateOnly(quotation.valid_until);
    const body = [
      `Cotización ${quotation.quotation_number}`,
      ...lines,
      `Total: ${formatMoney(Number(quotation.grand_total), currency)}`,
      ...(validUntil ? [`Válida hasta: ${validUntil}`] : []),
    ].join('\n');

    const message = await this.conversations.send(
      conversationId,
      { body, client_request_id: dto.client_request_id },
      { business_ref_type: 'quotation', business_ref_id: quotation.id },
    );
    // Existing "send" of the quotation module: status `sent` (and its email
    // when the customer has one). A quotation already sent stays as it is.
    // The summary already reached the customer: a failure here is logged and
    // reported, never answered as an error.
    let quotationSent = true;
    if (quotation.status === 'draft') {
      try {
        await this.quotations.send(quotation.id);
      } catch (err: unknown) {
        quotationSent = false;
        this.logger.error(
          `Quotation ${quotation.id} shared in conversation ${conversationId} but not marked as sent: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return { quotation_id: quotation.id, quotation_sent: quotationSent, message };
  }

  private assertCanSendQuotation(): void {
    const context = RequestContextService.getContext();
    const allowed =
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      !!context?.permissions?.includes(CRM_CHAT_QUOTATION_SEND_PERMISSION);
    if (!allowed) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }

  /** Quotations have no currency of their own: the store's, as their totals. */
  private async storeCurrency(): Promise<string> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id: resolveInboxViewer().store_id },
      select: { settings: true },
    });
    return mergeStoreSettingsWithDefaults(row?.settings)?.general?.currency || 'COP';
  }

  private assertWindowOpen(conversation: { channel: string; window_open: boolean }) {
    if (conversation.channel === 'whatsapp' && !conversation.window_open) {
      throw new VendixHttpException(ErrorCodes.CRM_WINDOW_CLOSED);
    }
  }
}
