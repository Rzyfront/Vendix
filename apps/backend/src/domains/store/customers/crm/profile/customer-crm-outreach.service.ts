import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { normalizeE164 } from '../../../../../messaging/utils/sms.util';
import { EmailTemplateSender } from '../../../template-flows/email-template.sender';
import {
  inboxVisibility,
  resolveInboxViewer,
} from '../conversations/crm-inbox-viewer';
import { linkConversationToCustomer } from '../contact-link/link-conversation';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * QUI-1219 · Quick actions of the customer profile that write to the customer
 * through the existing channels, so everything lands in the inbox, «Correos
 * enviados» and the timeline:
 *
 * - `openWhatsapp`: the customer's WhatsApp conversation (by the phone on
 *   file, same E.164 key as inbound and template sends), reused when it
 *   exists, created otherwise. The profile then writes with the inbox
 *   composer, which keeps the 24 h rule (free text inside, approved template
 *   outside; the send endpoint enforces it too). Without a phone it reuses the
 *   chat the customer opened with their WhatsApp user (QUI-1257).
 * - `sendTemplateEmail`: a library email template sent to the customer's
 *   email through `EmailTemplateSender`, recorded as a direct email of the
 *   staff member.
 *
 * Every read goes through `StorePrismaService` (another store's customer or
 * conversation is never found) and follows the inbox visibility: without
 * `store:crm_inbox:assign` a seller only works on conversations assigned to
 * them; a conversation created here is assigned to whoever opens it.
 */
@Injectable()
export class CustomerCrmOutreachService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly config: ConfigService,
    private readonly emailSender: EmailTemplateSender,
  ) {}

  async openWhatsapp(customerId: number): Promise<{ id: number; created: boolean }> {
    const viewer = resolveInboxViewer(ErrorCodes.CRM_CUSTOMER_001);
    const customer = await this.customer(customerId);
    const phone = normalizeE164(
      customer.phone,
      this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57',
    );
    if (!phone) return this.openWithoutPhone(customerId, customer.whatsapp_username, viewer);

    const existing = await this.findConversation(phone);
    if (existing) return this.reuse(existing, customerId, viewer);

    try {
      const created = await this.prisma.crm_conversations.create({
        data: {
          store_id: viewer.store_id,
          channel: 'whatsapp',
          contact_address: phone,
          customer_id: customerId,
          // Closed until the first message: sending reopens it (inbox rule),
          // so an opened-and-abandoned chat never sits in «Abiertas».
          status: 'closed',
          closed_at: new Date(),
          assigned_user_id: viewer.user_id,
        },
        select: { id: true },
      });
      return { id: created.id, created: true };
    } catch (error) {
      // Two opens at once (or an inbound message meanwhile): use the winner.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.findConversation(phone);
        if (winner) return this.reuse(winner, customerId, viewer);
      }
      throw error;
    }
  }

  /**
   * QUI-1257: without a phone, the customer is reached through the WhatsApp
   * conversation they already have: Meta gives the id to answer to only when
   * the person writes, and does not accept the user name as a recipient.
   */
  private async openWithoutPhone(
    customerId: number,
    username: string | null,
    viewer: ReturnType<typeof resolveInboxViewer>,
  ): Promise<{ id: number; created: boolean }> {
    const existing = await this.prisma.crm_conversations.findFirst({
      where: { channel: 'whatsapp', customer_id: customerId },
      select: { id: true, customer_id: true },
      orderBy: [{ last_inbound_at: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
    });
    if (existing) return this.reuse(existing, customerId, viewer);
    throw new VendixHttpException(
      username ? ErrorCodes.CRM_PROFILE_007 : ErrorCodes.CRM_PROFILE_002,
    );
  }

  async sendTemplateEmail(
    customerId: number,
    emailTemplateId: number,
  ): Promise<{ sent_to: string }> {
    const viewer = resolveInboxViewer(ErrorCodes.CRM_CUSTOMER_001);
    const customer = await this.customer(customerId);
    const to = customer.email?.trim() ?? '';
    if (!EMAIL_PATTERN.test(to)) throw new VendixHttpException(ErrorCodes.CRM_PROFILE_003);

    const result = await this.emailSender.send({
      storeId: viewer.store_id,
      channel: 'email',
      templateId: emailTemplateId,
      recipient: { customer_id: customerId, email: to },
      context: { customer_id: customerId },
      source: 'crm_profile',
      outbound_log: {
        origin: 'direct',
        origin_key: 'crm_profile_email',
        customer_id: customerId,
        sent_by_user_id: viewer.user_id,
      },
    });
    if (!result.sent) throw new VendixHttpException(ErrorCodes.CRM_PROFILE_005);
    return { sent_to: to };
  }

  /** Phone and email of a customer of THIS store, or 404. */
  private async customer(customerId: number) {
    const row = await this.prisma.store_users.findFirst({
      where: { user_id: customerId },
      select: {
        whatsapp_username: true,
        user: { select: { phone: true, email: true } },
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_CUSTOMER_001);
    return { ...row.user, whatsapp_username: row.whatsapp_username ?? null };
  }

  private findConversation(phone: string) {
    return this.prisma.crm_conversations.findFirst({
      where: { channel: 'whatsapp', contact_address: phone },
      select: { id: true, customer_id: true },
    });
  }

  private async reuse(
    conversation: { id: number; customer_id: number | null },
    customerId: number,
    viewer: ReturnType<typeof resolveInboxViewer>,
  ): Promise<{ id: number; created: boolean }> {
    const visible = await this.prisma.crm_conversations.count({
      where: { id: conversation.id, ...inboxVisibility(viewer) },
    });
    // Same rule as the inbox: without «assign» a seller only works on the
    // conversations assigned to them (assigning stays in the Bandeja).
    if (!visible) throw new VendixHttpException(ErrorCodes.CRM_PROFILE_004);
    // Two customers sharing a phone (r2 H6): the chat belongs to the other
    // one, so what is sent would land in their timeline. Refuse it.
    if (conversation.customer_id && conversation.customer_id !== customerId) {
      throw new VendixHttpException(ErrorCodes.CRM_PROFILE_006);
    }
    if (!conversation.customer_id) {
      // A contact that wrote before being a customer: link it now. Never
      // reassigns a conversation that already belongs to a customer.
      const linked = await linkConversationToCustomer(this.prisma, {
        store_id: viewer.store_id,
        conversation_id: conversation.id,
        customer_id: customerId,
      });
      if (!linked) {
        // Linked meanwhile (an inbound message or another open): re-check.
        const current = await this.prisma.crm_conversations.findFirst({
          where: { id: conversation.id },
          select: { customer_id: true },
        });
        if (current?.customer_id !== customerId) {
          throw new VendixHttpException(ErrorCodes.CRM_PROFILE_006);
        }
      }
    }
    return { id: conversation.id, created: false };
  }
}
