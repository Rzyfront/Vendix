import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  advertisingSendWindow,
  advertisingWaitsUntil,
  nextAdvertisingTime,
  type AdvertisingSendWindow,
} from '../../../../../messaging/advertising-window';
import {
  type LoyaltyBenefitInput,
  type LoyaltyCardChannel,
  LoyaltyCardChannelRegistry,
  loyaltyAccountId,
  type LoyaltyPrizeCost,
} from '../../../../../messaging/queue/loyalty-card-channel.registry';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { MessagingPricesService } from '../../../../../messaging/pricing/messaging-prices.service';
import { SmsSpendService } from '../../../../../messaging/spend/sms-spend.service';
import { maskAddress } from '../../../../../messaging/utils/mask-address.util';
import { movedTo } from '../../../loyalty/campaigns/campaign-benefit.rules';
import { TemplateAssignmentsService } from '../../../template-flows/template-assignments.service';
import { resolveCrmViewer } from '../shared/crm-access';
import { CrmSegmentQueryService } from '../segments/crm-segment-query.service';
import {
  waTemplateBodyVariableCount,
  waTemplateSendBlocker,
} from '../templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../../template-flows/carousel-media';
import {
  CAMPAIGN_CHANNEL_TRAITS,
  CampaignAudience,
  CampaignChannel,
  PROVIDER_BY_CAMPAIGN_CHANNEL,
  buildAudience,
  estimateCampaignCost,
  mergeSegmentRecipients,
  renderPlaceholders,
  unknownConsentCount,
  unknownPlaceholders,
} from './crm-campaign-audience';
import {
  type CampaignRecipientStatus,
  CreateCrmCampaignDto,
  CrmCampaignContentDto,
  CrmCampaignLaunchAudienceDto,
  CrmCampaignRecipientsQueryDto,
  CrmCampaignsQueryDto,
  EstimateCrmCampaignDto,
  LaunchCrmCampaignDto,
  RescheduleCrmCampaignDto,
  UpdateCrmCampaignDto,
} from './dto/crm-campaigns.dto';
import type { ResolvedSegment } from '../segments/crm-segment-query.service';
import { pickCampaignTemplate, type CampaignTemplateCandidate } from './campaign-template-pick';
import { campaignRecipientTokens } from './campaign-recipient-tokens';
import {
  dispatchedCosts,
  prizesGrew,
  sendCost,
  type ConfirmedPrizes,
  type DispatchedCost,
} from './campaign-cost';
import { NO_RECIPIENTS_LEFT, campaignFailureText, cardNoticeNote, campaignMessageFailureText, isUnconfirmedFailure } from './campaign-failure-text';
import {
  campaignAnswersSql,
  campaignCustomersSql,
  campaignRecipientsSql,
  type CampaignAnswersRow,
  type CampaignResult,
  type RecipientResultRow,
} from './campaign-recipients.sql';
import type { CampaignSendVia } from './campaign-senders';
import { chatAccess } from '../conversations/crm-inbox-viewer';
import { TemplateTokenResolver } from '../../../template-flows/template-token-resolver.service';

/** Largest audience one campaign may have (`CRM_CAMPAIGN_MAX_RECIPIENTS`). */
export const DEFAULT_CAMPAIGN_MAX_RECIPIENTS = 5000;
/** Emitted when a campaign starts sending now; `CrmCampaignDispatcher` listens. */
export const CRM_CAMPAIGN_DISPATCH_EVENT = 'crm.campaign.dispatch';
/** Estimates are compared at the 4 decimals of the spend counter. */
const COST_TOLERANCE = 0.00005;

/** Launches listed in the history of a prepared campaign. */
const LAUNCH_HISTORY_LIMIT = 50;
/** The same launch (campaign, segments, date) is taken once in this time (QUI-1482). */
const LAUNCH_REPEAT_SECONDS = 120;
const NAME_MAX = 120;
/** What fits in the notice of a card. */
const CARD_MESSAGE_MAX = 160;
const LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|co|net|org|io|app|me|ly|link|store|shop|site)\b/i;

/** Results of a send, counted from its messages: total = sent + failed + pending. */
export interface CampaignResults {
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  pending: number;
  /** Sum of the price Vendix kept for each message, only when every one that left has it (SMS). */
  charged: number | null;
  /** Not delivered, but maybe charged: bounced, or never confirmed by the provider. */
  maybe_charged: number;
}

/** What saving a campaign needs once its content was checked. */
interface PreparedSave {
  content: CampaignContent;
  template: { id: number; name: string; subject: string } | null;
  template_enabled: boolean;
  whatsapp_enabled: boolean;
  coupon_id: number | null;
}

/** A scheduled send with the cost it would have with other content (QUI-1482). */
export interface ScheduledSendEstimate {
  id: number;
  scheduled_at: Date;
  segments: Array<{ id: number; name: string }>;
  recipients: number;
  recipients_unknown_consent: number;
  estimated_cost: number;
  /** Cost confirmed when it was scheduled. */
  confirmed_cost: number;
  /** «Tarjeta de fidelidad» only. */
  prize_cost?: LoyaltyPrizeCost;
}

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
  /** «Tarjeta de fidelidad» only (QUI-1492); its message is `body`. */
  loyalty_benefit?: LoyaltyBenefitInput | null;
  /** When it goes out, to check the benefit against that moment; now without it. */
  send_at?: Date | null;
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
  /** QUI-1482: part of `recipients` without a recorded permission. */
  recipients_unknown_consent: number;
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
  /** Retry only (QUI-1482): failed messages that must not be sent again. */
  excluded_not_retryable?: number;
  /** Segments of the card only (QUI-1492): already got every contact of the week. */
  excluded_limit?: number;
  /** …and why, when it is not their fault: the store turned those contacts off (0 a week). */
  notices_off?: boolean;
  /** «Tarjeta de fidelidad» only: what the rewards may cost the store. */
  prize_cost?: LoyaltyPrizeCost;
  /** When the double stamp of this send ends, already moved to its day. */
  benefit_ends_at?: Date | null;
  /** Preview with the data of the first eligible recipient; `null` without any. */
  sample: CampaignSample | null;
}

export interface EvaluatedCampaign {
  estimate: CampaignEstimate;
  audience: CampaignAudience;
  store_name: string;
  /** Card this send is about: it counts for the weekly limit of its holders. */
  loyalty_program_id?: number | null;
}

export const CAMPAIGN_SELECT = {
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
  loyalty_benefit: { select: { kind: true, starts_at: true, ends_at: true, coupon_id: true } },
  _count: { select: { launches: true } },
} as const;

export type CampaignRow = Prisma.crm_campaignsGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

/** What the history shows of each recipient (QUI-1482). */
export const RECIPIENT_SELECT = {
  id: true,
  status: true,
  error_code: true,
  error_message: true,
  status_reason_code: true,
  sent_at: true,
  delivered_at: true,
  read_at: true,
  failed_at: true,
  cost_amount: true,
  subject: true,
  body: true,
  template_variables: true,
  template_key: true,
  email_template_id: true,
  storage_status: true,
  html_s3_key: true,
  content_protected: true,
  conversation: {
    select: {
      id: true,
      contact_address: true,
      assigned_user_id: true,
      customer: { select: { id: true, first_name: true, last_name: true, legal_name: true } },
    },
  },
} as const;

type RecipientRow = Prisma.crm_messagesGetPayload<{ select: typeof RECIPIENT_SELECT }>;

/** First answer of a recipient, as it reads in the chat. */
interface RecipientReply {
  id: number;
  body: string | null;
  media: Prisma.JsonValue;
}

/** Filters of the first version of the list, before each figure was a filter. */
const RESULT_OF_STATUS: Record<CampaignRecipientStatus, CampaignResult> = {
  queued: 'pending',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  bounced: 'failed',
};

/** Every word of `text` in the name of the person or the company. */
export function nameSearch(text: string): Prisma.usersWhereInput {
  return {
    AND: text
      .trim()
      .split(/\s+/)
      .map((word) => ({
        OR: [
          { first_name: { contains: word, mode: 'insensitive' as const } },
          { last_name: { contains: word, mode: 'insensitive' as const } },
          { legal_name: { contains: word, mode: 'insensitive' as const } },
        ],
      })),
  };
}

/** A company only has `legal_name`: without it the list would say «Sin nombre». */
function customerRef(
  customer: { id: number; first_name: string | null; last_name: string | null; legal_name: string | null } | null,
) {
  if (!customer) return null;
  const { legal_name, ...person } = customer;
  return person.first_name?.trim() || person.last_name?.trim()
    ? person
    : { ...person, first_name: legal_name };
}

const MEDIA_LABELS: Record<string, string> = {
  image: 'Imagen',
  audio: 'Audio',
  voice: 'Audio',
  video: 'Video',
  document: 'Documento',
  sticker: 'Sticker',
  location: 'Ubicación',
};
const REPLY_PREVIEW_MAX = 300;

/** Text of an answer, or what was sent when it had no text. */
function replyPreview(reply: RecipientReply): string {
  const text = reply.body?.trim();
  if (text) return text.length > REPLY_PREVIEW_MAX ? `${text.slice(0, REPLY_PREVIEW_MAX)}…` : text;
  const first = Array.isArray(reply.media) ? (reply.media[0] as { type?: unknown } | null) : null;
  return MEDIA_LABELS[String(first?.type)] ?? 'Archivo';
}

/** Body variables of a queued message: a plain list, or inside its template parts. */
function sentVariables(stored: unknown): string[] {
  const list = Array.isArray(stored)
    ? stored
    : (stored as { variables?: unknown } | null)?.variables;
  return Array.isArray(list) ? list.map(String) : [];
}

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

const EMAIL_TEMPLATE_UNSENDABLE =
  'La plantilla de correo de la campaña ya no se puede enviar: se borró o está desactivada. Edita la campaña y elige otra.';

/** Why Meta does not let a template out, by its status. */
const TEMPLATE_STATE_TEXT: Record<string, string> = {
  PENDING: 'Meta todavía la está revisando.',
  IN_APPEAL: 'Meta todavía la está revisando.',
  REJECTED: 'Meta la rechazó.',
  PAUSED: 'Meta la pausó por baja calidad.',
  DISABLED: 'Meta la deshabilitó.',
  PENDING_DELETION: 'Se está eliminando en Meta.',
  DELETED: 'Se eliminó en Meta.',
};

function templateStateText(rows: CampaignTemplateCandidate[]): string {
  const state = rows.map((row) => TEMPLATE_STATE_TEXT[row.status]).find(Boolean);
  return state ? `${state} Edita la campaña y elige otra.` : '';
}

/** Columns of a campaign that hold its content and segments. */
function contentColumns(content: CampaignContent) {
  return {
    channel: content.channel,
    segment_id: content.segment_ids[0] ?? null,
    segment_ids: content.segment_ids,
    template_name: content.template_name,
    template_language: content.template_language,
    template_variables: content.template_name
      ? (content.template_variables as Prisma.InputJsonValue)
      : Prisma.DbNull,
    body: content.body,
    subject: content.subject,
  };
}

/** Matches the row only as it was read (a `Date` drops the microseconds of the column). */
function unchangedSince(updatedAt: Date | null | undefined) {
  return updatedAt
    ? { updated_at: { gte: updatedAt, lt: new Date(updatedAt.getTime() + 1) } }
    : {};
}

/** Whether a segment asks about the loyalty card. */
const usesLoyalty = (filter: unknown) => (JSON.stringify(filter) ?? '').includes('"loyalty.');

/** The same content, to go out at `at`: its benefit starts with it. */
function contentAt(content: CampaignContent, at: Date): CampaignContent {
  if (!content.loyalty_benefit) return content;
  return { ...content, loyalty_benefit: movedTo(content.loyalty_benefit, at), send_at: at };
}

/** A draft without a date: its benefit starts when it goes out, not when it was saved. */
function startingAt(content: CampaignContent, now: Date): CampaignContent {
  const benefit = content.loyalty_benefit;
  // One already over is not moved: it is refused, and the draft can be edited.
  if (!benefit || content.send_at || benefit.starts_at >= now) return content;
  return benefit.ends_at && benefit.ends_at <= now ? content : contentAt(content, now);
}

/** The people and the rewards of an estimate; `null` when it gives none. */
function prizesOf(
  estimate: Pick<CampaignEstimate, 'recipients' | 'prize_cost'>,
): ConfirmedPrizes | null {
  return estimate.prize_cost
    ? { recipients: estimate.recipients, prize_cost: estimate.prize_cost.amount }
    : null;
}

/** Columns that keep what was confirmed; `null` clears them if an edit removes the rewards. */
function confirmedColumns(prizes: ConfirmedPrizes | null) {
  return {
    confirmed_recipients: prizes?.recipients ?? null,
    confirmed_prize_cost: prizes?.prize_cost ?? null,
  };
}

/** Rewards of several sends together; unknown as soon as one is. */
function totalPrizeCost(sends: ScheduledSendEstimate[]): LoyaltyPrizeCost | undefined {
  const costs = sends.flatMap((send) => send.prize_cost ?? []);
  if (!costs.length) return undefined;
  const { currency, basis } = costs[0];
  const amount = costs.reduce<number | null>(
    (sum, cost) => (sum === null || cost.amount === null ? null : sum + cost.amount),
    0,
  );
  return { amount, currency, basis };
}

function totalCost(sends: Array<{ estimated_cost: number }>): number {
  return Number(sends.reduce((sum, send) => sum + send.estimated_cost, 0).toFixed(4));
}

interface CampaignCounters {
  id: number;
  channel: string;
  status: string;
  recipients_total: number;
  recipients_sent: number;
  recipients_failed: number;
}

interface StatusGroup {
  status: string;
  error_code?: string | null;
  error_message?: string | null;
  status_reason_code?: string | null;
  _count: { _all: number; cost_amount?: number };
  _sum?: { cost_amount: Prisma.Decimal | number | null };
}

/** `null` when the send has no messages. `read` implies delivered and sent. */
function resultsOf(channel: string, groups: StatusGroup[]): CampaignResults | null {
  if (!groups.length) return null;
  const count = (...statuses: string[]) =>
    groups
      .filter((group) => statuses.includes(group.status))
      .reduce((sum, group) => sum + group._count._all, 0);
  const left = groups.filter((group) => ['sent', 'delivered', 'read'].includes(group.status));
  const priced =
    left.length > 0 && left.every((group) => group._count.cost_amount === group._count._all);
  return {
    sent: count('sent', 'delivered', 'read'),
    delivered: count('delivered', 'read'),
    read: count('read'),
    failed: count('failed', 'bounced'),
    pending: count('queued', 'sending'),
    charged: priced
      ? Number(
          left.reduce((sum, group) => sum + Number(group._sum?.cost_amount ?? 0), 0).toFixed(4),
        )
      : null,
    maybe_charged: groups
      .filter(
        (group) =>
          group.status === 'bounced' ||
          (group.status === 'failed' && isUnconfirmedFailure(channel, group)),
      )
      .reduce((sum, group) => sum + group._count._all, 0),
  };
}

/**
 * The state follows the messages too: a closed send where nothing left reads
 * as failed, and one closed as failed whose delivery was told later, as sent.
 */
function statusOf<S extends string>(status: S, results: CampaignResults): S | 'sent' | 'failed' {
  if (status === 'sent' && !results.sent && !results.pending) return 'failed';
  if (status === 'failed' && results.sent) return 'sent';
  return status;
}

function applyResults<T extends CampaignCounters>(row: T, results: CampaignResults | null) {
  const counted = results ? results.sent + results.failed + results.pending : 0;
  if (!results || !counted) {
    // Before QUI-1482 a send with nobody left to receive it closed as «sent».
    const nobodyLeft = row.status === 'sent' && row.recipients_total === 0;
    return {
      ...row,
      status: nobodyLeft ? ('failed' as const) : (row.status as T['status']),
      failure_reason: nobodyLeft ? NO_RECIPIENTS_LEFT : null,
      recipients_delivered: 0,
      recipients_read: 0,
      recipients_pending: 0,
      recipients_maybe_charged: 0,
      charged_cost: null,
      waiting_until: null,
    };
  }
  return {
    ...row,
    status: statusOf(row.status as T['status'], results),
    failure_reason: null,
    recipients_total: counted,
    recipients_sent: results.sent,
    recipients_delivered: results.delivered,
    recipients_read: results.read,
    recipients_failed: results.failed,
    recipients_pending: results.pending,
    recipients_maybe_charged: results.maybe_charged,
    charged_cost: results.charged,
    // QUI-1495: what has not gone out waits for the legal hours.
    waiting_until:
      row.status === 'sending' &&
      results.pending &&
      CAMPAIGN_CHANNEL_TRAITS[row.channel as CampaignChannel]?.advertising_hours !== false
        ? advertisingWaitsUntil()
        : null,
  };
}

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
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly loyaltyCards?: LoyaltyCardChannelRegistry,
  ) {}

  async estimate(dto: EstimateCrmCampaignDto): Promise<CampaignEstimate> {
    const content = this.contentFromDto(
      dto,
      this.activeTemplate(dto, await this.resolveEmailTemplate(dto)),
      this.parseSchedule(dto.scheduled_at, dto.channel),
    );
    return (await this.evaluate(content)).estimate;
  }

  /** Timezone of the store, to tell a date to whoever approves the campaign. */
  timezone(): Promise<string> {
    return resolveStoreTimezone(this.prisma, this.storeId());
  }

  /** Estimate of a saved campaign; `at` is the new date the person is choosing. */
  async estimateSaved(id: number, at?: string): Promise<CampaignEstimate> {
    const campaign = await this.findOrFail(id);
    const saved = this.contentFromCampaign(campaign);
    const date = this.parseSchedule(at, campaign.channel);
    const content = date ? contentAt(saved, date) : startingAt(saved, new Date());
    await this.assertTemplateSendable(campaign.id, content.channel);
    return (await this.evaluate(content)).estimate;
  }

  /** When a send confirmed for `at` (now without a date) goes out (QUI-1495). */
  sendWindow(at?: string): AdvertisingSendWindow {
    return advertisingSendWindow(at ? new Date(at) : null);
  }

  /** When the notice of a benefit sounds if it is given at `at`: hours of the store (QUI-1492). */
  async cardNoticeWindow(at?: string): Promise<AdvertisingSendWindow> {
    const storeId = this.storeId();
    const channel = await this.loyaltyCard(storeId);
    return channel.soundsAt(storeId, at ? new Date(at) : new Date());
  }

  /** Estimate of launching a prepared campaign to `segment_ids` (QUI-1133). */
  async estimateLaunch(id: number, dto: CrmCampaignLaunchAudienceDto): Promise<CampaignEstimate> {
    const source = await this.launchableOrFail(id);
    const content = contentAt(
      this.contentFromCampaign(source, dto.segment_ids),
      this.parseSchedule(dto.scheduled_at, source.channel) ?? new Date(),
    );
    // QUI-1482: a template that can no longer be sent is told here, with its reason.
    await this.assertTemplateSendable(source.id, content.channel);
    return (await this.evaluate(content)).estimate;
  }

  /**
   * Launches a prepared campaign (QUI-1133): copies its content into a new
   * campaign over `segment_ids`, linked to the prepared one, and confirms it
   * through {@link send} (same cost check, limits, schedule and dispatcher).
   * A launch that is refused leaves nothing behind.
   *
   * QUI-1482: a send already made can be launched again to other segments: it
   * keeps the content it was confirmed with. The same launch asked twice (double tap, retry, two tabs) is
   * taken once; editing the campaign in between makes it a different one.
   */
  async launch(id: number, dto: LaunchCrmCampaignDto, via: CampaignSendVia = null) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const source = await this.launchableOrFail(id);
    const scheduledAt = this.parseSchedule(dto.scheduled_at, source.channel);
    const content = contentAt(
      this.contentFromCampaign(source, dto.segment_ids),
      scheduledAt ?? new Date(),
    );
    const key = [
      'crm:campaign:launch',
      viewer.store_id,
      source.id,
      source.updated_at?.getTime() ?? 0,
      [...content.segment_ids].sort((a, b) => a - b).join('-'),
      scheduledAt?.getTime() ?? 'now',
    ].join(':');
    if ((await this.redis.set(key, '1', 'EX', LAUNCH_REPEAT_SECONDS, 'NX')) !== 'OK') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_010);
    }
    let createdId: number | null = null;
    try {
      const created = await this.prisma.crm_campaigns.create({
        data: {
          store_id: viewer.store_id,
          name: source.name,
          ...contentColumns(content),
          status: 'draft',
          scheduled_at: scheduledAt,
          launched_from_id: source.is_prepared ? source.id : source.launched_from_id,
          coupon_id: source.coupon_id,
          created_by_user_id: viewer.user_id,
        },
        select: { id: true },
      });
      createdId = created.id;
      // QUI-1131/QUI-1132: a launch sends the same template (and switch) as its prepared campaign.
      await this.copyAssignments(source.id, created.id);
      await this.saveBenefit(created.id, content);
      // Edited while it was being copied: the copy could mix both versions.
      const unchanged = await this.prisma.crm_campaigns.count({
        where: { id: source.id, status: source.status, ...unchangedSince(source.updated_at) },
      });
      if (!unchanged) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
      return await this.send(created.id, dto.confirm_estimated_cost, via, dto.confirm_prizes);
    } catch (error) {
      // Refused: still a draft without messages, so it is not history and the
      // person may confirm again at once. If it was already taken to send, the
      // error came later: it stays, and repeating it stays blocked.
      const refused = createdId === null || (await this.discardDraft(createdId));
      if (refused) await this.redis.del(key).catch(() => undefined);
      throw error;
    }
  }

  async create(dto: CreateCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    if (dto.prepared) {
      // Prepared campaigns go through `createPrepared` (the controller routes them).
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004);
    }
    const scheduledAt = this.parseSchedule(dto.scheduled_at, dto.channel);
    const save = await this.checkContent(dto, scheduledAt);
    const { estimate } = await this.evaluate(save.content);

    const campaign = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: dto.name.trim(),
        ...contentColumns(save.content),
        status: 'draft',
        scheduled_at: scheduledAt,
        estimated_cost: estimate.estimated_cost,
        coupon_id: save.coupon_id,
        created_by_user_id: viewer.user_id,
      },
      select: CAMPAIGN_SELECT,
    });
    await this.linkNewCampaign(campaign.id, save);
    return { ...(await this.presentSaved(campaign, save)), estimate };
  }

  /**
   * Saves the content "ready to launch" (QUI-1133): validated for its channel
   * now, without schedule or cost; those belong to each launch. Its segments,
   * if any, are the suggested ones and may change on each launch (QUI-1482).
   */
  async createPrepared(dto: CreateCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    this.assertNoSchedule(dto);
    const save = await this.checkContent(dto);
    await this.validateContent(save.content);
    await this.assertSegmentsExist(save.content.segment_ids);

    const campaign = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: dto.name.trim(),
        ...contentColumns(save.content),
        status: 'draft',
        is_prepared: true,
        coupon_id: save.coupon_id,
        created_by_user_id: viewer.user_id,
      },
      select: CAMPAIGN_SELECT,
    });
    await this.linkNewCampaign(campaign.id, save);
    return { ...(await this.presentSaved(campaign, save)), estimate: null };
  }

  /**
   * Edits a draft or a prepared campaign (QUI-1482); `prepared` turns a draft
   * into a prepared one. Sends already made or scheduled are copies and keep
   * what was confirmed. With `update_scheduled` the ones still scheduled take
   * the new content too, only if the person confirmed what they cost now.
   * Everything is saved together or not at all: a send that starts meanwhile
   * either waits for the whole change or refuses it.
   */
  async update(id: number, dto: UpdateCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const campaign = await this.findOrFail(id);
    if (campaign.status !== 'draft') throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    const prepared = campaign.is_prepared || dto.prepared === true;
    if (prepared) this.assertNoSchedule(dto);
    const scheduledAt = this.parseSchedule(dto.scheduled_at, dto.channel);
    const save = await this.checkContent(dto, scheduledAt);
    let estimate: CampaignEstimate | null = null;
    if (prepared) {
      await this.validateContent(save.content);
      await this.assertSegmentsExist(save.content.segment_ids);
    } else {
      estimate = (await this.evaluate(save.content)).estimate;
    }

    const sends =
      campaign.is_prepared && dto.update_scheduled
        ? await this.evaluateScheduled(id, save.content)
        : [];
    const total = totalCost(sends);
    if (sends.length) {
      const confirmed = dto.confirm_scheduled_cost;
      if (confirmed === undefined || Math.abs(total - confirmed) > COST_TOLERANCE) {
        throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_003, undefined, {
          estimated_cost: total,
          confirmed_cost: confirmed ?? null,
        });
      }
      this.assertPrizes(
        {
          recipients: sends.reduce((sum, send) => sum + send.recipients, 0),
          prize_cost: totalPrizeCost(sends),
        },
        dto.confirm_scheduled_prizes,
      );
      await this.assertChannelConnected(viewer.store_id, save.content.channel);
    }

    const name = dto.name.trim();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const saved = await tx.crm_campaigns.updateMany({
        where: {
          id,
          store_id: viewer.store_id,
          status: 'draft',
          ...unchangedSince(campaign.updated_at),
        },
        data: {
          name,
          ...contentColumns(save.content),
          coupon_id: save.coupon_id,
          is_prepared: prepared,
          scheduled_at: scheduledAt,
          estimated_cost: estimate?.estimated_cost ?? null,
        },
      });
      if (saved.count === 0) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
      await this.saveAssignments(id, save, tx, !!campaign.loyalty_benefit);
      for (const send of sends) {
        // Its segments are its own; the content is the new one.
        const { segment_id: _first, segment_ids: _all, ...columns } = contentColumns(save.content);
        const moved = await tx.crm_campaigns.updateMany({
          where: {
            id: send.id,
            store_id: viewer.store_id,
            status: 'scheduled',
            scheduled_at: { gt: new Date() },
          },
          data: {
            name,
            ...columns,
            coupon_id: save.coupon_id,
            estimated_cost: send.estimated_cost,
            ...confirmedColumns(prizesOf(send)),
          },
        });
        if (moved.count === 0) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
        const content = contentAt(save.content, send.scheduled_at);
        await this.saveAssignments(send.id, { ...save, content }, tx, !!campaign.loyalty_benefit);
      }
    });

    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: {
        reason: 'crm_campaign_updated',
        channel: save.content.channel,
        converted_to_prepared: prepared && !campaign.is_prepared,
        updated_sends: sends.map((send) => send.id),
        ...(sends.length ? { updated_sends_cost: total } : {}),
      },
    });
    return { ...(await this.get(id)), estimate };
  }

  /** What the scheduled sends of a prepared campaign would cost with `dto` (QUI-1482). */
  async estimateScheduled(id: number, dto: CrmCampaignContentDto) {
    await this.preparedOrFail(id);
    const { content } = await this.checkContent(dto);
    const sends = await this.evaluateScheduled(id, content);
    const prize_cost = totalPrizeCost(sends);
    return {
      sends,
      recipients: sends.reduce((sum, send) => sum + send.recipients, 0),
      recipients_unknown_consent: sends.reduce((sum, send) => sum + send.recipients_unknown_consent, 0),
      estimated_cost: totalCost(sends),
      ...(prize_cost && { prize_cost }),
      currency: 'USD' as const,
    };
  }

  private async evaluateScheduled(
    id: number,
    content: CampaignContent,
  ): Promise<ScheduledSendEstimate[]> {
    const rows = await this.withSegments<CampaignRow>(
      await this.prisma.crm_campaigns.findMany({
        where: { launched_from_id: id, status: 'scheduled', scheduled_at: { gt: new Date() } },
        orderBy: { scheduled_at: 'asc' },
        select: CAMPAIGN_SELECT,
      }),
    );
    const sends: ScheduledSendEstimate[] = [];
    for (const row of rows) {
      const { segment_ids } = this.contentFromCampaign(row);
      const { estimate } = await this.evaluate(
        contentAt({ ...content, segment_ids }, row.scheduled_at as Date),
      );
      this.assertWithinLimits(estimate);
      sends.push({
        id: row.id,
        scheduled_at: row.scheduled_at as Date,
        segments: row.segments,
        recipients: estimate.recipients,
        recipients_unknown_consent: estimate.recipients_unknown_consent,
        estimated_cost: estimate.estimated_cost,
        confirmed_cost: row.estimated_cost ?? 0,
        ...(estimate.prize_cost && { prize_cost: estimate.prize_cost }),
      });
    }
    return sends;
  }

  /** A new prepared campaign with the content and segments of another one (QUI-1482). */
  async duplicate(id: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const source = await this.findOrFail(id);
    const suffix = ' (copia)';
    const created = await this.prisma.crm_campaigns.create({
      data: {
        store_id: viewer.store_id,
        name: `${source.name.slice(0, NAME_MAX - suffix.length)}${suffix}`,
        channel: source.channel,
        segment_id: source.segment_id,
        segment_ids: source.segment_ids,
        template_name: source.template_name,
        template_language: source.template_language,
        template_variables:
          source.template_variables === null
            ? Prisma.DbNull
            : (source.template_variables as Prisma.InputJsonValue),
        body: source.body,
        subject: source.subject,
        status: 'draft',
        is_prepared: true,
        coupon_id: source.coupon_id,
        created_by_user_id: viewer.user_id,
      },
      select: { id: true },
    });
    try {
      await this.copyAssignments(source.id, created.id);
      if (source.loyalty_benefit) {
        await this.saveBenefit(created.id, {
          channel: source.channel as CampaignChannel,
          body: source.body,
          loyalty_benefit: movedTo(source.loyalty_benefit as LoyaltyBenefitInput, new Date()),
        });
      }
    } catch (error) {
      await this.discardDraft(created.id);
      throw error;
    }
    return this.get(created.id);
  }

  /** Moves a scheduled send that has not started, confirming its cost again (QUI-1482). */
  async reschedule(id: number, dto: RescheduleCrmCampaignDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const campaign = await this.findOrFail(id);
    if (campaign.status !== 'scheduled') throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    const scheduledAt = this.parseSchedule(dto.scheduled_at, campaign.channel);
    const content = contentAt(this.contentFromCampaign(campaign), scheduledAt ?? new Date());
    await this.assertTemplateSendable(campaign.id, content.channel);
    const { estimate } = await this.evaluate(content);
    this.assertConfirmed(estimate, dto.confirm_estimated_cost);
    const prizes = this.assertPrizes(estimate, dto.confirm_prizes);
    await this.assertChannelConnected(viewer.store_id, content.channel);
    // The date and the benefit move together, or neither does.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const moved = await tx.crm_campaigns.updateMany({
        where: {
          id,
          store_id: viewer.store_id,
          status: 'scheduled',
          scheduled_at: { gt: new Date() },
          ...unchangedSince(campaign.updated_at),
        },
        data: {
          scheduled_at: scheduledAt,
          estimated_cost: estimate.estimated_cost,
          ...(prizes && confirmedColumns(prizes)),
        },
      });
      if (moved.count === 0) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
      await this.saveBenefit(id, content, tx);
    });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: {
        reason: 'crm_campaign_rescheduled',
        from: campaign.scheduled_at?.toISOString() ?? null,
        scheduled_at: scheduledAt?.toISOString() ?? null,
        recipients: estimate.recipients,
        estimated_cost: estimate.estimated_cost,
      },
    });
    return this.get(id);
  }

  /**
   * Confirms the estimate and starts (or schedules) the campaign. The
   * confirmed cost must equal the estimate recomputed now: if the segment,
   * consents or content changed since the owner looked, the send is refused.
   * A loyalty card costs nothing to send: there `confirmedPrizes` is what is
   * compared, the people and what their rewards may cost (QUI-1492).
   */
  async send(
    id: number,
    confirmedCost: number,
    via: CampaignSendVia = null,
    confirmedPrizes?: ConfirmedPrizes | null,
  ) {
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

    const now = new Date();
    const content = startingAt(this.contentFromCampaign(campaign), now);
    await this.assertTemplateSendable(campaign.id, content.channel);
    const { estimate } = await this.evaluate(content);
    this.assertConfirmed(estimate, confirmedCost);
    const prizes = this.assertPrizes(estimate, confirmedPrizes);
    await this.assertChannelConnected(viewer.store_id, content.channel);

    // QUI-1495: outside the legal hours it is scheduled for the next opening,
    // as the screen (or Vex) told before confirming.
    const wanted = campaign.scheduled_at ?? now;
    const sendAt = CAMPAIGN_CHANNEL_TRAITS[content.channel].advertising_hours
      ? nextAdvertisingTime(wanted)
      : wanted;
    const movedToLegalHours = sendAt.getTime() !== wanted.getTime();
    const scheduled = !!campaign.scheduled_at || movedToLegalHours;
    const confirmed = {
      estimated_cost: estimate.estimated_cost,
      ...(prizes && confirmedColumns(prizes)),
    };
    // The start of the benefit is kept with the send, or neither is.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.crm_campaigns.updateMany({
        // Edited since it was read: the person confirmed other content (QUI-1482).
        where: {
          id,
          store_id: viewer.store_id,
          status: 'draft',
          ...unchangedSince(campaign.updated_at),
        },
        data: scheduled
          ? { status: 'scheduled', scheduled_at: sendAt, ...confirmed }
          : { status: 'sending', started_at: now, ...confirmed },
      });
      if (claimed.count === 0) {
        throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
      }
      await this.saveBenefit(id, content, tx);
    });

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
        ...(estimate.prize_cost && { prize_cost: estimate.prize_cost.amount }),
        scheduled_at: scheduled ? sendAt.toISOString() : null,
        ...(movedToLegalHours ? { moved_to_legal_hours: true } : {}),
        ...(via ? { via } : {}),
      },
    });

    if (!scheduled) this.events.emit(CRM_CAMPAIGN_DISPATCH_EVENT, { campaign_id: id });
    return this.get(id);
  }

  /** The confirmed cost is the current one and the send fits every limit. */
  assertConfirmed(estimate: CampaignEstimate, confirmedCost: number): void {
    if (Math.abs(estimate.estimated_cost - confirmedCost) > COST_TOLERANCE) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_003, undefined, {
        estimated_cost: estimate.estimated_cost,
        confirmed_cost: confirmedCost,
      });
    }
    this.assertWithinLimits(estimate);
  }

  /**
   * The rewards of a loyalty card are still the ones confirmed, with the same
   * margin of the dispatch. Returns what to keep: what the person saw, so the
   * margin is never counted twice.
   */
  private assertPrizes(
    estimate: Pick<CampaignEstimate, 'recipients' | 'prize_cost'>,
    confirmed?: ConfirmedPrizes | null,
  ): ConfirmedPrizes | null {
    const current = prizesOf(estimate);
    if (!current) return null;
    if (!confirmed || prizesGrew(confirmed, current)) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_003, undefined, {
        ...current,
        confirmed: confirmed ?? null,
      });
    }
    return { recipients: confirmed.recipients, prize_cost: confirmed.prize_cost };
  }

  private assertWithinLimits(estimate: CampaignEstimate): void {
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
  }

  /**
   * Messages still queued never leave: they are marked failed here. On a
   * prepared campaign it archives it: no further launch (its history stays).
   */
  async cancel(id: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const campaign = await this.findOrFail(id);
    // Only a retry leaves a sending campaign with an end date.
    if (campaign.status === 'sending' && campaign.finished_at) {
      return this.cancelRetry(id, viewer);
    }
    // A discarded draft never was a send: without a date it stays out of the
    // history of sends (QUI-1482).
    const discarded = campaign.status === 'draft';
    const cancelled = await this.prisma.crm_campaigns.updateMany({
      where: { id, status: discarded ? 'draft' : { in: ['scheduled', 'sending'] } },
      data: {
        status: 'cancelled',
        finished_at: new Date(),
        ...(discarded ? { scheduled_at: null } : {}),
      },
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

  /**
   * Stops «Reintentar fallidos»: what was still waiting goes back to failed and
   * may be retried later, and the send keeps what it had achieved instead of
   * reading «Cancelada». With a message in hands of the provider the dispatcher
   * closes it, as always.
   */
  private async cancelRetry(id: number, viewer: { user_id: number; store_id: number }) {
    const now = new Date();
    const dropped = await this.prisma.crm_messages.updateMany({
      where: { campaign_id: id, status: 'queued' },
      data: {
        status: 'failed',
        error_code: 'CAMPAIGN_CANCELLED',
        error_message: 'El reintento se canceló antes del envío',
        failed_at: now,
      },
    });
    const count = (statuses: Array<'sending' | 'sent' | 'delivered' | 'read'>) =>
      this.prisma.crm_messages.count({ where: { campaign_id: id, status: { in: statuses } } });
    if ((await count(['sending'])) === 0) {
      const sent = await count(['sent', 'delivered', 'read']);
      await this.prisma.crm_campaigns.updateMany({
        where: { id, status: 'sending' },
        data: { status: sent > 0 ? 'sent' : 'failed', finished_at: now },
      });
    }
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: { reason: 'crm_campaign_retry_cancelled', dropped_messages: dropped.count },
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
          : query.kind === 'saved'
            ? { OR: [{ is_prepared: true }, { status: 'draft' }] }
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
    const presented = await this.withResults(await this.withSegments<CampaignRow>(rows));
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
      ? await this.withResults(
          await this.withSegments<CampaignRow>(
            await this.prisma.crm_campaigns.findMany({
              where: { launched_from_id: id },
              orderBy: { created_at: 'desc' },
              take: LAUNCH_HISTORY_LIMIT,
              select: CAMPAIGN_SELECT,
            }),
          ),
        )
      : [];
    const metrics = await this.metrics(campaign);
    const reasons = await this.failureReasons([presented, ...launches]);
    const storeId = RequestContextService.getContext()?.store_id;
    const dispatched = storeId
      ? await dispatchedCosts(
          this.prisma,
          storeId,
          launches.map((run) => run.id),
        )
      : new Map<number, DispatchedCost>();
    const counted = applyResults(presented, {
      sent: metrics.sent,
      delivered: metrics.delivered,
      read: metrics.read,
      failed: metrics.failed,
      pending: metrics.queued,
      charged: metrics.charged,
      maybe_charged: metrics.maybe_charged,
    });
    return {
      ...counted,
      ...templates(campaign.id),
      failure_reason: reasons.get(campaign.id) ?? counted.failure_reason,
      launches: launches.map((run) => ({
        ...run,
        cost: sendCost(run, dispatched.get(run.id)),
        failure_reason: reasons.get(run.id) ?? run.failure_reason,
      })),
      metrics,
    };
  }

  /**
   * Results read from the messages, not from the counters saved when the
   * campaign closed (QUI-1482): a message that ended later (delivery events,
   * a send that was in progress) still adds up.
   */
  async withResults<T extends CampaignCounters>(rows: T[]) {
    const ids = rows
      .filter((row) => row.status !== 'draft' && row.status !== 'scheduled')
      .map((row) => row.id);
    const grouped = ids.length
      ? await this.prisma.crm_messages.groupBy({
          by: ['campaign_id', 'status', 'error_code', 'error_message', 'status_reason_code'],
          where: { campaign_id: { in: ids } },
          _count: { _all: true, cost_amount: true },
          _sum: { cost_amount: true },
        })
      : [];
    return rows.map((row) =>
      applyResults(
        row,
        resultsOf(
          row.channel,
          grouped.filter((group) => group.campaign_id === row.id),
        ),
      ),
    );
  }

  /** Why a send that never started did not go out, from its audit row (QUI-1482). */
  async failureReasons(
    rows: Array<{ id: number; status: string; recipients_total: number }>,
  ): Promise<Map<number, string>> {
    const ids = rows
      .filter((row) => row.status === 'failed' && row.recipients_total === 0)
      .map((row) => row.id);
    const reasons = new Map<number, string>();
    const storeId = RequestContextService.getContext()?.store_id;
    if (!ids.length || !storeId) return reasons;
    const logs = await this.prisma.audit_logs.findMany({
      where: { store_id: storeId, resource: 'crm_campaigns', resource_id: { in: ids } },
      orderBy: { id: 'desc' },
      select: { resource_id: true, metadata: true },
    });
    for (const log of logs) {
      const text = campaignFailureText(log.metadata);
      if (log.resource_id && text && !reasons.has(log.resource_id)) {
        reasons.set(log.resource_id, text);
      }
    }
    return reasons;
  }

  /**
   * Delivery funnel of the campaign. `read` implies delivered and sent, so
   * each figure counts the messages that reached at least that state.
   * `replied` and `opted_out` follow the rule of `campaign-recipients.sql.ts`. `bounced` (delivery events, QUI-1198) left the
   * provider but was rejected by the recipient server: it counts as failed
   * and is also reported on its own.
   */
  async metrics(campaign: { id: number; channel: string }) {
    const grouped = await this.prisma.crm_messages.groupBy({
      by: ['status'],
      where: { campaign_id: campaign.id },
      _count: { _all: true, cost_amount: true },
      _sum: { cost_amount: true },
    });
    const by = (status: string) =>
      grouped.find((row) => row.status === status)?._count._all ?? 0;
    const read = by('read');
    const delivered = by('delivered') + read;
    const sent = by('sent') + delivered;

    const failures = await this.prisma.crm_messages.groupBy({
      by: ['status', 'error_code', 'error_message', 'status_reason_code'],
      where: { campaign_id: campaign.id, status: { in: ['failed', 'bounced'] } },
      _count: { _all: true },
    });

    const answers = sent
      ? (
          await this.prisma.withoutScope().$queryRaw<CampaignAnswersRow[]>(
            campaignAnswersSql(this.storeId(), campaign.id, campaign.channel),
          )
        )[0]
      : null;
    const replied = answers?.replied ?? 0;
    const repliedRead = answers?.replied_read ?? 0;

    const byCode: Record<string, number> = {};
    const byText = new Map<string, number>();
    for (const row of failures) {
      const code = row.error_code ?? 'UNKNOWN';
      byCode[code] = (byCode[code] ?? 0) + row._count._all;
      const text = campaignMessageFailureText(campaign.channel, row);
      byText.set(text, (byText.get(text) ?? 0) + row._count._all);
    }

    return {
      // Not finished yet: waiting its turn or being handed to the provider.
      queued: by('queued') + by('sending'),
      sent,
      delivered,
      read,
      charged: resultsOf(campaign.channel, grouped)?.charged ?? null,
      maybe_charged: failures
        .filter((row) => row.status === 'failed' && isUnconfirmedFailure(campaign.channel, row))
        .reduce((sum, row) => sum + row._count._all, by('bounced')),
      replied,
      // Who to follow up: unread + read_no_reply + replied = sent.
      unread: sent - read - (replied - repliedRead),
      read_no_reply: read - repliedRead,
      /** Customers of each group for the follow-up: without who opted out. */
      follow_up: {
        unread: answers?.follow_unread ?? 0,
        read_no_reply: answers?.follow_read_no_reply ?? 0,
        no_reply: answers?.follow_no_reply ?? 0,
        replied: answers?.follow_replied ?? 0,
      },
      failed: by('failed') + by('bounced'),
      bounced: by('bounced'),
      opted_out: answers?.opted_out ?? 0,
      failed_by_reason: byCode,
      /** The same failures in plain words, most frequent first (QUI-1482). */
      failures: [...byText.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count),
    };
  }

  async recipients(id: number, query: CrmCampaignRecipientsQueryDto) {
    const campaign = await this.findOrFail(id);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const { data, total } = await this.recipientPage(campaign, {
      result: query.result ?? (query.status ? RESULT_OF_STATUS[query.status] : undefined),
      search: query.search,
      offset: (page - 1) * limit,
      limit,
    });
    return { data, total, page, limit };
  }

  /**
   * Recipients of a send: state, times, plain reason, the message as it left,
   * and the first answer. The chat and what it says are only for whoever may
   * open that chat in the inbox; that there was an answer is a figure of the send.
   */
  async recipientPage(
    campaign: { id: number; channel: string },
    query: { result?: CampaignResult; search?: string; offset: number; limit: number },
  ) {
    const found = await this.prisma.withoutScope().$queryRaw<Array<RecipientResultRow & { total: number }>>(
      campaignRecipientsSql(this.storeId(), campaign.id, campaign.channel, query),
    );
    if (!found.length) return { data: [], total: 0 };
    // A purchase is not a message to read, nor the card a chat to open.
    const { inbox } = CAMPAIGN_CHANNEL_TRAITS[campaign.channel as CampaignChannel] ?? { inbox: true };
    const access = chatAccess();
    const canOpen: typeof access = (conversation) => inbox && access(conversation);
    const rows: RecipientRow[] = await this.prisma.crm_messages.findMany({
      where: { id: { in: found.map((row) => row.id) } },
      select: RECIPIENT_SELECT,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const replyIds = found.flatMap((row) => {
      const message = byId.get(row.id);
      return row.reply_id && message && canOpen(message.conversation) ? [row.reply_id] : [];
    });
    const replies: RecipientReply[] = replyIds.length
      ? await this.prisma.crm_messages.findMany({
          where: { id: { in: replyIds } },
          select: { id: true, body: true, media: true },
        })
      : [];
    const replyText = new Map(replies.map((reply) => [reply.id, replyPreview(reply)]));
    const reveal = this.segments.canReadContact();
    const data = found.flatMap((result) => {
      const message = byId.get(result.id);
      if (!message) return [];
      const {
        conversation,
        error_message,
        status_reason_code,
        template_variables,
        template_key,
        email_template_id,
        storage_status,
        html_s3_key,
        content_protected,
        ...row
      } = message;
      const open = canOpen(conversation);
      return [
        {
          ...row,
          // With a template the row only keeps its name: the email the customer
          // got is the stored one, for whoever may open that chat.
          email_templated:
            CAMPAIGN_CHANNEL_TRAITS[campaign.channel as CampaignChannel]?.mail &&
            !!(template_key || email_template_id),
          email_preview: open && !content_protected && storage_status === 'stored' && !!html_s3_key,
          template_variables: sentVariables(template_variables),
          failure_reason:
            row.status === 'failed' || row.status === 'bounced'
              ? campaignMessageFailureText(campaign.channel, {
                  error_code: row.error_code,
                  error_message,
                  status_reason_code,
                })
              : null,
          ...(inbox ? {} : { notice_note: cardNoticeNote({ status: row.status, status_reason_code }) }),
          replied_at: result.replied_at,
          reply_text: result.reply_id ? (replyText.get(result.reply_id) ?? null) : null,
          opted_out_at: result.opted_out_at,
          conversation_id: open ? conversation.id : null,
          customer: customerRef(conversation.customer),
          address: !inbox
            ? 'Tarjeta de fidelidad'
            : reveal
              ? conversation.contact_address
              : maskAddress(conversation.contact_address),
        },
      ];
    });
    return { data, total: found[0].total };
  }

  /** Customers of a follow-up group of a send, without who opted out (QUI-1482). */
  async customersWith(campaign: { id: number; channel: string }, result: CampaignResult) {
    const rows = await this.prisma.withoutScope().$queryRaw<Array<{ customer_id: number }>>(
      campaignCustomersSql(this.storeId(), campaign.id, campaign.channel, result),
    );
    return rows.map((row) => row.customer_id);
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
    const rows = await this.withCards(storeId, content, mergeSegmentRecipients(perSegment), now);
    const storeName = store?.name ?? '';
    const audience = buildAudience(
      rows.slice(0, max),
      content.channel,
      this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57',
    );
    const loyalty = await this.loyaltyTurn(
      storeId,
      content,
      audience,
      saved.some((segment) => usesLoyalty(segment.filter)),
      now,
    );
    const cost = await this.costOf(storeId, content, audience, storeName, now);

    return {
      audience,
      store_name: storeName,
      ...(loyalty && { loyalty_program_id: loyalty.program_id }),
      estimate: {
        segment_id: segmentIds[0],
        segment_ids: segmentIds,
        channel: content.channel,
        segment_total: totals.total,
        segments_overlap: totals.overlap,
        recipients: audience.eligible.length,
        recipients_unknown_consent: unknownConsentCount(audience.eligible),
        excluded_no_consent: audience.excluded_no_consent,
        excluded_opted_out: audience.excluded_opted_out,
        excluded_unknown: audience.excluded_unknown,
        excluded_no_address: audience.excluded_no_address,
        excluded_duplicate: audience.excluded_duplicate,
        ...loyalty?.estimate,
        ...cost,
        max_recipients: max,
        exceeds_max_recipients: rows.length > max,
        template_verified: CAMPAIGN_CHANNEL_TRAITS[content.channel].meta_template ? templateVerified : null,
        sample: await this.sample(storeId, content, audience, storeName),
      },
    };
  }

  /** The card, or the error of a store that does not have the function on (QUI-1492). */
  async loyaltyCard(storeId: number): Promise<LoyaltyCardChannel> {
    const channel = this.loyaltyCards?.get();
    if (!channel || !(await channel.available(storeId))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
    return channel;
  }

  /** With the card of each customer, which is its address in this channel. */
  private async withCards<T extends { id: number; loyalty_account_id?: number }>(
    storeId: number,
    content: CampaignContent,
    rows: T[],
    now: Date,
  ): Promise<T[]> {
    if (content.channel !== 'loyalty_card' || !content.loyalty_benefit) return rows;
    const channel = await this.loyaltyCard(storeId);
    const program = await channel.program(storeId, now);
    if (!program) return rows;
    const cards = await channel.accounts(
      program,
      rows.map((row) => Number(row.id)),
      content.loyalty_benefit.kind,
    );
    return rows.map((row) => ({ ...row, loyalty_account_id: cards.get(Number(row.id)) }));
  }

  /**
   * What a send about the card adds to its estimate: what the rewards may cost
   * or, by WhatsApp, SMS or email to the segments of the card, who already got
   * every contact of the week and is left out. `null` for any other send.
   */
  private async loyaltyTurn(
    storeId: number,
    content: CampaignContent,
    audience: CampaignAudience,
    asksForCard: boolean,
    now: Date,
  ): Promise<{
    program_id: number | null;
    estimate: Pick<CampaignEstimate, 'prize_cost' | 'benefit_ends_at' | 'excluded_limit' | 'notices_off'>;
  } | null> {
    const benefit = content.channel === 'loyalty_card' ? content.loyalty_benefit : null;
    if (!benefit && !asksForCard) return null;
    const channel = await this.loyaltyCard(storeId);
    const program_id = await channel.program(storeId, now);
    if (benefit) {
      const cards = audience.eligible.flatMap((row) => loyaltyAccountId(row.address) ?? []);
      const prize_cost = await channel.prizeCost(storeId, benefit, cards, now);
      return { program_id, estimate: { prize_cost, benefit_ends_at: benefit.ends_at } };
    }
    const over = await channel.overLimit(
      storeId,
      audience.eligible.map((row) => row.customer_id),
      content.channel,
      now,
    );
    const reached = audience.eligible.filter((row) => !over.customers.has(row.customer_id));
    const excluded_limit = audience.eligible.length - reached.length;
    audience.eligible = reached;
    return { program_id, estimate: { excluded_limit, ...(over.notices_off && { notices_off: true }) } };
  }

  /** What the rewards a card campaign already gave may cost; nothing with the function off (QUI-1492). */
  async givenPrizeCost(campaignId: number): Promise<LoyaltyPrizeCost | null> {
    const storeId = this.storeId();
    const channel = this.loyaltyCards?.get();
    if (!channel || !(await channel.available(storeId))) return null;
    return channel.givenCost(storeId, campaignId, new Date());
  }

  /** Keeps the benefit of a card campaign; the other channels have none. */
  private async saveBenefit(
    campaignId: number,
    content: Pick<CampaignContent, 'channel' | 'body' | 'loyalty_benefit'>,
    tx?: Prisma.TransactionClient,
    had = false,
  ): Promise<void> {
    if (!had && content.channel !== 'loyalty_card') return;
    const { user_id, store_id } = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const benefit = content.channel === 'loyalty_card' ? (content.loyalty_benefit ?? null) : null;
    // Changing the channel of a draft works even with the function off.
    const channel = benefit ? await this.loyaltyCard(store_id) : this.loyaltyCards?.get();
    await channel?.save(
      tx ?? (this.prisma.withoutScope() as unknown as Prisma.TransactionClient),
      { id: campaignId, store_id, user_id, message: content.body },
      benefit,
    );
  }

  /** Cost of reaching `audience` with `content`, against what is left of the SMS cap. */
  async costOf(
    storeId: number,
    content: Pick<CampaignContent, 'channel' | 'body'>,
    audience: CampaignAudience,
    storeName: string,
    now = new Date(),
  ): Promise<
    Pick<CampaignEstimate, 'estimated_cost' | 'currency' | 'spend_remaining' | 'exceeds_spend_limit'>
  > {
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
    const { sms_cap } = CAMPAIGN_CHANNEL_TRAITS[content.channel];
    const spendRemaining = sms_cap ? await this.smsRemaining(storeId, now) : null;
    return {
      estimated_cost: estimatedCost,
      currency: 'USD',
      spend_remaining: spendRemaining,
      exceeds_spend_limit:
        sms_cap &&
        !this.messaging.isDryRun() &&
        (spendRemaining === null || estimatedCost > spendRemaining + COST_TOLERANCE),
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
    const { meta_template, mail } = CAMPAIGN_CHANNEL_TRAITS[content.channel];
    const tokens =
      meta_template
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
      subject: mail ? render(content.subject) : null,
      body: meta_template ? null : render(content.body),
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
      scheduled_at?: Date | null;
      loyalty_benefit?: {
        kind: string;
        starts_at: Date;
        ends_at: Date | null;
        coupon_id: number | null;
      } | null;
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
      ...(campaign.channel === 'loyalty_card' && {
        loyalty_benefit: (campaign.loyalty_benefit as LoyaltyBenefitInput | null) ?? null,
        send_at: campaign.scheduled_at ?? null,
      }),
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
      CAMPAIGN_CHANNEL_TRAITS[dto.channel].mail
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
    const { meta_template, mail } = CAMPAIGN_CHANNEL_TRAITS[content.channel];
    const templated = meta_template
      ? dto.whatsapp_template_enabled === true
      : mail && !!dto.email_template_enabled;
    if (!templated) return null;
    const coupon = await this.prisma.coupons.findFirst({
      // Un premio de fidelidad es de un solo cliente: no va en una campaña.
      where: { id: dto.coupon_id, loyalty_reward_id: null },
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

  /** `email_template_id`/`email_template_name` of each campaign, from its assignment. */
  async emailTemplatesOf(campaignIds: number[]) {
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
    sendAt: Date | null = null,
  ): CampaignContent {
    const { meta_template: isWhatsapp, mail } = CAMPAIGN_CHANNEL_TRAITS[dto.channel];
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
      subject: mail ? dto.subject?.trim() || null : null,
      coupon_id: dto.coupon_id ?? null,
      ...(dto.channel === 'loyalty_card' && {
        loyalty_benefit: benefitFromDto(dto.loyalty_benefit, sendAt),
        send_at: sendAt,
      }),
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

    return this.contentRules[content.channel](content, invalid);
  }

  /** What each channel asks of its content, once the placeholders were checked. */
  private readonly contentRules: Record<
    CampaignChannel,
    (
      content: CampaignContent,
      invalid: (detail: string) => VendixHttpException,
    ) => Promise<boolean>
  > = {
    whatsapp: (content, invalid) => this.validateWhatsappTemplate(content, invalid),
    sms: async (content, invalid) => {
      if (!content.body) throw invalid('Un SMS necesita texto.');
      if (content.body.length > 1000) throw invalid('El SMS no puede superar 1000 caracteres.');
      return false;
    },
    email: async (content, invalid) => {
      if (!content.subject || !content.body) {
        throw invalid('Un correo necesita asunto y texto.');
      }
      return false;
    },
    loyalty_card: async (content, invalid) => {
      // The dispatcher has no user: only the store is needed here.
      const storeId = RequestContextService.getContext()?.store_id;
      if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
      const channel = await this.loyaltyCard(storeId);
      if (!content.loyalty_benefit) throw invalid('Escoge qué recibe la tarjeta.');
      if (!content.body) throw invalid('Escribe el mensaje que verá la persona en su tarjeta.');
      if (content.body.length > CARD_MESSAGE_MAX) {
        throw invalid(`El mensaje de la tarjeta puede tener hasta ${CARD_MESSAGE_MAX} caracteres.`);
      }
      if (/[{}]/.test(content.body)) {
        throw invalid('El mensaje de la tarjeta es igual para todas las personas: quita los datos entre llaves.');
      }
      if (LINK.test(content.body)) throw invalid('El mensaje de la tarjeta no puede llevar enlaces.');
      const now = new Date();
      const at = content.send_at && content.send_at > now ? content.send_at : now;
      const problem = await channel.problem(storeId, content.loyalty_benefit, at);
      if (problem) throw invalid(problem);
      return false;
    },
  };

  private async validateWhatsappTemplate(
    content: CampaignContent,
    invalid: (detail: string) => VendixHttpException,
  ): Promise<boolean> {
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
      throw invalid(
        `La plantilla debe estar aprobada en Meta y ser de categoría MARKETING. ${templateStateText(cached)}`.trim(),
      );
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

  /** Content, template, switch and coupon of a save, checked (not yet its audience). */
  private async checkContent(
    dto: CrmCampaignContentDto,
    sendAt: Date | null = null,
  ): Promise<PreparedSave> {
    const template = await this.resolveEmailTemplate(dto);
    const active = this.activeTemplate(dto, template);
    const content = this.contentFromDto(dto, active, sendAt);
    this.assertWhatsappSwitch(content, dto);
    return {
      content,
      template,
      template_enabled: !!active,
      whatsapp_enabled: dto.whatsapp_template_enabled === true,
      coupon_id: await this.resolveCoupon(dto, content),
    };
  }

  private assertNoSchedule(dto: CreateCrmCampaignDto): void {
    if (dto.scheduled_at) {
      throw new VendixHttpException(
        ErrorCodes.CRM_CAMPAIGN_004,
        'Una campaña prediseñada se programa al enviarla.',
      );
    }
  }

  private async assertSegmentsExist(ids: number[]): Promise<void> {
    if (!ids.length) return;
    const found = await this.prisma.crm_segments.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    if (found.length !== new Set(ids).size) {
      throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    }
  }

  private async presentSaved(campaign: CampaignRow, save: PreparedSave) {
    const [presented] = await this.withSegments<CampaignRow>([campaign]);
    return {
      ...presented,
      email_template_id: save.template?.id ?? null,
      email_template_name: save.template?.name ?? null,
      email_template_enabled: save.template_enabled,
      // Saved after the campaign: what was read with it did not have it yet.
      ...(save.content.loyalty_benefit && { loyalty_benefit: save.content.loyalty_benefit }),
    };
  }

  /** Assignments of a campaign just created: without them it is not kept either. */
  private async linkNewCampaign(campaignId: number, save: PreparedSave): Promise<void> {
    try {
      const whatsapp = await this.whatsappTemplateId(save.content);
      if (whatsapp) await this.assign(campaignId, 'whatsapp', whatsapp, save.whatsapp_enabled);
      if (save.template) {
        await this.assign(campaignId, 'email', save.template.id, save.template_enabled);
      }
      await this.saveBenefit(campaignId, save.content);
    } catch (error) {
      this.logger.warn(
        `Campaign ${campaignId}: template link not saved (${(error as Error)?.message})`,
      );
      await this.discardDraft(campaignId);
      throw error;
    }
  }

  /** Both channels of an edited campaign: the one it no longer uses is removed. */
  private async saveAssignments(
    campaignId: number,
    save: PreparedSave,
    tx: Prisma.TransactionClient,
    hadBenefit: boolean,
  ): Promise<void> {
    await this.saveBenefit(campaignId, save.content, tx, hadBenefit);
    const whatsapp = await this.whatsappTemplateId(save.content);
    await this.assign(campaignId, 'whatsapp', whatsapp, save.whatsapp_enabled, tx);
    await this.assign(campaignId, 'email', save.template?.id ?? null, save.template_enabled, tx);
  }

  /**
   * QUI-1132 · Contract of templates in flows: the template of a campaign is
   * its `campaign:<id>` assignment, with its switch; the dispatcher reads it
   * back with `resolve`. Saved only here, with the campaign: the generic
   * assignments endpoint refuses the `campaign` scope.
   */
  private async assign(
    campaignId: number,
    channel: 'whatsapp' | 'email',
    templateId: number | null,
    enabled: boolean,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const input = {
      scope: 'campaign' as const,
      scope_ref: String(campaignId),
      channel,
      template_id: templateId,
      enabled,
    };
    await (tx ? this.assignments.upsert(input, tx) : this.assignments.upsert(input));
  }

  /** `null` for a template Vendix does not keep yet (typed by name): sent by name. */
  private async whatsappTemplateId(content: CampaignContent): Promise<number | null> {
    if (
      !CAMPAIGN_CHANNEL_TRAITS[content.channel].meta_template ||
      !content.template_name ||
      !content.template_language
    ) {
      return null;
    }
    const template = pickCampaignTemplate(
      await this.whatsappTemplateCandidates(content.template_name, content.template_language),
    );
    return template?.id ?? null;
  }

  /** A launch or a copy keeps the template and switch of the campaign it comes from. */
  private async copyAssignments(sourceId: number, campaignId: number): Promise<void> {
    const whatsapp = await this.prisma.template_assignments.findFirst({
      where: { scope: 'campaign', scope_ref: String(sourceId), channel: 'whatsapp' },
      select: { template_id: true, enabled: true },
    });
    if (whatsapp) await this.assign(campaignId, 'whatsapp', whatsapp.template_id, whatsapp.enabled);
    const email = (await this.emailTemplatesOf([sourceId]))(sourceId);
    if (email.email_template_id) {
      await this.assign(campaignId, 'email', email.email_template_id, email.email_template_enabled);
    }
  }

  /** Removes a campaign still in draft; `false` (nothing touched) once it was taken to send. */
  private async discardDraft(campaignId: number): Promise<boolean> {
    // Without its campaign the benefit would no longer say whose it was.
    const benefit = this.loyaltyCards?.get()
      ? await this.prisma.loyalty_benefits.findFirst({
          where: { campaign_id: campaignId },
          select: { id: true },
        })
      : null;
    const removed = await this.prisma.crm_campaigns.deleteMany({
      where: { id: campaignId, status: 'draft' },
    });
    if (removed.count === 0) return false;
    if (benefit) {
      await this.prisma.loyalty_benefits
        .deleteMany({ where: { id: benefit.id, accounts: { none: {} } } })
        .catch(() => undefined);
    }
    await this.prisma.template_assignments
      .deleteMany({ where: { scope: 'campaign', scope_ref: String(campaignId) } })
      .catch(() => undefined);
    return true;
  }

  /**
   * A WhatsApp campaign only sends approved templates: with «Enviar este
   * WhatsApp» off it would never send anything, so it is not saved.
   */
  private assertWhatsappSwitch(content: CampaignContent, dto: CrmCampaignContentDto): void {
    if (
      CAMPAIGN_CHANNEL_TRAITS[content.channel].meta_template &&
      dto.whatsapp_template_enabled !== true
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, WHATSAPP_SWITCH_OFF);
    }
  }

  /**
   * The template of the campaign can still be sent now. An email one that was
   * deleted or switched off used to fail only after the confirmation (QUI-1482).
   */
  async assertTemplateSendable(id: number, channel: CampaignChannel): Promise<void> {
    const { meta_template, mail } = CAMPAIGN_CHANNEL_TRAITS[channel];
    if (meta_template) return this.assertWhatsappSwitchOn(id);
    if (!mail) return;
    const assigned = await this.prisma.template_assignments.findFirst({
      where: { scope: 'campaign', scope_ref: String(id), channel: 'email' },
      select: { enabled: true },
    });
    if (!assigned?.enabled) return;
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
    if (!(await this.assignments.resolve(storeId, 'campaign', id, 'email'))) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, EMAIL_TEMPLATE_UNSENDABLE);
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
  async assertChannelConnected(storeId: number, channel: CampaignChannel) {
    // The card is of Vendix: there is no account to connect.
    if (channel === 'loyalty_card' || this.messaging.isDryRun()) return;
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

  /**
   * A valid future date, moved to the next legal hours when it falls outside
   * them; the card gives its benefit at any hour and only its notice waits.
   */
  private parseSchedule(value: string | undefined, channel: string): Date | null {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_007);
    }
    return CAMPAIGN_CHANNEL_TRAITS[channel as CampaignChannel]?.advertising_hours === false
      ? date
      : nextAdvertisingTime(date);
  }

  /** A prepared campaign that can still be launched (not archived). */
  private async preparedOrFail(id: number) {
    const campaign = await this.findOrFail(id);
    if (!campaign.is_prepared || campaign.status !== 'draft') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    return campaign;
  }

  private storeId(): number {
    return resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001).store_id;
  }

  /** What can be sent to new segments: a prepared campaign, or a send that already ended. */
  private async launchableOrFail(id: number) {
    const campaign = await this.findOrFail(id);
    const ready = campaign.is_prepared
      ? campaign.status === 'draft'
      : ['sent', 'failed', 'cancelled'].includes(campaign.status);
    if (!ready) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    return campaign;
  }

  async findOrFail(id: number): Promise<CampaignRow> {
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
  async withSegments<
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

/** Benefit asked for; the double stamp never starts before the send that gives it. */
function benefitFromDto(
  dto: CrmCampaignContentDto['loyalty_benefit'],
  sendAt: Date | null,
): LoyaltyBenefitInput | null {
  if (!dto) return null;
  const starts_at = dto.starts_at ? new Date(dto.starts_at) : (sendAt ?? new Date());
  return {
    kind: dto.kind,
    starts_at: sendAt && starts_at < sendAt ? sendAt : starts_at,
    ends_at: dto.kind === 'double_stamp' && dto.ends_at ? new Date(dto.ends_at) : null,
    coupon_id: dto.kind === 'coupon' ? (dto.coupon_id ?? null) : null,
  };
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

