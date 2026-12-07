import { Injectable, OnModuleInit } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { EmailService } from '../../../../../email/email.service';
import {
  buildSampleEmailTemplateData,
  renderEmailTemplateText,
} from '../../../../../email/services/email-template-variables';
import {
  CampaignEmailRenderInput,
  CampaignEmailRenderResult,
  CampaignEmailRenderer,
  CampaignEmailRendererRegistry,
} from '../../../../../messaging/queue/campaign-email-renderer.registry';
import { EmailTemplateSender } from '../../../template-flows/email-template.sender';
import { TemplateTokenResolver } from '../../../template-flows/template-token-resolver.service';
import { CrmUnsubscribeService } from './crm-unsubscribe.service';

const stripHtml = (html: string): string =>
  html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*(br|\/p|\/div|\/tr|\/h[1-6]|\/li)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Appends `extra` right before `</body>` (or at the end when there is none). */
export function injectBeforeBodyEnd(html: string, extra: string): string {
  const index = html.search(/<\/body\s*>/i);
  return index === -1 ? html + extra : html.slice(0, index) + extra + html.slice(index);
}

/**
 * QUI-1131 · Email campaigns sent from a library template. Plugs into the
 * outbound worker (via {@link CampaignEmailRendererRegistry}) to render each
 * message with ITS recipient's real data, and sends the test email a person
 * asks for before launching a campaign.
 */
@Injectable()
export class CrmCampaignEmailService implements CampaignEmailRenderer, OnModuleInit {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly sender: EmailTemplateSender,
    private readonly tokens: TemplateTokenResolver,
    private readonly unsubscribe: CrmUnsubscribeService,
    private readonly registry: CampaignEmailRendererRegistry,
    private readonly email: EmailService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async render(input: CampaignEmailRenderInput): Promise<CampaignEmailRenderResult> {
    const assignment = await this.prisma.template_assignments.findFirst({
      where: {
        store_id: input.store_id,
        scope: 'campaign',
        scope_ref: String(input.campaign_id),
        channel: 'email',
        enabled: true,
      },
      select: { template_id: true },
    });
    if (!assignment) return null;
    // Marketing never leaves without its unsubscribe link: a recipient that
    // cannot get one is failed instead of mailed.
    if (!input.customer_id) return { ok: false, reason: 'no_unsubscribe_target' };

    const context = await this.campaignContext(input);
    const request = {
      storeId: input.store_id,
      channel: 'email' as const,
      templateId: assignment.template_id,
      recipient: { customer_id: input.customer_id, email: input.to },
      context,
      source: `campaign:${input.campaign_id}`,
    };
    const rendered = await RequestContextService.runIsolated(
      { store_id: input.store_id, is_super_admin: false, is_owner: false },
      () => this.sender.render(request),
    );
    if (!rendered.ok) return { ok: false, reason: rendered.reason };

    let subject = rendered.subject;
    if (input.subject) {
      subject = input.subject;
      if (input.subject.includes('{{')) {
        const data = await RequestContextService.runIsolated(
          { store_id: input.store_id, is_super_admin: false, is_owner: false },
          () => this.tokens.resolve(input.store_id, context),
        );
        subject = renderEmailTemplateText(input.subject, data);
      }
    }

    const pixel =
      `<img src="${this.unsubscribe.openUrl(input.message_id, input.store_id).replace(/&/g, '&amp;')}" ` +
      'width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">';
    let extra = '';
    let text = rendered.text?.trim() || stripHtml(rendered.html);
    const payload = {
      store_id: input.store_id,
      customer_id: input.customer_id,
      channel: 'email' as const,
    };
    extra += this.unsubscribe.htmlFooter(payload);
    text = this.unsubscribe.appendFooter(text, payload);
    extra += pixel;
    return { ok: true, subject, html: injectBeforeBodyEnd(rendered.html, extra), text };
  }

  /**
   * Token refs of a campaign recipient: the customer, the campaign coupon
   * (`{{promotion.*}}`) and the campaign segment (`{{customer.segment}}`).
   */
  private async campaignContext(input: CampaignEmailRenderInput) {
    const campaign = await this.prisma.crm_campaigns.findFirst({
      where: { id: input.campaign_id, store_id: input.store_id },
      select: { coupon_id: true, segment_id: true, segment_ids: true },
    });
    const segmentId = campaign?.segment_ids?.[0] ?? campaign?.segment_id ?? null;
    const segment = segmentId
      ? await this.prisma.crm_segments.findFirst({
          where: { id: segmentId, store_id: input.store_id },
          select: { name: true },
        })
      : null;
    return {
      customer_id: input.customer_id,
      coupon_id: campaign?.coupon_id ?? null,
      ...(segment?.name ? { extra: { customer: { segment: segment.name } } } : {}),
    };
  }

  /** Sends the template, with sample data, to the current user's own email. */
  async sendTest(templateId: number) {
    const context = RequestContextService.getContext();
    if (!context?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const user = context.user_id
      ? await this.prisma.users.findUnique({
          where: { id: context.user_id },
          select: { email: true },
        })
      : null;
    const to = user?.email?.trim();
    if (!to) throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_NO_TEST_RECIPIENT);

    const rendered = await this.sender.render({
      storeId: context.store_id,
      channel: 'email',
      templateId,
      recipient: { email: to },
      context: { extra: buildSampleEmailTemplateData() },
      source: 'campaign:test',
    });
    if (!rendered.ok) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID);
    }
    const result = await this.email.sendEmail(
      to,
      `[Prueba] ${rendered.subject}`,
      rendered.html,
      rendered.text,
      rendered.from,
    );
    if (!result.success) {
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_TEST_SEND_FAILED);
    }
    return { sent_to: to };
  }
}
