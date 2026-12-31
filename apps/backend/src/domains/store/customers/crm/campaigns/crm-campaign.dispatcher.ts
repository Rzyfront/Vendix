import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { AuditService } from '../../../../../common/audit/audit.service';
import { CrmOutboundQueue } from '../../../../../messaging/queue/crm-outbound.queue';
import { storeOutboundRate } from '../../../../../messaging/queue/crm-outbound.constants';
import {
  advertisingDateText,
  advertisingOpenedAt,
  advertisingWaitsUntil,
  nextAdvertisingTime,
} from '../../../../../messaging/advertising-window';
import { S3Service } from '../../../../../common/services/s3.service';
import { TemplateTokenResolver } from '../../../template-flows/template-token-resolver.service';
import { TemplateAssignmentsService } from '../../../template-flows/template-assignments.service';
import { signCarouselMedia, waTemplateStoredFiles } from '../../../template-flows/carousel-media';
import { OutboundCarouselCard } from '../../../../../messaging/interfaces/messaging.interface';
import {
  buildWaTemplateSendParameters,
  waTemplateSendBlocker,
} from '../templates/whatsapp-templates';
import {
  CAMPAIGN_CHANNEL_TRAITS,
  CAMPAIGN_TOKENS,
  CampaignChannel,
  CampaignRecipient,
  PROVIDER_BY_CAMPAIGN_CHANNEL,
  renderPlaceholders,
} from './crm-campaign-audience';
import {
  CRM_CAMPAIGN_DISPATCH_EVENT,
  CampaignContent,
  CrmCampaignsService,
} from './crm-campaigns.service';
import { campaignCustomerTokens, campaignStoreTokens } from './campaign-recipient-tokens';
import { CrmUnsubscribeService } from './crm-unsubscribe.service';
import { pickCampaignTemplate } from './campaign-template-pick';
import { applyPendingOptOuts, linkConversationToCustomer } from '../contact-link/link-conversation';
import { NotificationsService } from '../../../notifications/notifications.service';
import {
  CRM_CAMPAIGN_RETRY_EVENT,
  type CampaignRetryEvent,
} from './crm-campaign-history.service';
import { CAMPAIGN_COST_DRIFT, prizesGrew } from './campaign-cost';
import { campaignSenders } from './campaign-senders';
import { campaignFailureText, RETRY_FAILURES } from './campaign-failure-text';

const LOCK_TTL_SECONDS = 15 * 60;
/**
 * QUI-1482: the queue finishes a campaign (pacing and retries included) long
 * before this. A message still open after it lost its job (worker killed,
 * queue emptied): it ends failed with its reason and is never sent late.
 */
export const CAMPAIGN_STUCK_MS = 6 * 60 * 60 * 1000;
const BATCH = 20;
/** What a «Tarjeta de fidelidad» campaign gives (QUI-1492). */
const WITH_BENEFIT = {
  loyalty_benefit: { select: { kind: true, starts_at: true, ends_at: true, coupon_id: true } },
} as const;
/** Whether a channel only leaves in the legal hours of advertising. */
const inAdvertisingHours = (channel: string) =>
  CAMPAIGN_CHANNEL_TRAITS[channel as CampaignChannel]?.advertising_hours !== false;
/** The queue sends within minutes; a week covers retries and backoff. */
const MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * QUI-1132: what a WhatsApp campaign sends besides the body variables the
 * owner set: header text, header file and button parameters, each filled
 * with the recipient's data from the template's own bindings.
 */
/** Why a WhatsApp campaign cannot start, and the reason its audit records. */
type TemplatePartFailure = 'switch_off' | 'template_unavailable' | 'media_unavailable';
const TEMPLATE_PART_FAILURES: Record<TemplatePartFailure, keyof typeof RETRY_FAILURES> = {
  switch_off: 'crm_campaign_whatsapp_switch_off',
  template_unavailable: 'crm_campaign_template_unavailable',
  media_unavailable: 'crm_campaign_template_media_unavailable',
};

interface CampaignTemplateParts {
  components: unknown;
  variable_bindings: unknown;
  header_media: { type: string; url: string; filename?: string } | null;
  /** Carousel: the signed file of each card, by card. */
  card_media: OutboundCarouselCard['header_media'][] | null;
}

/**
 * Turns confirmed campaigns into outbound messages (PLAN-CRM §4.7).
 *
 * - Starts scheduled campaigns when their time comes.
 * - Materializes a sending campaign once: re-reads the segment and the
 *   consents (an opt-out since the estimate is excluded), creates one
 *   `crm_messages` row per recipient and enqueues it on `crm-outbound`,
 *   spaced to `CRM_OUTBOUND_RATE_PER_STORE` messages per second.
 * - Closes the campaign when no message is left queued.
 * - Advertising only leaves in the legal hours (QUI-1495): a send scheduled
 *   outside them moves to the next opening and who confirmed it is told. The
 *   outbound worker checks the hours again for every message.
 *
 * Materializing is idempotent: a crash halfway re-runs and skips recipients
 * that already have their message, and the queue dedupes by message id.
 * Runs without a request context, so every write names its store; the
 * segment is evaluated inside an isolated context of the campaign's store.
 */
@Injectable()
export class CrmCampaignDispatcher {
  private readonly logger = new Logger(CrmCampaignDispatcher.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly campaigns: CrmCampaignsService,
    private readonly outbound: CrmOutboundQueue,
    private readonly unsubscribe: CrmUnsubscribeService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly tokens: TemplateTokenResolver,
    private readonly s3: S3Service,
    private readonly assignments: TemplateAssignmentsService,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(CRM_CAMPAIGN_DISPATCH_EVENT, { async: true })
  async onDispatch(event: { campaign_id: number }): Promise<void> {
    try {
      await this.dispatch(event.campaign_id, new Date());
    } catch (error) {
      // The cron picks it up again on its next run.
      this.logger.error(
        `Campaign ${event.campaign_id} dispatch failed: ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * Sends again the messages «Reintentar fallidos» put back in the queue
   * (QUI-1482). They keep their row, address and text; only the files of the
   * template are signed again, because their links expire.
   */
  @OnEvent(CRM_CAMPAIGN_RETRY_EVENT, { async: true })
  async onRetry(event: CampaignRetryEvent): Promise<void> {
    try {
      await this.requeue(event, new Date());
    } catch (error) {
      this.logger.error(
        `Campaign ${event.campaign_id} retry failed: ${(error as Error)?.message}`,
      );
      // The worker skips a message that is no longer queued, so nothing that
      // did get its job is sent after being told as failed.
      await this.endRetry(event, 'ENQUEUE_FAILED', 'El mensaje no alcanzó a salir').catch(
        () => undefined,
      );
    }
  }

  @Cron('* * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run(new Date());
    } catch (error) {
      this.logger.error(`CRM campaign dispatcher failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  async run(now: Date): Promise<void> {
    await this.moveToLegalHours(now);
    const due = await this.prisma.crm_campaigns.findMany({
      where: { status: 'scheduled', scheduled_at: { lte: now } },
      select: { id: true },
      orderBy: { scheduled_at: 'asc' },
      take: BATCH,
    });
    for (const { id } of due) {
      await this.prisma.crm_campaigns.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'sending', started_at: now },
      });
    }

    const pending = await this.prisma.crm_campaigns.findMany({
      where: { status: 'sending', recipients_total: 0 },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BATCH,
    });
    for (const { id } of pending) {
      try {
        await this.dispatch(id, now);
      } catch (error) {
        this.logger.error(`Campaign ${id} dispatch failed: ${(error as Error)?.message}`);
      }
    }

    const active = await this.prisma.crm_campaigns.findMany({
      where: { status: 'sending', recipients_total: { gt: 0 } },
      select: { id: true, channel: true, started_at: true, finished_at: true },
      orderBy: { updated_at: 'asc' },
      take: BATCH * 5,
    });
    for (const { id, channel, started_at, finished_at } of active) {
      // A send reopened by a retry keeps in `finished_at` when it was reopened.
      const since = finished_at ?? started_at;
      // What waits for the legal hours is not lost: only time inside them counts.
      const openedAt = inAdvertisingHours(channel) ? advertisingOpenedAt(now) : (since ?? null);
      if (
        since &&
        openedAt &&
        now.getTime() - Math.max(since.getTime(), openedAt.getTime()) > CAMPAIGN_STUCK_MS
      ) {
        await this.closeStuck(id, now);
      }
      await this.refresh(id, now);
    }
  }

  /**
   * Sends scheduled for a moment when advertising may not go out (saved before
   * QUI-1495, or whose hours closed before they could start) move to the next
   * opening. Each move is told once: only the run that changed the date tells.
   */
  private async moveToLegalHours(now: Date): Promise<void> {
    const scheduled = await this.prisma.crm_campaigns.findMany({
      where: { status: 'scheduled', scheduled_at: { not: null } },
      select: { id: true, store_id: true, channel: true, scheduled_at: true, created_by_user_id: true },
    });
    for (const campaign of scheduled) {
      if (!inAdvertisingHours(campaign.channel)) continue;
      const from = campaign.scheduled_at as Date;
      const wanted = from > now ? from : now;
      const target = nextAdvertisingTime(wanted);
      if (target.getTime() === wanted.getTime()) continue;
      try {
        const moved = await this.prisma.crm_campaigns.updateMany({
          where: { id: campaign.id, status: 'scheduled', scheduled_at: from },
          data: { scheduled_at: target },
        });
        if (moved.count === 0) continue;
        await this.audit.log({
          userId: campaign.created_by_user_id ?? undefined,
          storeId: campaign.store_id,
          action: 'CUSTOM',
          resource: 'crm_campaigns',
          resourceId: campaign.id,
          metadata: {
            reason: 'crm_campaign_moved_to_legal_hours',
            from: from.toISOString(),
            scheduled_at: target.toISOString(),
          },
        });
        await this.notifySender(campaign.id, (name) => [
          `La campaña «${name}» cambió de hora`,
          `La ley no permite enviar publicidad a la hora que tenía. Saldrá el ${advertisingDateText(target)}, hora de Colombia. Puedes cambiar la fecha o cancelarla.`,
        ]);
      } catch (error) {
        this.logger.error(
          `Campaign ${campaign.id} not moved to the legal hours: ${(error as Error)?.message}`,
        );
      }
    }
  }

  /** Returns how many messages were enqueued. */
  async dispatch(campaignId: number, now: Date): Promise<number> {
    const lockKey = `crm:campaign:dispatch:${campaignId}`;
    const locked = await this.redis.set(lockKey, '1', 'EX', LOCK_TTL_SECONDS, 'NX');
    if (locked !== 'OK') return 0;
    try {
      return await this.materialize(campaignId, now);
    } finally {
      await this.redis.del(lockKey).catch(() => undefined);
    }
  }

  /** Ends the messages whose job was lost, so the campaign can close with every reason. */
  private async closeStuck(campaignId: number, now: Date): Promise<void> {
    await this.prisma.crm_messages.updateMany({
      where: { campaign_id: campaignId, status: 'queued' },
      data: {
        status: 'failed',
        error_code: 'ENQUEUE_FAILED',
        error_message: 'El mensaje no alcanzó a salir',
        failed_at: now,
      },
    });
    await this.prisma.crm_messages.updateMany({
      where: { campaign_id: campaignId, status: 'sending' },
      data: {
        status: 'failed',
        error_code: 'UNKNOWN',
        error_message: 'El proveedor no confirmó si lo recibió; no se reenvía',
        failed_at: now,
      },
    });
  }

  /**
   * Recounts the funnel and closes the campaign once no message is open. A
   * message the worker already claimed (`sending`) is still open: closing with
   * it left the campaign «Enviada» with 0 sent and 0 failed (QUI-1482).
   */
  async refresh(campaignId: number, now: Date): Promise<void> {
    const grouped = await this.prisma.crm_messages.groupBy({
      by: ['status'],
      where: { campaign_id: campaignId },
      _count: { _all: true },
    });
    const count = (statuses: string[]) =>
      grouped
        .filter((row) => statuses.includes(row.status))
        .reduce((sum, row) => sum + row._count._all, 0);
    const open = count(['queued', 'sending']);
    const sent = count(['sent', 'delivered', 'read']);
    // A bounce (QUI-1198 delivery events) left the provider but never reached
    // the recipient: it counts as failed, never silently drops off both totals.
    const failed = count(['failed', 'bounced']);

    const data: Prisma.crm_campaignsUpdateManyMutationInput = {
      recipients_sent: sent,
      recipients_failed: failed,
    };
    if (open === 0) {
      data.status = sent === 0 && failed > 0 ? 'failed' : 'sent';
      data.finished_at = now;
    }
    const saved = await this.prisma.crm_campaigns.updateMany({
      where: { id: campaignId, status: 'sending' },
      data,
    });
    if (open === 0 && saved.count > 0) await this.notifyFinished(campaignId, { sent, failed });
  }

  /** Tells who confirmed the send that it ended; the notice opens its result. */
  private notifyFinished(
    campaignId: number,
    result: { sent: number; failed: number } | { reason: string },
  ): Promise<void> {
    const people = (count: number) => `${count} ${count === 1 ? 'cliente' : 'clientes'}`;
    return this.notifySender(campaignId, (name) =>
      'reason' in result
        ? [`La campaña «${name}» no salió`, result.reason]
        : result.sent === 0
          ? [`La campaña «${name}» falló`, `No le llegó a nadie: ${people(result.failed)} con falla.`]
          : [
              `Terminó el envío de «${name}»`,
              `Salió para ${people(result.sent)}${result.failed ? ` y falló para ${result.failed}` : ''}.`,
            ],
    );
  }

  /** A notice to who confirmed the send, in the flow of its result; never throws. */
  private async notifySender(
    campaignId: number,
    text: (name: string) => [title: string, body: string],
  ): Promise<void> {
    try {
      const campaign = await this.prisma.crm_campaigns.findUnique({
        where: { id: campaignId },
        select: { id: true, store_id: true, name: true, created_by_user_id: true },
      });
      if (!campaign) return;
      const senders = await campaignSenders(this.prisma, campaign.store_id, [campaign], {
        includeRetries: true,
      });
      const userId = senders.get(campaignId)?.id;
      if (!userId) return;
      const [title, body] = text(campaign.name);
      await this.notifications.sendToUser(
        campaign.store_id,
        userId,
        'crm_campaign_finished',
        title,
        body,
        { url: `/admin/customers/segments?envio=${campaignId}`, campaign_id: campaignId },
      );
    } catch (error) {
      this.logger.warn(`Campaign ${campaignId} notice not sent: ${(error as Error)?.message}`);
    }
  }

  private async requeue(event: CampaignRetryEvent, now: Date): Promise<void> {
    const campaign = await this.prisma.crm_campaigns.findUnique({
      where: { id: event.campaign_id },
      include: WITH_BENEFIT,
    });
    if (!campaign || campaign.status !== 'sending') return;
    const content = this.campaigns.contentFromCampaign({
      ...campaign,
      // Its segments may be gone: the recipients are already its messages.
      segment_ids: campaign.segment_ids?.length ? campaign.segment_ids : [campaign.segment_id ?? 0],
    });
    let messages = await this.prisma.crm_messages.findMany({
      where: { id: { in: event.message_ids }, campaign_id: campaign.id, status: 'queued' },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        template_variables: true,
        conversation: { select: { customer_id: true, contact_address: true } },
      },
    });
    let parts: CampaignTemplateParts | null = null;
    if (CAMPAIGN_CHANNEL_TRAITS[content.channel].meta_template) {
      const optedOut = await applyPendingOptOuts(
        this.prisma,
        campaign.store_id,
        messages.flatMap(({ conversation }) =>
          conversation.customer_id
            ? [{ customer_id: conversation.customer_id, address: conversation.contact_address }]
            : [],
        ),
      );
      const out = messages.filter((row) => optedOut.has(row.conversation.customer_id ?? 0));
      if (out.length) {
        await this.endRetry(
          { ...event, message_ids: out.map((row) => row.id) },
          'OPTED_OUT',
          'El cliente se dio de baja',
        );
        messages = messages.filter((row) => !out.includes(row));
      }
      if (content.template_name) {
        const loaded = await this.templateParts(campaign, content);
        if (typeof loaded === 'string') {
          await this.endRetry(
            event,
            'template_unavailable',
            RETRY_FAILURES[TEMPLATE_PART_FAILURES[loaded]],
          );
          return;
        }
        parts = loaded;
      }
    }
    const rate = this.ratePerStore();
    const wait = inAdvertisingHours(content.channel) ? this.legalWaitMs(now) : 0;
    for (const [index, message] of messages.entries()) {
      const variables = withFreshFiles(message.template_variables, parts);
      if (variables) {
        await this.prisma.crm_messages.updateMany({
          where: { id: message.id, status: 'queued' },
          data: { template_variables: variables },
        });
      }
      await this.outbound.enqueue(message.id, {
        delayMs: wait + Math.floor(index / rate) * 1000,
        source: 'system:crm-campanas',
        attempt: event.attempt,
      });
    }
    this.logger.log(
      `Campaign ${campaign.id}: ${messages.length} failed messages queued again at ${now.toISOString()}`,
    );
  }

  private async endRetry(
    event: Pick<CampaignRetryEvent, 'campaign_id' | 'message_ids'>,
    error_code: string,
    error_message: string,
  ): Promise<void> {
    await this.prisma.crm_messages.updateMany({
      where: {
        id: { in: event.message_ids },
        campaign_id: event.campaign_id,
        status: 'queued',
      },
      data: { status: 'failed', error_code, error_message, failed_at: new Date() },
    });
  }

  private async materialize(campaignId: number, now: Date): Promise<number> {
    const campaign = await this.prisma.crm_campaigns.findUnique({
      where: { id: campaignId },
      include: WITH_BENEFIT,
    });
    if (!campaign || campaign.status !== 'sending' || campaign.recipients_total > 0) {
      return 0;
    }

    const context = {
      store_id: campaign.store_id,
      user_id: campaign.created_by_user_id ?? undefined,
      is_super_admin: false,
      is_owner: false,
    };
    let content: CampaignContent;
    let evaluated: Awaited<ReturnType<CrmCampaignsService['evaluate']>>;
    try {
      content = this.campaigns.contentFromCampaign(campaign);
      evaluated = await RequestContextService.runIsolated(context, () =>
        this.campaigns.evaluate(content, now),
      );
    } catch (error) {
      await this.fail(campaign, 'crm_campaign_invalid', (error as Error)?.message);
      return 0;
    }

    const { estimate, audience, store_name } = evaluated;
    if (estimate.exceeds_max_recipients) {
      await this.fail(campaign, 'crm_campaign_too_many_recipients');
      return 0;
    }
    const confirmed = Number(campaign.estimated_cost ?? 0);
    if (estimate.estimated_cost > confirmed * (1 + CAMPAIGN_COST_DRIFT) + 0.0001) {
      await this.fail(campaign, 'crm_campaign_cost_drift', undefined, {
        confirmed_cost: confirmed,
        estimated_cost: estimate.estimated_cost,
      });
      return 0;
    }
    if (estimate.prize_cost) {
      // Sending costs nothing: what must not grow by itself are the rewards (QUI-1492).
      const { confirmed_recipients, confirmed_prize_cost } = campaign;
      const promised = {
        recipients: confirmed_recipients ?? 0,
        prize_cost: confirmed_prize_cost === null ? null : Number(confirmed_prize_cost),
      };
      const current = { recipients: estimate.recipients, prize_cost: estimate.prize_cost.amount };
      if (prizesGrew(promised, current)) {
        await this.fail(campaign, 'crm_campaign_prize_drift', undefined, { confirmed: promised, ...current });
        return 0;
      }
    }
    if (CAMPAIGN_CHANNEL_TRAITS[content.channel].keyword_opt_out) {
      // A «BAJA» that only lives in the messages of an already linked chat:
      // `unknown` counts as a «sí» (decision 7C), so it is applied here.
      const optedOut = await applyPendingOptOuts(
        this.prisma,
        campaign.store_id,
        audience.eligible,
      );
      const reachable = audience.eligible.filter((row) => !optedOut.has(row.customer_id));
      audience.excluded_no_consent += audience.eligible.length - reachable.length;
      audience.eligible = reachable;
    }
    if (
      audience.eligible.length === 0 &&
      (await this.prisma.crm_messages.count({ where: { campaign_id: campaignId } })) === 0
    ) {
      // Everybody opted out since the confirmation: nothing went out, so it is
      // not «Enviada» (QUI-1482); the campaign says why.
      await this.fail(campaign, 'crm_campaign_no_recipients');
      return 0;
    }

    const channel = content.channel;
    const { meta_template, mail } = CAMPAIGN_CHANNEL_TRAITS[channel];
    if (mail) {
      try {
        // Without CRM_UNSUBSCRIBE_SECRET in production no email may leave.
        this.unsubscribe.token({ store_id: campaign.store_id, customer_id: 1, channel: 'email' });
      } catch (error) {
        await this.fail(campaign, 'crm_campaign_unsubscribe_unavailable', (error as Error)?.message);
        return 0;
      }
    }
    const storeTokens = await this.storeTokens(campaign.store_id, campaign.coupon_id);
    let parts: CampaignTemplateParts | null = null;
    if (meta_template && content.template_name) {
      const loaded = await this.templateParts(campaign, content);
      if (typeof loaded === 'string') {
        await this.fail(campaign, TEMPLATE_PART_FAILURES[loaded]);
        return 0;
      }
      parts = loaded;
    }
    // QUI-1131: an email campaign with an active library template is rendered
    // per recipient by the outbound worker (HTML footer + open pixel); a
    // template that is gone fails the campaign instead of sending its name.
    // QUI-1198 r4 H10: the library template is recorded on each inbox row.
    let emailTemplate: { id: number; name: string | null } | null = null;
    if (mail) {
      const assignment = await this.prisma.template_assignments.findFirst({
        where: {
          store_id: campaign.store_id,
          scope: 'campaign',
          scope_ref: String(campaign.id),
          channel: 'email',
          enabled: true,
        },
        select: { template_id: true },
      });
      if (assignment) {
        const usable = await this.prisma.email_templates.findFirst({
          where: {
            id: assignment.template_id,
            store_id: campaign.store_id,
            kind: 'library',
            is_active: true,
          },
          select: { id: true, name: true },
        });
        if (!usable) {
          await this.fail(campaign, 'crm_campaign_template_unavailable');
          return 0;
        }
        emailTemplate = usable;
      }
    }
    // Before its messages exist, so they already count for the limits of the week.
    if (evaluated.loyalty_program_id) {
      await this.prisma.crm_campaigns.updateMany({
        where: { id: campaignId },
        data: { loyalty_program_id: evaluated.loyalty_program_id },
      });
    }
    const recipientTokens = meta_template
      ? await this.recipientTokens(campaign, audience.eligible)
      : new Map<number, Record<string, string>>();
    for (const recipient of audience.eligible) {
      const own = recipientTokens.get(recipient.customer_id);
      await this.messageFor(campaign, content, channel, recipient, store_name, now, {
        storeTokens: own ? { ...storeTokens, ...own } : storeTokens,
        parts,
        emailTemplate,
      });
    }

    // Every message still queued is enqueued, including those of a crashed
    // earlier run whose recipient has opted out since: the worker re-checks
    // consent and fails them, so the campaign can always close.
    const queued = await this.prisma.crm_messages.findMany({
      where: { campaign_id: campaignId, status: 'queued' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    const current = await this.prisma.crm_campaigns.findUnique({
      where: { id: campaignId },
      select: { status: true },
    });
    if (current?.status !== 'sending') {
      await this.dropQueued(campaignId, now);
      return 0;
    }

    const rate = this.ratePerStore();
    const wait = inAdvertisingHours(content.channel) ? this.legalWaitMs(now) : 0;
    for (const [index, { id }] of queued.entries()) {
      await this.outbound.enqueue(id, {
        delayMs: wait + Math.floor(index / rate) * 1000,
        source: 'system:crm-campanas',
      });
    }

    // Marks the campaign materialized only after everything is enqueued, so a
    // crash before this line is retried from scratch (and deduped).
    const total = await this.prisma.crm_messages.count({ where: { campaign_id: campaignId } });
    const updated = await this.prisma.crm_campaigns.updateMany({
      where: { id: campaignId, status: 'sending' },
      data: { recipients_total: total },
    });
    if (updated.count === 0) {
      // Cancelled meanwhile; the worker also skips messages of cancelled campaigns.
      await this.dropQueued(campaignId, now);
      return 0;
    }

    await this.audit.log({
      userId: campaign.created_by_user_id ?? undefined,
      storeId: campaign.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: campaignId,
      metadata: {
        reason: 'crm_campaign_dispatched',
        recipients: audience.eligible.length,
        excluded_no_consent: audience.excluded_no_consent,
        excluded_no_address: audience.excluded_no_address,
        excluded_duplicate: audience.excluded_duplicate,
        estimated_cost: estimate.estimated_cost,
        // Who that cost is for: a late «BAJA» may leave fewer `recipients`.
        estimated_recipients: estimate.recipients,
      },
    });
    return queued.length;
  }

  private async dropQueued(campaignId: number, now: Date): Promise<void> {
    await this.prisma.crm_messages.updateMany({
      where: { campaign_id: campaignId, status: 'queued' },
      data: {
        status: 'failed',
        error_code: 'CAMPAIGN_CANCELLED',
        error_message: 'La campaña se canceló antes del envío',
        failed_at: now,
      },
    });
  }

  /**
   * The recipient's conversation (reused, or created closed so a campaign
   * never floods the inbox; a reply reopens it) and its queued message.
   * Returns the id of a message still to enqueue.
   */
  private async messageFor(
    campaign: {
      id: number;
      store_id: number;
      created_by_user_id: number | null;
    },
    content: CampaignContent,
    channel: CampaignChannel,
    recipient: CampaignRecipient,
    storeName: string,
    now: Date,
    extra: {
      storeTokens?: Record<string, string>;
      parts?: CampaignTemplateParts | null;
      emailTemplate?: { id: number; name: string | null } | null;
    } = {},
  ): Promise<number | null> {
    const conversation = await this.prisma.crm_conversations.upsert({
      where: {
        store_id_channel_contact_address: {
          store_id: campaign.store_id,
          channel,
          contact_address: recipient.address,
        },
      },
      create: {
        store_id: campaign.store_id,
        customer_id: recipient.customer_id,
        channel,
        contact_address: recipient.address,
        status: 'closed',
        closed_at: now,
      },
      update: {},
      select: { id: true, customer_id: true },
    });
    if (!conversation.customer_id) {
      // A contact that wrote before being a customer: link it, so the consent
      // checked at send time is this recipient's (with the «BAJA» they may
      // have asked for in that chat).
      await linkConversationToCustomer(this.prisma, {
        store_id: campaign.store_id,
        conversation_id: conversation.id,
        customer_id: recipient.customer_id,
      });
    }

    const existing = await this.prisma.crm_messages.findFirst({
      where: { campaign_id: campaign.id, conversation_id: conversation.id },
      select: { id: true, status: true },
    });
    if (existing) return existing.status === 'queued' ? existing.id : null;

    const storeTokens = extra.storeTokens ?? {};
    const render = (text: string | null) =>
      text === null ? null : renderPlaceholders(text, recipient, storeName, storeTokens);
    // Every email carries the plain-text unsubscribe footer, templated ones
    // too: the worker replaces body and HTML when it renders the template,
    // and if the template can no longer be rendered as such the plain message
    // still never leaves without its unsubscribe link.
    const { mail } = CAMPAIGN_CHANNEL_TRAITS[channel];
    const body = mail
      ? this.unsubscribe.appendFooter(render(content.body) ?? '', {
          store_id: campaign.store_id,
          customer_id: recipient.customer_id,
          channel: 'email',
        })
      : render(content.body);

    const message = await this.prisma.crm_messages.create({
      data: {
        store_id: campaign.store_id,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel,
        status: 'queued',
        body,
        template_name: content.template_name,
        template_language: content.template_language,
        template_variables: content.template_name
          ? this.templateVariables(content, recipient, storeName, storeTokens, extra.parts ?? null)
          : Prisma.DbNull,
        subject: mail ? render(content.subject) : null,
        provider: PROVIDER_BY_CAMPAIGN_CHANNEL[channel],
        sent_by_user_id: campaign.created_by_user_id,
        campaign_id: campaign.id,
        ...(mail && extra.emailTemplate
          ? {
              email_template_id: extra.emailTemplate.id,
              template_key: extra.emailTemplate.name?.slice(0, 120) ?? null,
            }
          : {}),
      },
      select: { id: true },
    });
    return message.id;
  }

  /**
   * Body variables are the ones the owner set in the campaign. Header text,
   * header file and button parameters come from the template's bindings with
   * this recipient's data; without any of them the older array shape is kept.
   */
  private templateVariables(
    content: CampaignContent,
    recipient: CampaignRecipient,
    storeName: string,
    storeTokens: Record<string, string>,
    parts: CampaignTemplateParts | null,
  ): Prisma.InputJsonValue {
    const variables = content.template_variables.map((value) =>
      renderPlaceholders(value, recipient, storeName, storeTokens),
    );
    if (!parts) return variables;
    const params = buildWaTemplateSendParameters(
      parts.components,
      parts.variable_bindings,
      // Data a campaign does not have (an order, a booking) gets the token's fallback.
      (token) =>
        CAMPAIGN_TOKENS.includes(token)
          ? renderPlaceholders(`{${token}}`, recipient, storeName, storeTokens)
          : '',
    );
    const cardMedia = parts.card_media ?? [];
    const carousel = params.carousel?.map((card, i) => ({ ...card, header_media: cardMedia[i] }));
    if (
      !params.header_text &&
      !parts.header_media &&
      !params.buttons.length &&
      !carousel &&
      !params.limited_time_offer
    ) {
      return variables;
    }
    return {
      variables,
      ...(parts.header_media ? { header_media: parts.header_media } : {}),
      ...(params.header_text ? { header_text: params.header_text } : {}),
      ...(params.buttons.length ? { buttons: params.buttons } : {}),
      ...(carousel ? { carousel } : {}),
      ...(params.limited_time_offer ? { limited_time_offer: params.limited_time_offer } : {}),
    } as Prisma.InputJsonValue;
  }

  /** Store data, send date and the campaign coupon, once per campaign. */
  private async storeTokens(
    storeId: number,
    couponId?: number | null,
  ): Promise<Record<string, string>> {
    try {
      return await campaignStoreTokens(this.tokens, storeId, couponId);
    } catch (error) {
      this.logger.warn(`Store tokens unavailable for store ${storeId}: ${(error as Error)?.message}`);
      return {};
    }
  }

  /**
   * QUI-1199 · E-W2 · `customer.*` of each WhatsApp recipient, read like an
   * email campaign reads them (`CrmCampaignEmailService`), so a variable is
   * never the fallback when the customer has the data. Only WhatsApp: SMS and
   * plain email keep their rendering (an SMS estimate is priced on that
   * length). Unavailable data falls back as before.
   */
  private async recipientTokens(
    campaign: { id: number; store_id: number; segment_id?: number | null; segment_ids?: number[] | null },
    recipients: CampaignRecipient[],
  ): Promise<Map<number, Record<string, string>>> {
    try {
      const segmentIds = campaign.segment_ids?.length
        ? campaign.segment_ids
        : campaign.segment_id
          ? [campaign.segment_id]
          : [];
      return await campaignCustomerTokens(
        this.tokens,
        campaign.store_id,
        recipients.map((recipient) => recipient.customer_id),
        segmentIds,
        async (id) =>
          (
            await this.prisma.crm_segments.findFirst({
              where: { id, store_id: campaign.store_id },
              select: { name: true },
            })
          )?.name ?? null,
      );
    } catch (error) {
      this.logger.warn(
        `Recipient tokens unavailable for campaign ${campaign.id}: ${(error as Error)?.message}`,
      );
      return new Map();
    }
  }

  /**
   * The approved template of the campaign as Vendix keeps it, with its header
   * file signed once.
   *
   * QUI-1132 · Contract of templates in flows: the campaign's template is its
   * `campaign:<id>` assignment, read with `resolve`. `switch_off`: «Enviar este
   * WhatsApp» is off, nothing is sent. `template_unavailable`: the assigned
   * template is no longer approved or sendable. Campaigns saved before the
   * contract have no assignment and keep sending by name and language.
   * `media_unavailable`: the header needs a file Vendix cannot sign (every
   * message would be rejected).
   */
  private async templateParts(
    campaign: { id: number; store_id: number },
    content: CampaignContent,
  ): Promise<CampaignTemplateParts | null | TemplatePartFailure> {
    const storeId = campaign.store_id;
    const select = { components: true, variable_bindings: true, header_media: true } as const;
    const assigned = await this.prisma.template_assignments.findFirst({
      where: {
        store_id: storeId,
        scope: 'campaign',
        scope_ref: String(campaign.id),
        channel: 'whatsapp',
      },
      select: { enabled: true },
    });
    let row: { components: unknown; variable_bindings: unknown; header_media: unknown } | null;
    if (assigned) {
      if (!assigned.enabled) return 'switch_off';
      const active = await this.assignments.resolve(storeId, 'campaign', campaign.id, 'whatsapp');
      if (!active) return 'template_unavailable';
      row = await this.prisma.crm_message_templates.findFirst({
        where: { id: active.template_id, store_id: storeId, status: 'APPROVED' },
        select,
      });
      if (!row) return 'template_unavailable';
    } else {
      // The same pick the campaign validation makes (approved marketing, active
      // first). Without a marketing candidate the oldest approved one keeps sending
      // exactly as before (golden rule).
      const candidates = await this.prisma.crm_message_templates.findMany({
        where: {
          store_id: storeId,
          name: content.template_name as string,
          language: content.template_language as string,
          status: 'APPROVED',
        },
        orderBy: { id: 'asc' },
        select: { ...select, id: true, status: true, category: true, is_active: true },
      });
      const named =
        pickCampaignTemplate(candidates) ??
        candidates.find((candidate) => candidate.is_active !== false) ??
        candidates[0] ??
        null;
      if (!named) return null;
      // QUI-1199 (D8): the owner switched the template off in Plantillas.
      if (named.is_active === false) return 'template_unavailable';
      row = named;
    }
    const media = (row.header_media ?? null) as { s3_key?: string; filename?: string } | null;
    if (
      waTemplateSendBlocker(row.components, waTemplateStoredFiles(row.header_media))
    ) {
      return assigned ? 'template_unavailable' : null;
    }
    const params = buildWaTemplateSendParameters(row.components, row.variable_bindings, () => '');
    let header: CampaignTemplateParts['header_media'] = null;
    if (params.header_media) {
      const url = await this.s3
        .getPresignedUrl(String(media?.s3_key ?? ''), MEDIA_URL_TTL_SECONDS)
        .catch(() => null);
      if (!url) return 'media_unavailable';
      header = {
        type: params.header_media.type,
        url,
        ...(media?.filename ? { filename: media.filename } : {}),
      };
    }
    let cardMedia: CampaignTemplateParts['card_media'] = null;
    if (params.carousel) {
      cardMedia = await signCarouselMedia(this.s3, row.header_media, params.carousel, MEDIA_URL_TTL_SECONDS);
      if (!cardMedia) return 'media_unavailable';
    }
    return {
      components: row.components,
      variable_bindings: row.variable_bindings,
      header_media: header,
      card_media: cardMedia,
    };
  }

  /** Time left until advertising may go out; 0 inside the legal hours. */
  private legalWaitMs(now: Date): number {
    const opensAt = advertisingWaitsUntil(now);
    return opensAt ? opensAt.getTime() - now.getTime() : 0;
  }

  private ratePerStore(): number {
    return storeOutboundRate(this.config.get<string>('CRM_OUTBOUND_RATE_PER_STORE'));
  }

  private async fail(
    campaign: { id: number; store_id: number; created_by_user_id: number | null },
    reason: string,
    detail?: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    this.logger.warn(`Campaign ${campaign.id} not sent: ${reason}${detail ? ` (${detail})` : ''}`);
    const failed = await this.prisma.crm_campaigns.updateMany({
      where: { id: campaign.id, status: 'sending' },
      data: { status: 'failed', finished_at: new Date() },
    });
    await this.audit.log({
      userId: campaign.created_by_user_id ?? undefined,
      storeId: campaign.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: campaign.id,
      metadata: { reason, detail: detail ?? null, ...extra },
    });
    if (failed.count > 0) {
      await this.notifyFinished(campaign.id, {
        reason: campaignFailureText({ reason, detail }) ?? 'No se envió nada.',
      });
    }
  }
}

/** Template parameters with their files signed now; `null` when they carry none. */
function withFreshFiles(
  stored: Prisma.JsonValue,
  parts: CampaignTemplateParts | null,
): Prisma.InputJsonValue | null {
  if (!parts || !stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const cards = Array.isArray(stored.carousel) ? stored.carousel : null;
  if (!stored.header_media && !cards) return null;
  return {
    ...stored,
    ...(stored.header_media && parts.header_media ? { header_media: parts.header_media } : {}),
    ...(cards && parts.card_media
      ? {
          carousel: cards.map((card, i) => ({
            ...(card as Prisma.JsonObject),
            header_media: parts.card_media?.[i] ?? null,
          })),
        }
      : {}),
  } as unknown as Prisma.InputJsonValue;
}
