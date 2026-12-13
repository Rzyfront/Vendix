import { Injectable } from '@nestjs/common';
import { Prisma, order_state_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  publicPaymentUrl,
  resolveStorePublicOrigin,
} from '../../../../../common/utils/store-public-origin.util';
import { formatMoney } from '../../../documents/templates/template-tokens';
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

/** Orders that are not a purchase (same rule as the customer's balance). */
const NON_PURCHASE_ORDER_STATES: order_state_enum[] = [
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
    let currency = 'COP';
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
      currency = order.currency || 'COP';
      description = dto.description?.trim() || `Pedido ${order.order_number}`;
    } else {
      amount = new Prisma.Decimal(dto.amount ?? 0);
      if (!amount.gt(0)) {
        throw new VendixHttpException(ErrorCodes.CRM_CHAT_PAYMENT_003);
      }
      description = dto.description?.trim() || 'Pago';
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
    const message = await this.conversations.send(
      conversationId,
      { body, client_request_id: dto.client_request_id },
      { business_ref_type: 'payment_request', business_ref_id: request.id },
    );
    return { payment_request_id: request.id, url, message };
  }

  async shareQuotation(conversationId: number, dto: ShareCrmChatQuotationDto) {
    const conversation = await this.conversations.findOne(conversationId);
    this.assertWindowOpen(conversation);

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
    const customerId = conversation.customer?.id ?? null;
    if (
      !quotation ||
      quotation.customer_id !== customerId ||
      !SHAREABLE_QUOTATION_STATUSES.includes(String(quotation.status))
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_CHAT_QUOTE_001);
    }

    const lines = quotation.quotation_items.map(
      (item) =>
        `- ${item.quantity} × ${item.product_name}: ${formatMoney(Number(item.total_price), 'COP')}`,
    );
    const validUntil = dateOnly(quotation.valid_until);
    const body = [
      `Cotización ${quotation.quotation_number}`,
      ...lines,
      `Total: ${formatMoney(Number(quotation.grand_total), 'COP')}`,
      ...(validUntil ? [`Válida hasta: ${validUntil}`] : []),
    ].join('\n');

    const message = await this.conversations.send(
      conversationId,
      { body, client_request_id: dto.client_request_id },
      { business_ref_type: 'quotation', business_ref_id: quotation.id },
    );
    // Existing "send" of the quotation module: status `sent` (and its email
    // when the customer has one). A quotation already sent stays as it is.
    if (quotation.status === 'draft') {
      await this.quotations.send(quotation.id);
    }
    return { quotation_id: quotation.id, message };
  }

  private assertWindowOpen(conversation: { channel: string; window_open: boolean }) {
    if (conversation.channel === 'whatsapp' && !conversation.window_open) {
      throw new VendixHttpException(ErrorCodes.CRM_WINDOW_CLOSED);
    }
  }
}
