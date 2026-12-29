import { Inject, Injectable } from '@nestjs/common';
import { consentGranted } from '../customers/consent/customer-consent';
import { applyPendingOptOuts } from '../customers/crm/contact-link/link-conversation';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { S3Service } from '../../../common/services/s3.service';
import { OutboundCarouselCard } from '../../../messaging/interfaces/messaging.interface';
import { SERVICE_NOTICE_ORIGIN_PREFIX } from '../../../messaging/advertising-window';
import { CrmOutboundQueue } from '../../../messaging/queue/crm-outbound.queue';
import { normalizeE164 } from '../../../messaging/utils/sms.util';
import {
  buildWaTemplateSendParameters,
  normalizeWaTemplateBindings,
  waTemplateBindingTokens,
  waTemplateSendBlocker,
} from '../customers/crm/templates/whatsapp-templates';
import { TemplateTokenResolver, readTemplateToken } from './template-token-resolver.service';
import { signCarouselMedia, waTemplateStoredFiles } from './carousel-media';
import {
  TemplateDispatchRequest,
  TemplateDispatchResult,
  TemplateSender,
} from './template-flows.types';

/** Two events announcing the same fact (payment + paid order) send once. */
const DEDUPE_TTL_SECONDS = 24 * 60 * 60;
/** The queue sends within minutes; a week covers retries and backoff. */
const MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

/** `crm_messages.origin_key` of a WhatsApp «Enviar prueba» of a notification flow. */
export const NOTIFICATION_FLOW_TEST_ORIGIN_KEY = 'notification_flow_test';

interface HeaderMedia {
  format?: string;
  s3_key?: string;
  filename?: string;
}

/**
 * QUI-1132 · WhatsApp sender of the shared dispatcher
 * (CONTRATO-PLANTILLAS-FLUJOS). Fills every parameter Meta expects with the
 * recipient's real data (`TemplateTokenResolver`), then queues the message on
 * `crm-outbound`, so it gets the same retries, delivery/read statuses and
 * inbox history as any CRM message.
 *
 * It never sends when:
 * - the template is not APPROVED or uses something Vendix cannot fill
 *   (`waTemplateSendBlocker`);
 * - the recipient has no phone;
 * - the template is MARKETING and the customer opted out of WhatsApp in this
 *   store (on file, or with a «BAJA» in an earlier chat), or has no valid
 *   permission (Meta policy, Ley 1581);
 * - the same template already went to the same phone for the same record.
 */
@Injectable()
export class WhatsappTemplateSender implements TemplateSender {
  readonly channel = 'whatsapp' as const;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly tokens: TemplateTokenResolver,
    private readonly outbound: CrmOutboundQueue,
    private readonly s3: S3Service,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async send(request: TemplateDispatchRequest): Promise<TemplateDispatchResult> {
    const fail = (reason: string): TemplateDispatchResult => ({
      sent: false,
      channel: 'whatsapp',
      reason,
    });
    const { storeId } = request;

    const template = await this.prisma.crm_message_templates.findFirst({
      where: { id: request.templateId, store_id: storeId },
      select: {
        name: true,
        language: true,
        category: true,
        status: true,
        components: true,
        variable_bindings: true,
        header_media: true,
        is_active: true,
      },
    });
    if (!template) return fail('template_not_found');
    // QUI-1199 (D8): switched off in Plantillas.
    if (template.is_active === false) return fail('template_inactive');
    const media = (template.header_media ?? null) as HeaderMedia | null;
    if (
      template.status !== 'APPROVED' ||
      waTemplateSendBlocker(template.components, waTemplateStoredFiles(template.header_media))
    ) {
      return fail('template_not_sendable');
    }
    // Contract (QUI-1131): a send that needs some data (e.g. the check-in
    // link) only goes out with a template that actually uses it.
    if (request.required_tokens?.length) {
      const bound = waTemplateBindingTokens(normalizeWaTemplateBindings(template.variable_bindings));
      if (request.required_tokens.some((token) => !bound.includes(token))) {
        return fail('missing_required_token');
      }
    }

    let resolvedCustomerId =
      request.recipient.customer_id ?? request.context?.customer_id ?? null;
    if (!resolvedCustomerId && request.context?.order_id) {
      const order = await this.prisma.orders.findFirst({
        where: { id: request.context.order_id, store_id: storeId },
        select: { customer_id: true },
      });
      resolvedCustomerId = order?.customer_id ?? null;
    }
    const data = await this.tokens.resolve(storeId, {
      ...request.context,
      customer_id: resolvedCustomerId,
    });

    const phone = normalizeE164(
      request.recipient.phone || readTemplateToken(data, 'customer.phone'),
      this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57',
    );
    if (!phone) return fail('no_address');

    const consent = resolvedCustomerId
      ? await this.prisma.store_users.findFirst({
          where: { store_id: storeId, user_id: resolvedCustomerId },
          select: { whatsapp_consent: true },
        })
      : null;
    // QUI-1217 (CA1): an opt-out (keyword, button, form «No») only stops
    // MARKETING. Service templates (order, invoice, booking) keep arriving.
    if (template.category === 'MARKETING' && consent?.whatsapp_consent === 'opted_out') {
      return fail('opted_out');
    }
    // A test goes to an unverified profile phone: a MARKETING template needs
    // the explicit opt-in there too, so a test is never a marketing send.
    // QUI-1217 decision 7C: `unknown` follows UNKNOWN_CONSENT_COUNTS_AS for
    // real sends; a test still needs the explicit `opted_in`.
    const marketingAllowed = request.test
      ? consent?.whatsapp_consent === 'opted_in'
      : !!consent && consentGranted(consent.whatsapp_consent);
    if (template.category === 'MARKETING' && !marketingAllowed) {
      return fail('no_marketing_consent');
    }
    // The «BAJA» may only be in the messages of an earlier chat, linked or not.
    // A test goes to the phone of the staff member: it says nothing of the customer.
    if (template.category === 'MARKETING' && resolvedCustomerId && !request.test) {
      const optedOut = await applyPendingOptOuts(this.prisma, storeId, [
        { customer_id: resolvedCustomerId, address: phone },
      ]);
      if (optedOut.has(resolvedCustomerId)) return fail('opted_out');
    }

    const refs = request.context ?? {};
    const dedupeKey = [
      'tpl:wa',
      storeId,
      request.templateId,
      request.source ?? 'manual',
      refs.order_id ?? '',
      refs.booking_id ?? '',
      refs.lodging_reservation_id ?? '',
      refs.product_id ?? '',
      phone,
    ].join(':');
    const fresh = await this.redis.set(dedupeKey, '1', 'EX', DEDUPE_TTL_SECONDS, 'NX');
    if (fresh !== 'OK') return fail('duplicate');

    // A link button whose data this customer lacks would carry the fallback
    // phrase in its URL: a template of the notification flows is not sent
    // (the flow still sends its email). Assignments that existed before the
    // flows keep sending as they did (§7.1).
    const params = buildWaTemplateSendParameters(
      template.components,
      template.variable_bindings,
      (token) => readTemplateToken(data, token),
      { strict_links: request.strict_links === true },
    );
    if (params.missing_link) {
      await this.redis.del(dedupeKey).catch(() => undefined);
      return fail('missing_link_value');
    }
    let headerMedia: { type: string; url: string; filename?: string } | undefined;
    if (params.header_media) {
      const url = await this.s3
        .getPresignedUrl(String(media?.s3_key ?? ''), MEDIA_URL_TTL_SECONDS)
        .catch(() => null);
      if (!url) {
        await this.redis.del(dedupeKey).catch(() => undefined);
        return fail('media_unavailable');
      }
      headerMedia = { type: params.header_media.type, url, filename: media?.filename };
    }
    let carousel: OutboundCarouselCard[] | undefined;
    if (params.carousel) {
      const files = await signCarouselMedia(
        this.s3,
        template.header_media,
        params.carousel,
        MEDIA_URL_TTL_SECONDS,
      );
      if (!files) {
        await this.redis.del(dedupeKey).catch(() => undefined);
        return fail('media_unavailable');
      }
      carousel = params.carousel.map((card, i) => ({ ...card, header_media: files[i] }));
    }

    const conversation = await this.prisma.crm_conversations.upsert({
      where: {
        store_id_channel_contact_address: {
          store_id: storeId,
          channel: 'whatsapp',
          contact_address: phone,
        },
      },
      // A new conversation starts closed: an automatic message never floods
      // the inbox; the customer's reply reopens it.
      create: {
        store_id: storeId,
        // A test goes to the phone of the staff member asking: never tie it to a customer.
        customer_id: request.test ? null : resolvedCustomerId,
        channel: 'whatsapp',
        contact_address: phone,
        status: 'closed',
        closed_at: new Date(),
      },
      update: {},
      select: { id: true },
    });

    const message = await this.prisma.crm_messages.create({
      data: {
        store_id: storeId,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel: 'whatsapp',
        status: 'queued',
        template_name: template.name,
        template_language: template.language,
        template_variables: {
          variables: params.body,
          ...(headerMedia ? { header_media: headerMedia } : {}),
          ...(params.header_text ? { header_text: params.header_text } : {}),
          ...(params.buttons.length ? { buttons: params.buttons } : {}),
          ...(carousel ? { carousel } : {}),
          ...(params.limited_time_offer ? { limited_time_offer: params.limited_time_offer } : {}),
          // The chat may not be linked: the queue reads the opt-out of this
          // customer again if the message waits (QUI-1495).
          ...(resolvedCustomerId && !request.test ? { customer_id: resolvedCustomerId } : {}),
        } as Prisma.InputJsonValue,
        provider: 'meta_cloud',
        // «Enviar prueba» of a notification flow: a system message, labelled as
        // a test, so an agent reading the thread of that number never takes it
        // for a message to a customer.
        ...(request.test
          ? {
              is_automatic: true,
              origin: 'notification' as const,
              origin_key: NOTIFICATION_FLOW_TEST_ORIGIN_KEY,
              origin_name: 'Prueba de un aviso de la tienda',
            }
          : request.service_notice
            ? { origin_key: `${SERVICE_NOTICE_ORIGIN_PREFIX}${request.service_notice}`.slice(0, 80) }
            : {}),
      },
      select: { id: true },
    });
    await this.outbound.enqueue(message.id, { source: 'system:crm-mensajes' });
    return { sent: true, channel: 'whatsapp', provider_message_id: String(message.id) };
  }
}
