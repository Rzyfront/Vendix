import { Injectable, Logger } from '@nestjs/common';
import { EmailService } from '../../../email/email.service';
import type { OutboundEmailLogContext } from '../../../email/interfaces/email.interface';
import { EmailBrandingService } from '../../../email/services/email-branding.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { CustomerFlowSenderService } from './customer-flow-sender.service';
import type { TemplateContextRefs, TemplateRecipient } from './template-flows.types';

/** What the customer reads: a title, 1-3 lines with the real data and an optional button. */
export interface CustomerNotice {
  title: string;
  lines: string[];
  button?: { label: string; url: string };
}

export interface CustomerNoticeRequest {
  storeId: number;
  /** New customer flow of the catalog (`new_notice`). */
  flow_key: string;
  recipient: TemplateRecipient;
  context?: TemplateContextRefs;
  notice: CustomerNotice;
}

export interface RenderedCustomerNotice {
  subject: string;
  html: string;
  text: string;
}

const DEFAULT_PRIMARY = '#7ED7A5';
const DEFAULT_SECONDARY = '#2F6F4E';
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const singleLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const safeColor = (value: string | undefined, fallback: string) =>
  value && HEX_COLOR.test(value.trim()) ? value.trim() : fallback;
const safeUrl = (value: string | undefined) => (value && /^https?:\/\//i.test(value) ? value : null);

/**
 * QUI-1196 · The one default email of the new customer notices (S8.2): the
 * store name, logo and colors, a greeting with the customer's name, a title,
 * the lines with the real data and an optional button. `notify` is the way an
 * emitter sends: the flow gate and the store's own templates first (through
 * `CustomerFlowSenderService`), this email only when the sender says so.
 * Never throws: a business flow must not fail because a notice could not go.
 */
@Injectable()
export class CustomerNoticeEmailService {
  private readonly logger = new Logger(CustomerNoticeEmailService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly email: EmailService,
    private readonly branding: EmailBrandingService,
    private readonly flows: CustomerFlowSenderService,
  ) {}

  async notify(request: CustomerNoticeRequest): Promise<void> {
    try {
      const recipient = await this.resolveRecipient(request);
      // Nobody to write to: the flow is not even asked.
      if (!recipient.email?.trim() && !recipient.phone?.trim()) return;
      // QUI-1198: a notice to a store customer is recorded in the store inbox.
      const { store_id: _store_id, ...template_log } = this.outboundLog(request, recipient);
      const outcome = await this.flows.send({
        storeId: request.storeId,
        flow_key: request.flow_key,
        recipient,
        context: request.context,
        outbound_log: template_log,
      });
      if (!outcome.send_default_email || !recipient.email?.trim()) return;

      const message = await this.render(request.storeId, recipient.name ?? null, request.notice);
      const result = await this.email.sendEmail(
        recipient.email.trim(),
        message.subject,
        message.html,
        message.text,
        undefined,
        { outbound_log: this.outboundLog(request, recipient) },
      );
      if (!result?.success) {
        this.logger.warn(
          `Default email of ${request.flow_key} (store ${request.storeId}) not sent: ${result?.error ?? 'no provider detail'}`,
        );
      }
    } catch (error) {
      this.logger.warn(`Notice ${request.flow_key} (store ${request.storeId}) failed: ${(error as Error)?.message ?? error}`);
    }
  }

  /** Inbox record of the notice (QUI-1198): an automatic notification of its flow. */
  private outboundLog(request: CustomerNoticeRequest, recipient: TemplateRecipient): OutboundEmailLogContext {
    return {
      store_id: request.storeId,
      origin: 'notification',
      origin_key: request.flow_key,
      ...(recipient.customer_id ? { customer_id: recipient.customer_id } : {}),
    };
  }

  async render(storeId: number, name: string | null, notice: CustomerNotice): Promise<RenderedCustomerNotice> {
    const [branding, store] = await Promise.all([
      this.branding.getStoreBranding(storeId),
      this.prisma.stores.findUnique({ where: { id: storeId }, select: { name: true } }),
    ]);
    const storeName = singleLine(store?.name ?? branding.store_name ?? branding.company_name ?? '') || null;
    const title = singleLine(notice.title) || 'Aviso';
    const firstName = name ? singleLine(name).split(' ')[0] : '';
    const greeting = firstName ? `Hola ${firstName},` : 'Hola,';
    const primary = safeColor(branding.primary_color, DEFAULT_PRIMARY);
    const secondary = safeColor(branding.secondary_color, DEFAULT_SECONDARY);
    const logo = safeUrl(branding.logo_url);
    const buttonUrl = notice.button ? safeUrl(notice.button.url) : null;
    const header = storeName ?? 'Tu tienda';
    const footer = storeName ? `Mensaje enviado por ${storeName}.` : 'Mensaje enviado por tu tienda.';

    const lines = notice.lines.map((line) => `<p style="margin:0 0 12px;">${escapeHtml(line)}</p>`).join('');
    const button =
      notice.button && buttonUrl
        ? `<p style="text-align:center;margin:28px 0 8px;"><a href="${escapeHtml(buttonUrl)}" style="display:inline-block;background:${secondary};color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">${escapeHtml(singleLine(notice.button.label))}</a></p>`
        : '';
    const brand = logo
      ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(header)}" style="max-height:60px;">`
      : `<div style="color:#FFFFFF;font-size:20px;font-weight:700;">${escapeHtml(header)}</div>`;

    const html = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(title)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0;background-color:#F8FAFC;color:#1F2937;">
  <div style="max-width:600px;margin:24px auto;background-color:#FFFFFF;border-radius:12px;overflow:hidden;box-shadow:0 4px 6px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,${primary} 0%,${secondary} 100%);padding:28px 24px;text-align:center;">${brand}</div>
    <div style="padding:32px 28px;line-height:1.6;font-size:15px;color:#1F2937;">
      <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
      <h2 style="font-size:18px;margin:20px 0 12px;color:#1F2937;">${escapeHtml(title)}</h2>
      ${lines}${button}
      <hr style="border:none;border-top:1px solid #E5E7EB;margin:32px 0 20px;">
      <div style="color:#6B7280;font-size:13px;">${escapeHtml(footer)}</div>
    </div>
  </div>
</body>
</html>`;

    const text =
      `${greeting}\n\n${title}\n\n${notice.lines.join('\n')}` +
      (notice.button && buttonUrl ? `\n\n${singleLine(notice.button.label)}: ${buttonUrl}` : '') +
      `\n\n${footer}`;

    return { subject: storeName ? `${title} · ${storeName}` : title, html, text };
  }

  /** The address and name the emitter did not bring come from the customer's user. */
  private async resolveRecipient(request: CustomerNoticeRequest): Promise<TemplateRecipient> {
    const recipient = { ...request.recipient };
    const customerId = recipient.customer_id ?? request.context?.customer_id ?? null;
    if (!customerId || (recipient.email && recipient.phone && recipient.name)) return recipient;
    const user = await this.prisma.users.findUnique({
      where: { id: customerId },
      select: { email: true, phone: true, first_name: true, last_name: true },
    });
    if (!user) return recipient;
    return {
      ...recipient,
      customer_id: customerId,
      email: recipient.email || user.email,
      phone: recipient.phone || user.phone,
      name: recipient.name || [user.first_name, user.last_name].filter(Boolean).join(' ') || null,
    };
  }
}
