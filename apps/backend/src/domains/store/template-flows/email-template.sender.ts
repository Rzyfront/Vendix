import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { EmailService } from '../../../email/email.service';
import type { OutboundEmailLogContext } from '../../../email/interfaces/email.interface';
import { OutboundEmailContext } from '../../../email/outbound-log/outbound-email-context';
import {
  extractEmailTemplateVariables,
  renderEmailTemplate,
} from '../../../email/services/email-template-variables';
import { ownKeyPattern } from '../settings/email-template-library/email-template-library.service';
import { EmailAssetUrlService } from './email-asset-url.service';
import { TemplateTokenResolver } from './template-token-resolver.service';
import {
  TemplateDispatchRequest,
  TemplateDispatchResult,
  TemplateSender,
} from './template-flows.types';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * QUI-1198: inbox context of a template email, derived from where the send
 * comes from (`order_event:paid` → `order_paid`, `automatic_email:<key>` →
 * `<key>`, `product:<id>` → `product_template`). A wrapping sender
 * (`OutboundEmailContext.run`) and then the request itself may refine it;
 * the store is always the one of the request. `outbound_log: false` → `null` (internal, never recorded).
 */
export function buildTemplateOutboundLog(
  request: TemplateDispatchRequest,
  templateName?: string,
): OutboundEmailLogContext | null {
  if (request.outbound_log === false) return null;
  const [scope, ref] = (request.source ?? '').split(':');
  const originKey =
    scope === 'order_event' && ref
      ? `order_${ref}`
      : scope === 'automatic_email' && ref
        ? ref
        : scope === 'product'
          ? 'product_template'
          : 'email_template';
  const context = request.context;
  const businessRef = context?.order_id
    ? { type: 'order' as const, id: context.order_id }
    : context?.booking_id
      ? { type: 'booking' as const, id: context.booking_id }
      : undefined;
  // r7 H5 (refuted, D123): the customer owns the copy because every caller
  // sends to one of the customer's own addresses, the same rule as invoices
  // (D86): the account email (reservations, guest messages, reminders,
  // quotations) or the address on the document (an order's `contact_email`).
  // A send to any other address comes from a flow, whose context sets
  // `customer_id: null` so the recorder resolves it by address.
  const customerId = context?.customer_id ?? request.recipient.customer_id ?? undefined;
  return {
    origin: 'notification',
    origin_key: originKey,
    template_key: templateName,
    email_template_id: request.templateId,
    ...(customerId ? { customer_id: customerId } : {}),
    ...(businessRef ? { business_ref: businessRef } : {}),
    ...OutboundEmailContext.current(),
    ...request.outbound_log,
    store_id: request.storeId,
  };
}

/**
 * QUI-1131 · Email channel of {@link TemplateDispatchService}: renders a
 * library template of the store with the recipient's real data and sends it
 * through the platform email provider (transactional: purchases, order events,
 * workflow nodes). Marketing campaigns go through the CRM outbound queue
 * instead, which adds consent checks, rate limits and the unsubscribe link.
 */
@Injectable()
export class EmailTemplateSender implements TemplateSender {
  readonly channel = 'email' as const;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly email: EmailService,
    private readonly tokens: TemplateTokenResolver,
    private readonly assets: EmailAssetUrlService,
  ) {}

  async send(request: TemplateDispatchRequest): Promise<TemplateDispatchResult> {
    const rendered = await this.render(request);
    if (!rendered.ok) return { sent: false, channel: 'email', reason: rendered.reason };

    const to = rendered.to;
    if (!to || !EMAIL_PATTERN.test(to)) {
      return { sent: false, channel: 'email', reason: 'no_recipient_email' };
    }
    const sendOptions = {
      outbound_log: buildTemplateOutboundLog(request, rendered.template_name),
    };
    const result = request.attachments?.length
      ? await this.email.sendEmailWithAttachments(
          to,
          rendered.subject,
          rendered.html,
          request.attachments,
          rendered.text,
          rendered.from,
          sendOptions,
        )
      : await this.email.sendEmail(
          to,
          rendered.subject,
          rendered.html,
          rendered.text,
          rendered.from,
          sendOptions,
        );
    return result.success
      ? { sent: true, channel: 'email', provider_message_id: result.messageId }
      : { sent: false, channel: 'email', reason: result.error ?? 'provider_error' };
  }

  /**
   * Renders without sending (used by the sender itself, the test email and
   * the CRM outbound processor). Images become permanent public URLs.
   */
  async render(request: TemplateDispatchRequest): Promise<
    | { ok: false; reason: string }
    | {
        ok: true;
        to: string;
        subject: string;
        html: string;
        text?: string;
        from?: { name: string; email: string };
        /** Library name of the template (inbox label of the sent email). */
        template_name: string;
      }
  > {
    const template = await this.prisma.email_templates.findFirst({
      where: { id: request.templateId, store_id: request.storeId, kind: 'library' },
    });
    if (!template) return { ok: false, reason: 'template_not_found' };
    if (!template.is_active) return { ok: false, reason: 'template_inactive' };
    if (request.required_tokens?.length) {
      const used = new Set(
        extractEmailTemplateVariables(`${template.subject ?? ''} ${template.body_html ?? ''}`),
      );
      if (request.required_tokens.some((token) => !used.has(token.toLowerCase()))) {
        return { ok: false, reason: 'missing_required_token' };
      }
    }

    const data = await this.tokens.resolve(request.storeId, {
      ...request.context,
      customer_id: request.context?.customer_id ?? request.recipient.customer_id ?? null,
    });
    const customer = (data.customer ?? {}) as Record<string, string>;
    const to = (request.recipient.email || customer.email || '').trim();

    const store = await this.prisma.stores.findFirst({
      where: { id: request.storeId },
      select: { name: true, organization_id: true, organizations: { select: { email: true } } },
    });
    const html = this.assets.publishImageKeys(
      template.body_html,
      ownKeyPattern(store?.organization_id, request.storeId),
    );
    const rendered = renderEmailTemplate(
      { subject: template.subject, body_html: html, body_text: template.body_text },
      data,
    );
    return {
      ok: true,
      to,
      subject: rendered.subject,
      html: rendered.body_html,
      text: rendered.body_text,
      template_name: template.name ?? template.event_type,
      from:
        store?.name && store.organizations?.email
          ? { name: store.name, email: store.organizations.email }
          : undefined,
    };
  }
}
