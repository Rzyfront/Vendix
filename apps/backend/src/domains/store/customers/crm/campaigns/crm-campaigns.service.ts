import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { MessagingPricesService } from '../../../../../messaging/pricing/messaging-prices.service';
import { SmsSpendService } from '../../../../../messaging/spend/sms-spend.service';
import { maskAddress } from '../../../../../messaging/utils/mask-address.util';
import { TemplateAssignmentsService } from '../../../template-flows/template-assignments.service';
import { resolveCrmViewer } from '../shared/crm-access';
import { CrmSegmentQueryService } from '../segments/crm-segment-query.service';
import {
  waTemplateBodyVariableCount,
  waTemplateSendBlocker,
} from '../templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../../template-flows/carousel-media';
import {
  CampaignAudience,
  CampaignChannel,
  PROVIDER_BY_CAMPAIGN_CHANNEL,
  buildAudience,
  estimateCampaignCost,
  mergeSegmentRecipients,
  renderPlaceholders,
  unknownPlaceholders,
} from './crm-campaign-audience';
import {
  CreateCrmCampaignDto,
  CrmCampaignContentDto,
  CrmCampaignLaunchAudienceDto,
  CrmCampaignRecipientsQueryDto,
  CrmCampaignsQueryDto,
  LaunchCrmCampaignDto,
} from './dto/crm-campaigns.dto';
import type { ResolvedSegment } from '../segments/crm-segment-query.service';
import { pickCampaignTemplate, type CampaignTemplateCandidate } from './campaign-template-pick';
import { campaignRecipientTokens } from './campaign-recipient-tokens';
import { TemplateTokenResolver } from '../../../template-flows/template-token-resolver.service';

/** Largest audience one campaign may have (`CRM_CAMPAIGN_MAX_RECIPIENTS`). */
export const DEFAULT_CAMPAIGN_MAX_RECIPIENTS = 5000;
/** Emitted when a campaign starts sending now; `CrmCampaignDispatcher` listens. */
export const CRM_CAMPAIGN_DISPATCH_EVENT = 'crm.campaign.dispatch';
/** Estimates are compared at the 4 decimals of the spend counter. */
const COST_TOLERANCE = 0.00005;

/** Launches listed in the history of a prepared campaign. */
const LAUNCH_HISTORY_LIMIT = 50;

/** What a campaign sends; read from the DTO or from a saved campaign. */
export interface CampaignContent {
  /** One or more segments (QUI-1133); a customer in several gets one message. */
  segment_ids: number[];
  channel: CampaignChannel;
  template_name: string | null;
  template_language: string | null;
  template_variables: string[];
  body: string | null;
  subject: string | null;
  /** Coupon whose code the message may carry (`{promotion.code}`). */
  coupon_id?: number | null;
}

/** What the first eligible recipient would receive (QUI-1133). */
export interface CampaignSample {
  customer_name: string;
  subject: string | null;
  body: string | null;
  template_variables: string[];
}

export interface CampaignEstimate {
  /** First segment; kept for clients of the single-segment API. */
  segment_id: number;
  segment_ids: number[];
  channel: CampaignChannel;
  /** Unique customers across the segments (one per customer). */
  segment_total: number;
  /** Customers present in more than one segment, counted once (QUI-1133). */
  segments_overlap: number;
  recipients: number;
  excluded_no_consent: number;
  /** QUI-1217: who unsubscribed (part of `excluded_no_consent`). */
  excluded_opted_out: number;
  /** QUI-1217: no recorded answer (part of `excluded_no_consent`). */
  excluded_unknown: number;
  excluded_no_address: number;
  excluded_duplicate: number;
  estimated_cost: number;
  currency: 'USD';
  /** SMS only: what is left of the store's monthly cap (`null` = no SMS channel or no cap). */
  spend_remaining: number | null;
  exceeds_spend_limit: boolean;
  max_recipients: number;
  exceeds_max_recipients: boolean;
  /** WhatsApp: the template was found APPROVED/MARKETING in the local cache. */
  template_verified: boolean | null;
  /** Preview with the data of the first eligible recipient; `null` without any. */
  sample: CampaignSample | null;
}

export interface EvaluatedCampaign {
  estimate: CampaignEstimate;
  audience: CampaignAudience;
  store_name: string;
}

const CAMPAIGN_SELECT = {
  id: true,
  name: true,
  channel: true,
  segment_id: true,
  template_name: true,
  template_language: true,
  template_variables: true,
  body: true,
  subject: true,
  status: true,
  scheduled_at: true,
  started_at: true,
  finished_at: true,
  recipients_total: true,
  recipients_sent: true,
  recipients_failed: true,
  estimated_cost: true,
  is_prepared: true,
  launched_from_id: true,
  segment_ids: true,
  coupon_id: true,
  created_by_user_id: true,
  created_at: true,
  updated_at: true,
  segment: { select: { id: true, name: true } },
  launched_from: { select: { id: true, name: true } },
  _count: { select: { launches: true } },
} as const;

type CampaignRow = Prisma.crm_campaignsGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

/** A candidate with what the campaign validation reads from it. */
interface CampaignTemplateRow extends CampaignTemplateCandidate {
  components: unknown;
  header_media: unknown;
}

/**
 * Marketing campaigns over a saved segment (PLAN-CRM §4.7). A campaign is a
 * draft until someone with `store:crm_campaigns:send` confirms the current
 * cost estimate; then it is scheduled or starts sending. Delivery goes
 * through the `messaging/` layer: one `crm_messages` row per recipient on the
 * `crm-outbound` queue, so the SMS spend cap, opt-out checks, dry-run and
 * delivery/read statuses are the same as the inbox.
 */
/** QUI-1132 · Refusal of a WhatsApp campaign whose template switch is off. */
const WHATSAPP_SWITCH_OFF =
  'Enciende «Enviar este WhatsApp» para enviar la campaña: con el interruptor apagado no se envía nada.';
const WHATSAPP_TEMPLATE_UNSENDABLE =
  'La plantilla de WhatsApp de la campaña ya no se puede enviar (no está aprobada o le falta un archivo, por ejemplo el de una tarjeta del carrusel). Ábrela, corrígela y vuelve a intentarlo.';

@Injectable()
export class CrmCampaignsService {
  private readonly logger = new Logger(CrmCampaignsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly segments: CrmSegmentQueryService,
    private readonly messaging: MessagingService,
    private readonly smsSpend: SmsSpendService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly prices: MessagingPricesService,
    private readonly assignments: TemplateAssignmentsService,
    private readonly tokens: TemplateTokenResolver,
  ) {}

  async estimate(dto: CrmCampaignContentDto): Promise<CampaignEstimate> {
    const content = this.contentFromDto(dto, this.activeTemplate(dto, await this.resolveEmailTemplate(dto)));
    return (await this.evaluate(content)).estimate;
  }

  async estimateSaved(id: number): Promise<CampaignEstimate> {
    const campaign = await this.findOrFail(id);
    return (await this.evaluate(this.contentFromCampaign(campaign))).estimate;
  }

  /** Estimate of launching a prepared campaign to `segment_ids` (QUI-1133). */
  async estimateLaunch(id: number, dto: CrmCampaignLaunchAudienceDto): Promise<CampaignEstimate> {
    const source = await this.preparedOrFail(id);
    const content = this.contentFromCampaign(source, dto.segment_ids);
    return (await this.evaluate(content)).estimate;
  }

  /**
   * Launches a prepared campaign (QUI-1133): copies its content into a new
   * campaign over `segment_ids`, linked to the prepared one, and confirms it
   * through {@link send} (same cost check, limits, schedule and dispatcher).
   * A launch that is refused leaves nothing behind.
   */
  async launch(id: number, dto: LaunchCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const source = await this.preparedOrFail(id);
    const scheduledAt = this.parseSchedule(dto.scheduled_at);
    const content = this.contentFromCampaign(source, dto.segment_ids);
    const created = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: source.name,
        channel: content.channel,
        segment_id: content.segment_ids[0],
        segment_ids: content.segment_ids,
        template_name: content.template_name,
        template_language: content.template_language,
        template_variables: content.template_name
          ? (content.template_variables as Prisma.InputJsonValue)
          : Prisma.DbNull,
        body: content.body,
        subject: content.subject,
        status: 'draft',
        scheduled_at: scheduledAt,
        launched_from_id: source.id,
        coupon_id: source.coupon_id,
        created_by_user_id: viewer.user_id,
      },
      select: { id: true },
    });
    // A launch sends the same email template (and switch) as its prepared campaign.
    const sourceTemplate = (await this.emailTemplatesOf([source.id]))(source.id);
    try {
      // QUI-1132: a launch sends the same WhatsApp template (and switch) as its prepared campaign.
      await this.copyWhatsappAssignment(source.id, created.id);
      if (sourceTemplate.email_template_id) {
        await this.assignTemplate(
          created.id,
          sourceTemplate.email_template_id,
          sourceTemplate.email_template_enabled,
        );
      }
      return await this.send(created.id, dto.confirm_estimated_cost);
    } catch (error) {
      // Still a draft without messages: the refused launch is not history.
      await this.prisma.crm_campaigns.deleteMany({
        where: { id: created.id, status: 'draft' },
      });
      await this.prisma.template_assignments
        .deleteMany({ where: { scope: 'campaign', scope_ref: String(created.id) } })
        .catch(() => undefined);
      throw error;
    }
  }

  async create(dto: CreateCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    if (dto.prepared) {
      // Prepared campaigns go through `createPrepared` (the controller routes them).
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004);
    }
    const scheduledAt = this.parseSchedule(dto.scheduled_at);
    const template = await this.resolveEmailTemplate(dto);
    const enabled = !!this.activeTemplate(dto, template);
    const content = this.contentFromDto(dto, this.activeTemplate(dto, template));
    this.assertWhatsappSwitch(content, dto);
    const couponId = await this.resolveCoupon(dto, content);
    const { estimate } = await this.evaluate(content);

    const campaign = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: dto.name.trim(),
        channel: content.channel,
        segment_id: content.segment_ids[0],
        segment_ids: content.segment_ids,
        template_name: content.template_name,
        template_language: content.template_language,
        template_variables: content.template_name
          ? (content.template_variables as Prisma.InputJsonValue)
          : Prisma.DbNull,
        body: content.body,
        subject: content.subject,
        status: 'draft',
        scheduled_at: scheduledAt,
        estimated_cost: estimate.estimated_cost,
        coupon_id: couponId,
        created_by_user_id: viewer.user_id,
      },
      select: CAMPAIGN_SELECT,
    });
    await this.linkWhatsappTemplate(campaign.id, content, dto.whatsapp_template_enabled === true);
    if (template) await this.assignTemplate(campaign.id, template.id, enabled);
    const [presented] = await this.withSegments<CampaignRow>([campaign]);
    return {
      ...presented,
      email_template_id: template?.id ?? null,
      email_template_name: template?.name ?? null,
      email_template_enabled: template ? enabled : false,
      estimate,
    };
  }

  /**
   * Saves the content "ready to launch" (QUI-1133): validated for its channel
   * now, without segments, schedule or cost; those belong to each launch.
   */
  async createPrepared(dto: CreateCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const invalid = (detail: string) =>
      new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, detail);
    if (dto.scheduled_at) {
      throw invalid('Una campaña prediseñada se programa al lanzarla.');
    }
    if (dto.segment_id || dto.segment_ids?.length) {
      throw invalid('Una campaña prediseñada se guarda sin segmentos; se eligen al lanzarla.');
    }
    const template = await this.resolveEmailTemplate(dto);
    const enabled = !!this.activeTemplate(dto, template);
    const content = this.contentFromDto(dto, this.activeTemplate(dto, template));
    this.assertWhatsappSwitch(content, dto);
    const couponId = await this.resolveCoupon(dto, content);
    await this.validateContent(content);

    const campaign = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: dto.name.trim(),
        channel: content.channel,
        segment_id: null,
        segment_ids: [],
        template_name: content.template_name,
        template_language: content.template_language,
        template_variables: content.template_name
          ? (content.template_variables as Prisma.InputJsonValue)
          : Prisma.DbNull,
        body: content.body,
        subject: content.subject,
        status: 'draft',
        is_prepared: true,
        coupon_id: couponId,
        created_by_user_id: viewer.user_id,
      },
      select: CAMPAIGN_SELECT,
    });
    await this.linkWhatsappTemplate(campaign.id, content, dto.whatsapp_template_enabled === true);
    if (template) await this.assignTemplate(campaign.id, template.id, enabled);
    const [presented] = await this.withSegments<CampaignRow>([campaign]);
    return {
      ...presented,
      email_template_id: template?.id ?? null,
      email_template_name: template?.name ?? null,
      email_template_enabled: template ? enabled : false,
      estimate: null,
    };
  }

  /**
   * Confirms the estimate and starts (or schedules) the campaign. The
   * confirmed cost must equal the estimate recomputed now: if the segment,
   * consents or content changed since the owner looked, the send is refused.
   */
  async send(id: number, confirmedCost: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const campaign = await this.findOrFail(id);
    if (campaign.is_prepared) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_008);
    }
    if (campaign.status !== 'draft') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    if (campaign.scheduled_at && campaign.scheduled_at.getTime() <= Date.now()) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_007);
    }

    const content = this.contentFromCampaign(campaign);
    if (content.channel === 'whatsapp') await this.assertWhatsappSwitchOn(campaign.id);
    const { estimate } = await this.evaluate(content);
    if (Math.abs(estimate.estimated_cost - confirmedCost) > COST_TOLERANCE) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_003, undefined, {
        estimated_cost: estimate.estimated_cost,
        confirmed_cost: confirmedCost,
      });
    }
    if (estimate.recipients === 0 || estimate.exceeds_max_recipients) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_005, undefined, {
        recipients: estimate.recipients,
        max_recipients: estimate.max_recipients,
      });
    }
    if (estimate.exceeds_spend_limit) {
      throw new VendixHttpException(ErrorCodes.CRM_SMS_SPEND_LIMIT, undefined, {
        estimated_cost: estimate.estimated_cost,
        spend_remaining: estimate.spend_remaining,
      });
    }
    await this.assertChannelConnected(viewer.store_id, content.channel);

    const now = new Date();
    const scheduled = !!campaign.scheduled_at;
    const claimed = await this.prisma.crm_campaigns.updateMany({
      where: { id, status: 'draft' },
      data: scheduled
        ? { status: 'scheduled', estimated_cost: estimate.estimated_cost }
        : { status: 'sending', started_at: now, estimated_cost: estimate.estimated_cost },
    });
    if (claimed.count === 0) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }

    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: {
        reason: scheduled ? 'crm_campaign_scheduled' : 'crm_campaign_send',
        channel: content.channel,
        segment_id: content.segment_ids[0],
        segment_ids: content.segment_ids,
        launched_from_id: campaign.launched_from_id,
        recipients: estimate.recipients,
        excluded_no_consent: estimate.excluded_no_consent,
        estimated_cost: estimate.estimated_cost,
        scheduled_at: campaign.scheduled_at?.toISOString() ?? null,
      },
    });

    if (!scheduled) this.events.emit(CRM_CAMPAIGN_DISPATCH_EVENT, { campaign_id: id });
    return this.get(id);
  }

  /**
   * Messages still queued never leave: they are marked failed here. On a
   * prepared campaign it archives it: no further launch (its history stays).
   */
  async cancel(id: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    await this.findOrFail(id);
    const cancelled = await this.prisma.crm_campaigns.updateMany({
      where: { id, status: { in: ['draft', 'scheduled', 'sending'] } },
      data: { status: 'cancelled', finished_at: new Date() },
    });
    if (cancelled.count === 0) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    const dropped = await this.prisma.crm_messages.updateMany({
      where: { campaign_id: id, status: 'queued' },
      data: {
        status: 'failed',
        error_code: 'CAMPAIGN_CANCELLED',
        error_message: 'La campaña se canceló antes del envío',
        failed_at: new Date(),
      },
    });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: { reason: 'crm_campaign_cancelled', dropped_messages: dropped.count },
    });
    return this.get(id);
  }

  async list(query: CrmCampaignsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const where: Prisma.crm_campaignsWhereInput =
      query.kind === 'prepared'
        ? { is_prepared: true }
        : query.kind === 'sends'
          ? { is_prepared: false }
          : {};
    const [rows, total] = await Promise.all([
      this.prisma.crm_campaigns.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: CAMPAIGN_SELECT,
      }),
      this.prisma.crm_campaigns.count({ where }),
    ]);
    const templates = await this.emailTemplatesOf(rows.map((row) => row.id));
    const presented = await this.withSegments<CampaignRow>(rows);
    return {
      data: presented.map((row) => ({ ...row, ...templates(row.id) })),
      total,
      page,
      limit,
    };
  }

  /**
   * A send carries its funnel; a prepared campaign also its launches, newest
   * first, each with its segments, dates, results and cost (QUI-1133).
   */
  async get(id: number) {
    const campaign = await this.findOrFail(id);
    const [presented] = await this.withSegments<CampaignRow>([campaign]);
    const templates = await this.emailTemplatesOf([campaign.id]);
    const launches = campaign.is_prepared
      ? await this.withSegments<CampaignRow>(
          await this.prisma.crm_campaigns.findMany({
            where: { launched_from_id: id },
            orderBy: { created_at: 'desc' },
            take: LAUNCH_HISTORY_LIMIT,
            select: CAMPAIGN_SELECT,
          }),
        )
      : [];
    return {
      ...presented,
      ...templates(campaign.id),
      launches,
      metrics: await this.metrics(campaign),
    };
  }

  /**
   * Delivery funnel of the campaign. `read` implies delivered and sent, so
   * each figure counts the messages that reached at least that state.
   * `opted_out` counts recipients who unsubscribed from the channel after
   * the campaign started. `bounced` (delivery events, QUI-1198) left the
   * provider but was rejected by the recipient server: it counts as failed
   * and is also reported on its own. `replied` (QUI-1217) counts messages
   * the customer answered within 72 h or through a template button.
   */
  async metrics(campaign: {
    id: number;
    channel: string;
    started_at: Date | null;
  }) {
    const grouped = await this.prisma.crm_messages.groupBy({
      by: ['status'],
      where: { campaign_id: campaign.id },
      _count: { _all: true },
    });
    const by = (status: string) =>
      grouped.find((row) => row.status === status)?._count._all ?? 0;
    const read = by('read');
    const delivered = by('delivered') + read;
    const sent = by('sent') + delivered;

    // QUI-1217 (9C): any customer message within 72 h or a template button.
    const replied = await this.prisma.crm_messages.count({
      where: { campaign_id: campaign.id, replied_at: { not: null } },
    });

    const failures = await this.prisma.crm_messages.groupBy({
      by: ['error_code'],
      where: { campaign_id: campaign.id, status: { in: ['failed', 'bounced'] } },
      _count: { _all: true },
    });

    let optedOut = 0;
    if (campaign.started_at) {
      const recipients = await this.prisma.crm_messages.findMany({
        where: { campaign_id: campaign.id },
        select: { conversation: { select: { customer_id: true } } },
      });
      const ids = [
        ...new Set(
          recipients
            .map((row) => row.conversation.customer_id)
            .filter((value): value is number => value != null),
        ),
      ];
      const consent: Prisma.store_usersWhereInput =
        campaign.channel === 'whatsapp'
          ? { whatsapp_consent: 'opted_out' }
          : campaign.channel === 'sms'
            ? { sms_consent: 'opted_out' }
            : { email_consent: 'opted_out' };
      if (ids.length) {
        optedOut = await this.prisma.store_users.count({
          where: {
            user_id: { in: ids },
            ...consent,
            consent_updated_at: { gte: campaign.started_at },
          },
        });
      }
    }

    return {
      queued: by('queued'),
      sent,
      delivered,
      read,
      replied,
      failed: by('failed') + by('bounced'),
      bounced: by('bounced'),
      opted_out: optedOut,
      failed_by_reason: Object.fromEntries(
        failures.map((row) => [row.error_code ?? 'UNKNOWN', row._count._all]),
      ),
    };
  }

  async recipients(id: number, query: CrmCampaignRecipientsQueryDto) {
    await this.findOrFail(id);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const where: Prisma.crm_messagesWhereInput = {
      campaign_id: id,
      ...(query.status ? { status: query.status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.crm_messages.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          status: true,
          error_code: true,
          sent_at: true,
          delivered_at: true,
          read_at: true,
          failed_at: true,
          cost_amount: true,
          conversation: {
            select: {
              id: true,
              contact_address: true,
              customer: { select: { id: true, first_name: true, last_name: true } },
            },
          },
        },
      }),
      this.prisma.crm_messages.count({ where }),
    ]);
    const reveal = this.segments.canReadContact();
    const data = rows.map(({ conversation, ...row }) => ({
      ...row,
      conversation_id: conversation.id,
      customer: conversation.customer,
      address: reveal ? conversation.contact_address : maskAddress(conversation.contact_address),
    }));
    return { data, total, page, limit };
  }

  /**
   * Validates the content for its channel, resolves the segment and the
   * audience under the current consents, and estimates the cost.
   */
  async evaluate(content: CampaignContent, now = new Date()): Promise<EvaluatedCampaign> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
    const templateVerified = await this.validateContent(content);

    const segmentIds = [...new Set(content.segment_ids)];
    if (!segmentIds.length) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_009);
    const saved = await this.prisma.crm_segments.findMany({
      where: { id: { in: segmentIds } },
      select: { id: true, filter: true, is_dynamic: true },
    });
    if (saved.length !== segmentIds.length) {
      throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    }
    // Rules ∪ customers added by hand, the same audience each segment lists.
    const resolved = await Promise.all(
      segmentIds.map((segmentId) =>
        this.segments.resolveSaved(saved.find((row) => row.id === segmentId)!, now),
      ),
    );

    const max = this.maxRecipients();
    const [perSegment, totals, store] = await Promise.all([
      Promise.all(resolved.map((segment) => this.segments.recipients(segment, max))),
      this.audienceTotals(resolved),
      this.prisma.withoutScope().stores.findUnique({
        where: { id: storeId },
        select: { name: true },
      }),
    ]);
    // A customer in several segments is one recipient.
    const rows = mergeSegmentRecipients(perSegment);
    const storeName = store?.name ?? '';
    const audience = buildAudience(
      rows.slice(0, max),
      content.channel,
      this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57',
    );
    const prices = await this.prices.resolve();
    const estimatedCost = estimateCampaignCost(
      audience.eligible,
      { channel: content.channel, body: content.body },
      storeName,
      {
        sms_price_table: prices.sms_price_table.value,
        whatsapp_price_table: prices.whatsapp_price_table.value,
        email_price_usd: prices.email_price_usd.value,
      },
    );

    const spendRemaining =
      content.channel === 'sms' ? await this.smsRemaining(storeId, now) : null;

    return {
      audience,
      store_name: storeName,
      estimate: {
        segment_id: segmentIds[0],
        segment_ids: segmentIds,
        channel: content.channel,
        segment_total: totals.total,
        segments_overlap: totals.overlap,
        recipients: audience.eligible.length,
        excluded_no_consent: audience.excluded_no_consent,
        excluded_opted_out: audience.excluded_opted_out,
        excluded_unknown: audience.excluded_unknown,
        excluded_no_address: audience.excluded_no_address,
        excluded_duplicate: audience.excluded_duplicate,
        estimated_cost: estimatedCost,
        currency: 'USD',
        spend_remaining: spendRemaining,
        exceeds_spend_limit:
          content.channel === 'sms' &&
          !this.messaging.isDryRun() &&
          (spendRemaining === null || estimatedCost > spendRemaining + COST_TOLERANCE),
        max_recipients: max,
        exceeds_max_recipients: rows.length > max,
        template_verified: content.channel === 'whatsapp' ? templateVerified : null,
        sample: await this.sample(storeId, content, audience, storeName),
      },
    };
  }

  /**
   * Unique customers across the segments and how many are in more than one.
   * One segment keeps its plain count; several compare their member ids.
   */
  private async audienceTotals(
    segments: ResolvedSegment[],
  ): Promise<{ total: number; overlap: number }> {
    if (segments.length === 1) {
      return { total: await this.segments.count(segments[0]), overlap: 0 };
    }
    const members = await Promise.all(segments.map((segment) => this.segments.memberIds(segment)));
    const unique = new Set(members.flat());
    const appearances = members.reduce((sum, ids) => sum + new Set(ids).size, 0);
    return { total: unique.size, overlap: appearances - unique.size };
  }

  /**
   * What the first eligible recipient receives. A WhatsApp campaign is sent
   * with the store data, the coupon and that customer's own data (E-W2, D144),
   * so the sample the owner confirms is rendered with the same tokens: it
   * never shows a fallback the real message replaces.
   */
  private async sample(
    storeId: number,
    content: CampaignContent,
    audience: CampaignAudience,
    storeName: string,
  ): Promise<CampaignSample | null> {
    const first = audience.eligible[0];
    if (!first) return null;
    const tokens =
      content.channel === 'whatsapp'
        ? await campaignRecipientTokens(this.tokens, storeId, {
            couponId: content.coupon_id ?? null,
            segmentIds: content.segment_ids,
            customerIds: [first.customer_id],
            segmentName: async (id) =>
              (await this.prisma.crm_segments.findFirst({ where: { id }, select: { name: true } }))?.name ?? null,
          }).then((byCustomer) => byCustomer.get(first.customer_id) ?? {})
        : {};
    const render = (text: string | null) =>
      text === null ? null : renderPlaceholders(text, first, storeName, tokens);
    return {
      customer_name: [first.first_name, first.last_name]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(' '),
      subject: content.channel === 'email' ? render(content.subject) : null,
      body: content.channel === 'whatsapp' ? null : render(content.body),
      template_variables: content.template_name
        ? content.template_variables.map((value) => renderPlaceholders(value, first, storeName, tokens))
        : [],
    };
  }

  maxRecipients(): number {
    const configured = Number(this.config.get<string>('CRM_CAMPAIGN_MAX_RECIPIENTS'));
    return Number.isInteger(configured) && configured > 0
      ? configured
      : DEFAULT_CAMPAIGN_MAX_RECIPIENTS;
  }

  /**
   * Content of a saved campaign. `segmentIds` is the audience of a launch of
   * a prepared campaign; without it the campaign's own segments are used.
   */
  contentFromCampaign(
    campaign: {
      segment_id: number | null;
      segment_ids?: number[] | null;
      is_prepared?: boolean | null;
      channel: string;
      template_name: string | null;
      template_language: string | null;
      template_variables: unknown;
      body: string | null;
      subject: string | null;
      coupon_id?: number | null;
    },
    segmentIds?: number[],
  ): CampaignContent {
    let segments: number[];
    if (segmentIds) {
      segments = [...new Set(segmentIds)];
      if (!segments.length) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_009);
    } else if (campaign.is_prepared) {
      // A prepared campaign has no audience of its own: it is launched.
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_008);
    } else if (campaign.segment_ids?.length) {
      segments = campaign.segment_ids;
    } else if (campaign.segment_id) {
      segments = [campaign.segment_id];
    } else {
      // The segment was deleted after the draft was created.
      throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    }
    return {
      segment_ids: segments,
      channel: campaign.channel as CampaignChannel,
      template_name: campaign.template_name,
      template_language: campaign.template_language,
      template_variables: Array.isArray(campaign.template_variables)
        ? campaign.template_variables.map(String)
        : [],
      body: campaign.body,
      subject: campaign.subject,
      coupon_id: campaign.coupon_id ?? null,
    };
  }

  /**
   * Library template chosen for an email campaign: it must belong to the store
   * (the scoped client enforces it), be a library template and be active.
   */
  private async resolveEmailTemplate(
    dto: CrmCampaignContentDto,
  ): Promise<{ id: number; name: string; subject: string } | null> {
    if (dto.email_template_id === undefined || dto.email_template_id === null) {
      return null;
    }
    const template =
      dto.channel === 'email'
        ? await this.prisma.email_templates.findFirst({
            where: { id: dto.email_template_id, kind: 'library', is_active: true },
            select: { id: true, name: true, subject: true },
          })
        : null;
    if (!template) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID);
    }
    return template;
  }

  /**
   * The template chosen for the campaign only replaces its message when the
   * «Enviar este correo» switch is on (contract: off by default).
   */
  private activeTemplate<T>(dto: CrmCampaignContentDto, template: T | null): T | null {
    return template && dto.email_template_enabled === true ? template : null;
  }

  /**
   * Coupon of the `{{promotion.*}}` tokens: only for a campaign sent with an
   * active template (email library template, or the WhatsApp template with
   * «Enviar este WhatsApp» on, QUI-1132), and it must be a coupon of this
   * store (the scoped client enforces the store).
   */
  private async resolveCoupon(
    dto: CrmCampaignContentDto,
    content: CampaignContent,
  ): Promise<number | null> {
    if (dto.coupon_id === undefined || dto.coupon_id === null) return null;
    const templated =
      content.channel === 'whatsapp'
        ? dto.whatsapp_template_enabled === true
        : content.channel === 'email' && !!dto.email_template_enabled;
    if (!templated) return null;
    const coupon = await this.prisma.coupons.findFirst({
      where: { id: dto.coupon_id },
      select: { id: true },
    });
    if (!coupon) {
      throw new VendixHttpException(
        ErrorCodes.CRM_CAMPAIGN_004,
        'El cupón elegido no existe en esta tienda.',
      );
    }
    return coupon.id;
  }

  /**
   * The campaign's library template and its «Enviar este correo» switch
   * (scope `campaign`). Saved only here, with the campaign: the generic
   * assignments endpoint refuses the `campaign` scope.
   */
  private async assignTemplate(
    campaignId: number,
    templateId: number,
    enabled: boolean,
  ): Promise<void> {
    await this.assignments.upsert({
      scope: 'campaign',
      scope_ref: String(campaignId),
      channel: 'email',
      template_id: templateId,
      enabled,
    });
  }

  /** `email_template_id`/`email_template_name` of each campaign, from its assignment. */
  private async emailTemplatesOf(campaignIds: number[]) {
    const none = {
      email_template_id: null as number | null,
      email_template_name: null as string | null,
      email_template_enabled: false,
    };
    if (!campaignIds.length) return () => none;
    const assigned = await this.prisma.template_assignments.findMany({
      where: {
        scope: 'campaign',
        channel: 'email',
        scope_ref: { in: campaignIds.map(String) },
      },
      select: { scope_ref: true, template_id: true, enabled: true },
    });
    const templates = assigned.length
      ? await this.prisma.email_templates.findMany({
          where: { id: { in: assigned.map((row) => row.template_id) } },
          select: { id: true, name: true },
        })
      : [];
    return (campaignId: number) => {
      const row = assigned.find((item) => item.scope_ref === String(campaignId));
      if (!row) return none;
      return {
        email_template_id: row.template_id,
        email_template_name: templates.find((item) => item.id === row.template_id)?.name ?? null,
        email_template_enabled: row.enabled,
      };
    };
  }

  private contentFromDto(
    dto: CrmCampaignContentDto,
    template: { name: string; subject: string } | null = null,
  ): CampaignContent {
    const isWhatsapp = dto.channel === 'whatsapp';
    const segmentIds = dto.segment_ids?.length
      ? [...new Set(dto.segment_ids)]
      : dto.segment_id
        ? [dto.segment_id]
        : [];
    if (template) {
      // With a template the HTML is rendered at send time; `body` keeps a short
      // plain-text fallback so the campaign passes the same validations.
      return {
        segment_ids: segmentIds,
        channel: 'email',
        template_name: null,
        template_language: null,
        template_variables: [],
        body: template.name,
        subject: dto.subject?.trim() || template.subject,
      };
    }
    return {
      segment_ids: segmentIds,
      channel: dto.channel,
      template_name: isWhatsapp ? (dto.template?.name ?? null) : null,
      template_language: isWhatsapp ? (dto.template?.language ?? null) : null,
      template_variables: isWhatsapp ? (dto.template?.variables ?? []) : [],
      body: isWhatsapp ? null : dto.body?.trim() || null,
      subject: dto.channel === 'email' ? dto.subject?.trim() || null : null,
      coupon_id: dto.coupon_id ?? null,
    };
  }

  /**
   * WhatsApp marketing is template-only; SMS needs a text; email a subject
   * and a text. Placeholders outside the closed catalog are rejected.
   * Returns whether a WhatsApp template was verified in the local cache.
   */
  private async validateContent(content: CampaignContent): Promise<boolean> {
    const invalid = (detail: string) =>
      new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, detail);

    const texts = [content.body, content.subject, ...content.template_variables];
    const unknown = texts.flatMap((text) => unknownPlaceholders(text));
    if (unknown.length) {
      throw invalid(
        `Marcadores no permitidos: ${[...new Set(unknown)].join(', ')}. Usa datos del cliente o de la tienda, como {customer.first_name} o {store.name}.`,
      );
    }

    if (content.channel === 'sms') {
      if (!content.body) throw invalid('Un SMS necesita texto.');
      if (content.body.length > 1000) throw invalid('El SMS no puede superar 1000 caracteres.');
      return false;
    }
    if (content.channel === 'email') {
      if (!content.subject || !content.body) {
        throw invalid('Un correo necesita asunto y texto.');
      }
      return false;
    }

    if (!content.template_name || !content.template_language) {
      throw invalid('Las campañas de WhatsApp solo se envían con una plantilla aprobada.');
    }
    // QUI-1199: the store can keep several templates with the same name
    // and language (one per channel). Validate the one the campaign will send,
    // the same one `linkWhatsappTemplate` records as its assignment.
    const cached = await this.whatsappTemplateCandidates(
      content.template_name,
      content.template_language,
    );
    if (!cached.length) return false;
    const usable = pickCampaignTemplate(cached);
    if (!usable) {
      throw invalid('La plantilla debe estar aprobada en Meta y ser de categoría MARKETING.');
    }
    // QUI-1199 (D8): the dispatcher would not send a switched-off template.
    if (usable.is_active === false) {
      throw invalid('La plantilla está desactivada. Actívala en Configuración → Plantillas.');
    }
    // Same reading of the stored files as the dispatcher, so a carousel the
    // dispatcher would send is not refused here (QUI-1199 · E-W1).
    const blocker = waTemplateSendBlocker(
      usable.components,
      waTemplateStoredFiles(usable.header_media),
    );
    if (blocker) throw invalid(`Esta plantilla no se puede usar en campañas. ${blocker}`);
    const expected = countTemplateVariables(usable.components);
    if (expected !== null && expected !== content.template_variables.length) {
      throw invalid(`La plantilla espera ${expected} variables.`);
    }
    return true;
  }

  /** Every template of the store with this name and language, oldest first. */
  private whatsappTemplateCandidates(name: string, language: string): Promise<CampaignTemplateRow[]> {
    return this.prisma.crm_message_templates.findMany({
      where: { name, language },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        category: true,
        components: true,
        header_media: true,
        is_active: true,
      },
    });
  }

  /**
   * QUI-1132 · Contract of templates in flows: the template of a WhatsApp
   * campaign is its `campaign:<id>` assignment, with the «Enviar este WhatsApp»
   * switch the owner turned on in the wizard; the dispatcher reads it back with
   * `resolve`. Saved with the campaign, never apart: if it cannot be saved the
   * campaign is not created either.
   */
  private async linkWhatsappTemplate(
    campaignId: number,
    content: CampaignContent,
    enabled: boolean,
  ): Promise<void> {
    if (content.channel !== 'whatsapp' || !content.template_name || !content.template_language) {
      return;
    }
    try {
      const template = pickCampaignTemplate(
        await this.whatsappTemplateCandidates(content.template_name, content.template_language),
      );
      // A template Vendix does not keep yet (typed by name) is sent by name, as before.
      if (!template) return;
      await this.assignments.upsert({
        scope: 'campaign',
        scope_ref: String(campaignId),
        channel: 'whatsapp',
        template_id: template.id,
        enabled,
      });
    } catch (error) {
      this.logger.warn(
        `Campaign ${campaignId}: WhatsApp template link not saved (${(error as Error)?.message})`,
      );
      await this.prisma.crm_campaigns.deleteMany({ where: { id: campaignId, status: 'draft' } });
      throw error;
    }
  }

  /** A launch keeps the template and switch of its prepared campaign. */
  private async copyWhatsappAssignment(sourceId: number, campaignId: number): Promise<void> {
    const source = await this.prisma.template_assignments.findFirst({
      where: { scope: 'campaign', scope_ref: String(sourceId), channel: 'whatsapp' },
      select: { template_id: true, enabled: true },
    });
    if (!source) return;
    await this.assignments.upsert({
      scope: 'campaign',
      scope_ref: String(campaignId),
      channel: 'whatsapp',
      template_id: source.template_id,
      enabled: source.enabled,
    });
  }

  /**
   * A WhatsApp campaign only sends approved templates: with «Enviar este
   * WhatsApp» off it would never send anything, so it is not saved.
   */
  private assertWhatsappSwitch(content: CampaignContent, dto: CrmCampaignContentDto): void {
    if (content.channel === 'whatsapp' && dto.whatsapp_template_enabled !== true) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, WHATSAPP_SWITCH_OFF);
    }
  }

  /** Same rule when sending: an assignment with the switch off never goes out. */
  private async assertWhatsappSwitchOn(campaignId: number): Promise<void> {
    const assigned = await this.prisma.template_assignments.findFirst({
      where: { scope: 'campaign', scope_ref: String(campaignId), channel: 'whatsapp' },
      select: { enabled: true },
    });
    if (!assigned) return;
    if (!assigned.enabled) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, WHATSAPP_SWITCH_OFF);
    }
    // P3-4: the assigned template must still be sendable (approved, every
    // file in Vendix) before the cost is confirmed, not only at dispatch.
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
    const active = await this.assignments.resolve(storeId, 'campaign', campaignId, 'whatsapp');
    if (!active) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, WHATSAPP_TEMPLATE_UNSENDABLE);
    }
  }

  /** In dry-run nothing is sent, so no real channel is needed (same as `MessagingService`). */
  private async assertChannelConnected(storeId: number, channel: CampaignChannel) {
    if (this.messaging.isDryRun()) return;
    const row = await this.prisma.social_channels.findFirst({
      where: {
        store_id: storeId,
        channel_type: channel,
        provider: PROVIDER_BY_CAMPAIGN_CHANNEL[channel],
        status: 'connected',
      },
      select: { id: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_006);
  }

  private async smsRemaining(storeId: number, now: Date): Promise<number | null> {
    const row = await this.prisma.social_channels.findFirst({
      where: { store_id: storeId, channel_type: 'sms', provider: 'sns_sms', status: 'connected' },
      select: { monthly_spend_limit: true, monthly_spend_used: true, spend_period_start: true },
    });
    return row ? this.smsSpend.snapshot(row, now).remaining : null;
  }

  private parseSchedule(value: string | undefined): Date | null {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_007);
    }
    return date;
  }

  /** A prepared campaign that can still be launched (not archived). */
  private async preparedOrFail(id: number) {
    const campaign = await this.findOrFail(id);
    if (!campaign.is_prepared || campaign.status !== 'draft') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    return campaign;
  }

  private async findOrFail(id: number) {
    const campaign = await this.prisma.crm_campaigns.findFirst({
      where: { id },
      select: CAMPAIGN_SELECT,
    });
    if (!campaign) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
    return campaign;
  }

  /**
   * Presents campaigns with `segments` (id and name of every segment of the
   * send, in order; deleted ones are left out), read in a single query.
   */
  private async withSegments<
    T extends {
      estimated_cost: Prisma.Decimal | null;
      segment_ids?: number[] | null;
      segment: { id: number; name: string } | null;
    },
  >(
    campaigns: T[],
  ): Promise<
    Array<
      Omit<T, 'estimated_cost'> & {
        estimated_cost: number | null;
        segments: Array<{ id: number; name: string }>;
      }
    >
  > {
    const ids = [...new Set(campaigns.flatMap((row) => row.segment_ids ?? []))];
    const names = ids.length
      ? await this.prisma.crm_segments.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true },
        })
      : [];
    const byId = new Map(names.map((row) => [row.id, row]));
    return campaigns.map((campaign) => {
      const segments = campaign.segment_ids?.length
        ? campaign.segment_ids
            .map((segmentId) => byId.get(segmentId))
            .filter((row): row is { id: number; name: string } => !!row)
        : campaign.segment
          ? [campaign.segment]
          : [];
      return {
        ...campaign,
        estimated_cost: campaign.estimated_cost === null ? null : Number(campaign.estimated_cost),
        segments,
      };
    });
  }
}

/** Highest `{{n}}` of the BODY component, or `null` when it cannot be read. */
function countTemplateVariables(components: unknown): number | null {
  if (!Array.isArray(components)) return null;
  const body = components.find(
    (item) => item && typeof item === 'object' && (item as { type?: string }).type === 'BODY',
  ) as { text?: unknown } | undefined;
  if (!body || typeof body.text !== 'string') return null;
  // Same reading as the editor and the sender (`{{ 1 }}` counts too).
  return waTemplateBodyVariableCount(body.text);
}

