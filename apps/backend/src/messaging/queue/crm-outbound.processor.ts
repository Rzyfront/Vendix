import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import { S3Service } from '../../common/services/s3.service';
import { extractS3KeyFromUrl } from '../../common/helpers/s3-url.helper';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../common/context/request-context.service';
import { MessagingService } from '../messaging.service';
import {
  MessagingChannel,
  MessagingMediaType,
  OutboundMessage,
  OutboundCarouselCard,
  OutboundTemplate,
  SendResult,
} from '../interfaces/messaging.interface';
import {
  CRM_OUTBOUND_QUEUE,
  CrmOutboundJob,
  storeOutboundRate,
} from './crm-outbound.constants';
import {
  advertisingWaitsUntil,
  isAdvertisingMessage,
  waitedForAdvertisingHours,
} from '../advertising-window';
import { optedOutWhileWaiting } from '../../domains/store/customers/crm/contact-link/link-conversation';
import { CrmInboxEventsService } from '../events/crm-inbox-events.service';
import { CampaignEmailRendererRegistry } from './campaign-email-renderer.registry';

/** Complete on purpose: a new channel must say whether this queue delivers it. */
const SENDABLE_CHANNELS: Record<MessagingChannel, boolean> = {
  whatsapp: true,
  sms: true,
  email: true,
  loyalty_card: true,
};
/** The links of a message that waited longer than this are signed again. */
const FRESH_LINKS_MS = 30 * 60 * 1000;
const MEDIA_URL_TTL_SECONDS = 60 * 60;

/**
 * Delivers outbound `crm_messages` rows (PLAN-CRM §5.0).
 *
 * The row is claimed (`queued → sending`, guarded) before the provider is
 * called and every later update is guarded by `status = 'sending'`, so a
 * re-delivered job never sends twice nor overwrites a status the webhook
 * already advanced. A job that finds the row still `sending` means a previous
 * attempt died after calling the provider (worker crash, lost DB update): the
 * message may be out and charged, so it ends `failed/UNKNOWN` without being
 * resent. Retryable failures put the row back to `queued` and re-throw so
 * BullMQ applies the exponential backoff; the last attempt marks it `failed`.
 *
 * The limiter is global to the worker (BullMQ OSS has no per-group limits);
 * campaigns pace each store by delaying their jobs (`CrmCampaignDispatcher`).
 * Campaign messages travel as marketing, so `MessagingService` re-checks the
 * customer's consent right before sending.
 *
 * QUI-1495: advertising (campaigns and MARKETING templates) only leaves in the
 * legal hours, checked here on every attempt. Outside them the SAME job goes
 * back to the queue until the next opening, without spending an attempt, so
 * the message waits once and goes out once. Service messages never wait.
 * What waited reads the opt-out again before it goes out: campaigns do it in
 * `MessagingService`, the other WhatsApp marketing here.
 */
@Processor(CRM_OUTBOUND_QUEUE, {
  concurrency: 5,
  limiter: { max: 20, duration: 1000 },
})
export class CrmOutboundProcessor extends WorkerHost {
  private readonly logger = new Logger(CrmOutboundProcessor.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly messaging: MessagingService,
    private readonly events: CrmInboxEventsService,
    @Optional()
    private readonly emailRenderers?: CampaignEmailRendererRegistry,
    @Optional()
    private readonly s3?: S3Service,
  ) {
    super();
  }

  async process(job: Job<CrmOutboundJob>, token?: string): Promise<void> {
    const messageId = job.data.message_id;
    const message = await this.prisma.crm_messages.findUnique({
      where: { id: messageId },
      include: { conversation: true, campaign: { select: { status: true, name: true } } },
    });

    if (
      !message ||
      (message.status !== 'queued' && message.status !== 'sending') ||
      message.direction !== 'outbound' ||
      !SENDABLE_CHANNELS[message.channel as MessagingChannel]
    ) {
      this.logger.warn(
        `Skipping crm-outbound job for message ${messageId}: ${message ? `${message.direction}/${message.channel}/${message.status}` : 'not found'}`,
      );
      return;
    }

    // The card gives its benefit once however many times it is asked, so an
    // interrupted attempt is simply finished.
    const onCard = message.channel === 'loyalty_card';
    if (message.status === 'sending' && !onCard) {
      this.logger.warn(
        `crm-outbound message ${messageId} was left sending by an interrupted attempt; marking it failed without resending`,
      );
      const interrupted = await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'sending' },
        data: {
          status: 'failed',
          error_code: 'UNKNOWN',
          error_message:
            'The send was interrupted after reaching the provider; it may have been delivered and is not resent',
          failed_at: new Date(),
        },
      });
      if (interrupted.count > 0) await this.notify(message, 'failed');
      return;
    }

    if (message.campaign?.status === 'cancelled') {
      await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'queued' },
        data: {
          status: 'failed',
          error_code: 'CAMPAIGN_CANCELLED',
          error_message: 'La campaña se canceló antes del envío',
          failed_at: new Date(),
        },
      });
      return;
    }

    // The benefit is given at once; its notice waits for the hours of the store.
    if (!onCard) await this.waitForAdvertisingHours(job, message, token);

    if (await this.optedOutMeanwhile(message)) {
      const stopped = await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'queued' },
        data: {
          status: 'failed',
          error_code: 'OPTED_OUT',
          error_message: 'The customer opted out while the message waited for the legal hours',
          failed_at: new Date(),
        },
      });
      if (stopped.count > 0) await this.notify(message, 'failed');
      return;
    }

    // QUI-1131: a campaign email with a library template is rendered with
    // THIS recipient's data right before sending. Done before the claim, so a
    // transient error just retries the job; a template that is gone fails the
    // message (never an empty email).
    const rendered = await this.renderCampaignEmail(message);
    if (rendered && !rendered.ok) {
      const unavailable = await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'queued' },
        data: {
          status: 'failed',
          error_code: 'template_unavailable',
          error_message: `La plantilla de correo de la campaña no está disponible (${rendered.reason})`,
          failed_at: new Date(),
        },
      });
      if (unavailable.count > 0) await this.notify(message, 'failed');
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;
    const isLastAttempt = job.attemptsMade + 1 >= maxAttempts;

    // Before the claim: if the link cannot be signed, the job just retries.
    // The last attempt says it failed: nothing else would move the message.
    let media: unknown;
    try {
      media = await this.signStoredMedia(message.media);
    } catch (error) {
      if (!isLastAttempt) throw error;
      this.logger.error(
        `crm-outbound message ${messageId}: its file could not be signed: ${(error as Error)?.message}`,
      );
      const unsigned = await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'queued' },
        data: {
          status: 'failed',
          error_code: 'MEDIA_UNAVAILABLE',
          error_message: 'No pudimos abrir el archivo para enviarlo. Adjúntalo y envíalo de nuevo.',
          failed_at: new Date(),
        },
      });
      if (unsigned.count > 0) await this.notify(message, 'failed');
      return;
    }

    const claimed = await this.prisma.crm_messages.updateMany({
      where: { id: messageId, status: onCard ? { in: ['queued', 'sending'] } : 'queued' },
      data: { status: 'sending' },
    });
    if (claimed.count === 0) {
      this.logger.warn(
        `Skipping crm-outbound job for message ${messageId}: already claimed`,
      );
      return;
    }

    const outbound = this.toOutbound({ ...message, media });
    await this.renewLinks(outbound, message.created_at);
    this.renewOffer(outbound, message.created_at);
    if (rendered?.ok) {
      outbound.html = rendered.html;
      outbound.body = rendered.text;
      outbound.subject = rendered.subject;
    }
    const result = await RequestContextService.runIsolated(
      { store_id: message.store_id, is_super_admin: false, is_owner: false },
      () => this.messaging.send(outbound),
    );

    if (result.status === 'sent') {
      const sent = await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'sending' },
        data: {
          status: 'sent',
          provider: result.provider,
          provider_message_id: result.provider_message_id ?? null,
          ...(result.cost_amount !== undefined
            ? { cost_amount: result.cost_amount }
            : {}),
          sent_at: new Date(),
          error_code: null,
          error_message: null,
          // r7 H3: the reason of a failed attempt (QUI-1198 recorder) goes too.
          // On the card it tells why its notice did not sound: it may be there already.
          ...(onCard ? {} : { status_reason_code: null }),
        },
      });
      if (sent.count > 0) {
        await this.notify(message, 'sent');
        return;
      }
      // r9 H4: a provider event (matched by the RFC Message-ID the email
      // capture stored) may move the row past `sending` before this update.
      // The status it reached stays; the row still gains the provider id and
      // the send date it would otherwise lose.
      await this.prisma.crm_messages.updateMany({
        where: {
          id: messageId,
          status: { in: ['delivered', 'bounced', 'read'] },
          sent_at: null,
        },
        data: {
          provider: result.provider,
          provider_message_id: result.provider_message_id ?? null,
          sent_at: new Date(),
        },
      });
      return;
    }

    const errorMessage = this.errorMessage(result);

    if (result.retryable && !isLastAttempt) {
      await this.prisma.crm_messages.updateMany({
        where: { id: messageId, status: 'sending' },
        data: {
          status: 'queued',
          error_code: result.error_code ?? 'UNKNOWN',
          error_message: errorMessage,
        },
      });
      throw new Error(
        `crm-outbound ${messageId}: ${result.error_code} (retryable)`,
      );
    }

    const failed = await this.prisma.crm_messages.updateMany({
      where: { id: messageId, status: 'sending' },
      data: {
        status: 'failed',
        error_code: result.error_code ?? 'UNKNOWN',
        error_message: errorMessage,
        failed_at: new Date(),
      },
    });
    if (failed.count > 0) await this.notify(message, 'failed');
  }

  /**
   * Puts advertising back in the queue until the legal hours open. What waits
   * of one campaign keeps its order and pace, so it does not leave all at once.
   */
  private async waitForAdvertisingHours(
    job: Job<CrmOutboundJob>,
    message: Parameters<typeof isAdvertisingMessage>[1] & { id: number },
    token?: string,
  ): Promise<void> {
    const opensAt = advertisingWaitsUntil();
    if (!opensAt || !(await isAdvertisingMessage(this.prisma, message))) return;
    const ahead = message.campaign_id
      ? await this.prisma.crm_messages.count({
          where: {
            campaign_id: message.campaign_id,
            status: 'queued',
            id: { lt: message.id },
          },
        })
      : 0;
    const rate = storeOutboundRate(process.env.CRM_OUTBOUND_RATE_PER_STORE);
    await job.moveToDelayed(opensAt.getTime() + Math.floor(ahead / rate) * 1000, token);
    this.logger.log(
      `crm-outbound message ${message.id} is advertising outside the legal hours; it waits until ${opensAt.toISOString()}`,
    );
    throw new DelayedError();
  }

  /** WhatsApp marketing outside a campaign, created before the hours opened: is it still allowed? */
  private async optedOutMeanwhile(
    message: Parameters<typeof isAdvertisingMessage>[1] & {
      conversation_id: number;
      created_at?: Date | null;
      template_variables: unknown;
      conversation: { contact_address: string; customer_id: number | null };
    },
  ): Promise<boolean> {
    if (message.campaign_id || message.channel !== 'whatsapp') return false;
    if (!message.created_at || !waitedForAdvertisingHours(message.created_at)) return false;
    if (!(await isAdvertisingMessage(this.prisma, message))) return false;
    const recipient = Number(
      (message.template_variables as { customer_id?: unknown } | null)?.customer_id,
    );
    return optedOutWhileWaiting(this.prisma, {
      store_id: message.store_id,
      conversation_id: message.conversation_id,
      address: message.conversation.contact_address,
      customer_ids: [recipient || null, message.conversation.customer_id],
      since: message.created_at,
    });
  }

  /** The countdown of an offer runs from the send, not from the wait before it. */
  private renewOffer(outbound: OutboundMessage, createdAt?: Date | null): void {
    const offer = outbound.template?.limited_time_offer;
    if (!offer || !createdAt || !waitedForAdvertisingHours(createdAt)) return;
    offer.expiration_time_ms += Date.now() - new Date(createdAt).getTime();
  }

  /** A message that waited for the legal hours carries file links that may have expired. */
  private async renewLinks(outbound: OutboundMessage, createdAt?: Date | null): Promise<void> {
    const template = outbound.template;
    if (!this.s3 || !template || !createdAt) return;
    if (Date.now() - new Date(createdAt).getTime() < FRESH_LINKS_MS) return;
    const files = [
      template.header_media,
      ...(template.carousel ?? []).map((card) => card.header_media),
    ];
    for (const file of files) {
      if (!file?.url.includes('X-Amz-Signature=')) continue;
      const key = extractS3KeyFromUrl(file.url);
      if (!key || key.startsWith('http')) continue;
      // Without a new link the old one is still tried.
      file.url = await this.s3
        .getPresignedUrl(key, MEDIA_URL_TTL_SECONDS)
        .catch(() => file.url);
    }
  }

  /**
   * QUI-1524 · A file sent from the inbox is stored by its S3 key; the link
   * Meta downloads is signed here, so it never expires in the queue.
   */
  private async signStoredMedia(media: unknown): Promise<unknown> {
    if (!Array.isArray(media)) return media;
    return Promise.all(
      media.map(async (item: { s3_key?: unknown; url?: unknown } | null) => {
        if (typeof item?.s3_key !== 'string' || item.url) return item;
        // Never send the caption alone as if the file had gone out.
        if (!this.s3) throw new Error('crm-outbound: storage is not available to sign the file');
        return { ...item, url: await this.s3.getPresignedUrl(item.s3_key, MEDIA_URL_TTL_SECONDS) };
      }),
    );
  }

  private async renderCampaignEmail(message: {
    id: number;
    store_id: number;
    channel: string;
    subject?: string | null;
    campaign_id?: number | null;
    conversation: { contact_address: string; customer_id: number | null };
  }) {
    const renderer = this.emailRenderers?.get();
    if (!renderer || message.channel !== 'email' || !message.campaign_id) {
      return null;
    }
    return renderer.render({
      message_id: message.id,
      campaign_id: message.campaign_id,
      store_id: message.store_id,
      customer_id: message.conversation.customer_id,
      to: message.conversation.contact_address,
      subject: message.subject ?? null,
    });
  }

  /** Tells the open inboxes; the messages of a card are not in them. */
  private async notify(
    message: {
      id: number;
      channel: string;
      store_id: number;
      conversation_id: number;
      conversation: { assigned_user_id: number | null };
    },
    status: 'sent' | 'failed',
  ): Promise<void> {
    if (message.channel === 'loyalty_card') return;
    await this.events.publish({
      type: 'crm.message',
      store_id: message.store_id,
      conversation_id: message.conversation_id,
      assigned_user_id: message.conversation.assigned_user_id,
      message_id: message.id,
      status,
      direction: 'outbound',
    });
  }

  private toOutbound(message: {
    id: number;
    store_id: number;
    channel: string;
    body: string | null;
    subject?: string | null;
    campaign_id?: number | null;
    campaign?: { name: string } | null;
    template_name: string | null;
    template_language: string | null;
    template_variables: unknown;
    media: unknown;
    conversation: {
      contact_address: string;
      last_inbound_at: Date | null;
      customer_id: number | null;
    };
  }): OutboundMessage {
    const outbound: OutboundMessage = {
      store_id: message.store_id,
      channel: message.channel as OutboundMessage['channel'],
      to: message.conversation.contact_address,
      customer_id: message.conversation.customer_id,
      idempotency_key: String(message.id),
      crm_message_id: message.id,
    };
    if (message.body) outbound.body = message.body;
    if (message.subject) outbound.subject = message.subject;
    if (message.campaign_id) {
      outbound.marketing = true;
      outbound.campaign_id = message.campaign_id;
      outbound.campaign_name = message.campaign?.name ?? null;
    }
    if (message.channel === 'whatsapp') {
      outbound.last_inbound_at = message.conversation.last_inbound_at;
    }

    if (message.template_name) {
      outbound.template = this.toTemplate(
        message.template_name,
        message.template_language,
        message.template_variables,
      );
    }

    const media = Array.isArray(message.media) ? message.media : [];
    const sendable = media.filter(
      (
        item,
      ): item is { type: MessagingMediaType; url: string; filename?: string; voice?: unknown } =>
        !!item && typeof item.url === 'string' && typeof item.type === 'string',
    );
    if (sendable.length) {
      outbound.media = sendable.map(({ type, url, filename, voice }) => ({
        type,
        url,
        ...(filename ? { filename } : {}),
        ...(voice === true ? { voice } : {}),
      }));
    }
    return outbound;
  }

  /**
   * `template_variables` is either `string[]` or
   * `{ variables, header_media, header_text, buttons, carousel, limited_time_offer }`,
   * plus the `customer_id` it is for, which only `optedOutMeanwhile` reads.
   */
  private toTemplate(
    name: string,
    language: string | null,
    stored: unknown,
  ): OutboundTemplate {
    const template: OutboundTemplate = {
      name,
      language: language || 'es',
      variables: [],
    };
    if (Array.isArray(stored)) {
      template.variables = stored.map(String);
    } else if (stored && typeof stored === 'object') {
      const value = stored as {
        variables?: unknown;
        header_media?: OutboundTemplate['header_media'];
        header_text?: unknown;
        buttons?: unknown;
        carousel?: unknown;
        limited_time_offer?: { expiration_time_ms?: unknown } | null;
      };
      if (Array.isArray(value.variables))
        template.variables = value.variables.map(String);
      if (value.header_media?.url) template.header_media = value.header_media;
      if (typeof value.header_text === 'string' && value.header_text) {
        template.header_text = value.header_text;
      }
      if (Array.isArray(value.buttons)) {
        template.buttons = value.buttons
          .filter(
            (b): b is { index: number; sub_type: 'url' | 'copy_code'; value: string } =>
              !!b &&
              Number.isInteger((b as { index?: unknown }).index) &&
              ['url', 'copy_code'].includes(String((b as { sub_type?: unknown }).sub_type)) &&
              typeof (b as { value?: unknown }).value === 'string',
          )
          .map((b) => ({ index: b.index, sub_type: b.sub_type, value: b.value }));
      }
      if (Array.isArray(value.carousel) && value.carousel.length) {
        template.carousel = value.carousel.map((raw) => toCarouselCard(raw));
      }
      const expiration = Number(value.limited_time_offer?.expiration_time_ms);
      if (Number.isFinite(expiration) && expiration > 0) {
        template.limited_time_offer = { expiration_time_ms: expiration };
      }
    }
    return template;
  }

  private errorMessage(result: SendResult): string {
    const prefix = result.provider_error_code
      ? `[${result.provider_error_code}] `
      : '';
    return `${prefix}${result.error_message ?? ''}`.trim();
  }
}

/** One stored carousel card, as queued by the template senders. */
function toCarouselCard(raw: unknown): OutboundCarouselCard {
  const card = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const media = (card.header_media ?? {}) as { type?: unknown; url?: unknown };
  return {
    card_index: Number(card.card_index) || 0,
    header_media: { type: media.type === 'video' ? 'video' : 'image', url: String(media.url ?? '') },
    body: (Array.isArray(card.body) ? card.body : []).map(String),
    buttons: (Array.isArray(card.buttons) ? card.buttons : [])
      .filter(
        (b): b is { index: number; sub_type: 'quick_reply' | 'url'; value: string } =>
          !!b &&
          Number.isInteger((b as { index?: unknown }).index) &&
          ['quick_reply', 'url'].includes(String((b as { sub_type?: unknown }).sub_type)) &&
          typeof (b as { value?: unknown }).value === 'string',
      )
      .map((b) => ({ index: b.index, sub_type: b.sub_type, value: b.value })),
  };
}
