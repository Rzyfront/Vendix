import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { buildReportBuffer } from '@common/reports/report-builder';
import { buildReportFilename } from '@common/reports/report-response.util';
import { resolveLocalDateRange, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { chatAccess } from '../conversations/crm-inbox-viewer';
import { resolveCrmViewer } from '../shared/crm-access';
import {
  CAMPAIGN_CHANNEL_TRAITS,
  buildAudience,
  type CampaignAudience,
  type CampaignChannel,
  unknownConsentCount,
} from './crm-campaign-audience';
import { dispatchedCosts, sendCost, type SendCostRow } from './campaign-cost';
import { campaignMessageFailureText } from './campaign-failure-text';
import { isRetryableFailure } from './campaign-retry';
import { campaignSenders, personName } from './campaign-senders';
import {
  CAMPAIGN_SELECT,
  type CampaignEstimate,
  type CampaignRow,
  CrmCampaignsService,
  nameSearch,
} from './crm-campaigns.service';
import type {
  CampaignHistoryStatus,
  CrmCampaignHistoryQueryDto,
  CrmCampaignPageQueryDto,
} from './dto/crm-campaigns.dto';

/** Emitted once the failed messages are queued again; `CrmCampaignDispatcher` listens. */
export const CRM_CAMPAIGN_RETRY_EVENT = 'crm.campaign.retry';
export interface CampaignRetryEvent {
  campaign_id: number;
  message_ids: number[];
  attempt: string;
}

const EXPORT_BATCH = 2000;
const CHANNEL_LABELS: Record<CampaignChannel, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Correo',
  loyalty_card: 'Tarjeta de fidelidad',
};
/** What the report says where Vendix cannot count answers. */
const NO_REPLIES: Record<CampaignChannel, string | null> = {
  whatsapp: null,
  sms: 'Vendix no recibe respuestas por SMS',
  email: null,
  loyalty_card: null,
};
const STATUS_LABELS: Record<string, string> = {
  scheduled: 'Programada',
  sending: 'Enviando',
  sent: 'Enviada',
  failed: 'Fallida',
  cancelled: 'Cancelada',
};
const RECIPIENT_LABELS: Record<string, string> = {
  queued: 'En cola',
  sending: 'Saliendo',
  sent: 'Enviado',
  delivered: 'Entregado',
  read: 'Leído',
  failed: 'Fallido',
  bounced: 'Rebotado',
};

/** Every send that was confirmed: neither prepared campaigns, drafts nor discarded drafts. */
const IS_SEND: Prisma.crm_campaignsWhereInput = {
  is_prepared: false,
  status: { not: 'draft' },
  NOT: { status: 'cancelled', started_at: null, scheduled_at: null },
};

const LEFT = { status: { in: ['sent', 'delivered', 'read'] } } satisfies Prisma.crm_messagesWhereInput;
const OPEN_OR_LEFT = {
  status: { in: ['sent', 'delivered', 'read', 'queued', 'sending'] },
} satisfies Prisma.crm_messagesWhereInput;

/** The same reading of the state the list shows: it follows the messages. */
function statusWhere(status: CampaignHistoryStatus): Prisma.crm_campaignsWhereInput {
  const nothingLeft: Prisma.crm_campaignsWhereInput = {
    status: 'sent',
    OR: [
      { messages: { some: {}, none: OPEN_OR_LEFT } },
      // Closed as «sent» before QUI-1482 with nobody left to send to.
      { recipients_total: 0, messages: { none: {} } },
    ],
  };
  const leftAfterAll: Prisma.crm_campaignsWhereInput = { status: 'failed', messages: { some: LEFT } };
  if (status === 'failed') {
    return { OR: [{ status: 'failed', messages: { none: LEFT } }, nothingLeft] };
  }
  if (status === 'sent') return { OR: [{ status: 'sent', NOT: nothingLeft }, leftAfterAll] };
  return { status };
}

/** When it went out, or when it will. */
function sendDate(row: { started_at: Date | null; scheduled_at: Date | null; created_at: Date }): Date {
  return row.started_at ?? row.scheduled_at ?? row.created_at;
}

/**
 * History of campaign sends (QUI-1482): every send with its results counted
 * from its messages, the sends a customer received, the file of a send and
 * the retry of its failed messages.
 */
@Injectable()
export class CrmCampaignHistoryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly campaigns: CrmCampaignsService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
  ) {}

  /** Newest first by the date of the send, so what is scheduled comes on top. */
  async list(query: CrmCampaignHistoryQueryDto) {
    const storeId = this.storeId();
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const range =
      query.date_from || query.date_to
        ? resolveLocalDateRange(
            {
              date_from: query.date_from ?? '2000-01-01',
              date_to: query.date_to ?? '2999-12-31',
            },
            await resolveStoreTimezone(this.prisma, storeId),
          )
        : null;
    // The date is one of three columns: it is resolved here over a light row.
    const matches = (
      await this.prisma.crm_campaigns.findMany({
        where: this.where(query),
        select: { id: true, started_at: true, scheduled_at: true, created_at: true },
      })
    )
      .map((row) => ({ id: row.id, date: sendDate(row) }))
      .filter(({ date }) => !range || (date >= range.startDate && date <= range.endDate))
      .sort((a, b) => b.date.getTime() - a.date.getTime() || b.id - a.id);
    const ids = matches.slice((page - 1) * limit, page * limit).map((row) => row.id);
    const rows = ids.length
      ? await this.prisma.crm_campaigns.findMany({
          where: { id: { in: ids } },
          select: CAMPAIGN_SELECT,
        })
      : [];
    const ordered = ids
      .map((id) => rows.find((row) => row.id === id))
      .filter((row): row is CampaignRow => !!row);
    return { data: await this.present(storeId, ordered), total: matches.length, page, limit };
  }

  /** One send with who confirmed it, its cost and what a retry could reach. */
  async get(id: number) {
    const storeId = this.storeId();
    const detail = await this.campaigns.get(id);
    if (detail.is_prepared || detail.status === 'draft') {
      return { ...detail, sent_by: null, cost: null, cost_is_estimated: true, retryable: 0 };
    }
    const [extra] = await this.withPeople(storeId, [detail]);
    const retryable =
      detail.status === 'sent' || detail.status === 'failed'
        ? (await this.failedMessages(id)).filter(isRetryableFailure).length
        : 0;
    const prize_cost =
      detail.channel === 'loyalty_card' && detail.status !== 'scheduled' && detail.status !== 'sending'
        ? await this.campaigns.givenPrizeCost(id)
        : null;
    return { ...extra, retryable, ...(prize_cost && { prize_cost }) };
  }

  /** Campaign messages one customer received, newest first. */
  async forCustomer(customerId: number, query: CrmCampaignPageQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const where: Prisma.crm_messagesWhereInput = {
      campaign_id: { not: null },
      direction: 'outbound',
      conversation: { customer_id: customerId },
    };
    const [rows, total] = await Promise.all([
      this.prisma.crm_messages.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          status: true,
          channel: true,
          error_code: true,
          error_message: true,
          status_reason_code: true,
          created_at: true,
          sent_at: true,
          delivered_at: true,
          read_at: true,
          failed_at: true,
          conversation: { select: { id: true, assigned_user_id: true } },
          campaign: { select: { id: true, name: true } },
        },
      }),
      this.prisma.crm_messages.count({ where }),
    ]);
    const canOpen = chatAccess();
    const data = rows.map(({ error_code, error_message, status_reason_code, conversation, ...row }) => ({
      ...row,
      conversation_id:
        CAMPAIGN_CHANNEL_TRAITS[row.channel as CampaignChannel]?.inbox !== false && canOpen(conversation)
          ? conversation.id
          : null,
      failure_reason:
        row.status === 'failed' || row.status === 'bounced'
          ? campaignMessageFailureText(row.channel, { error_code, error_message, status_reason_code })
          : null,
    }));
    return { data, total, page, limit };
  }

  /** Excel of a send: its summary and every recipient, with the figures of the screen. */
  async exportReport(id: number): Promise<{ buffer: Buffer; filename: string }> {
    const storeId = this.storeId();
    const send = await this.get(id);
    if (send.is_prepared || send.status === 'draft') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const rows: Awaited<ReturnType<CrmCampaignsService['recipientPage']>>['data'] = [];
    for (let offset = 0; ; offset += EXPORT_BATCH) {
      const { data } = await this.campaigns.recipientPage(send, { offset, limit: EXPORT_BATCH });
      rows.push(...data);
      if (data.length < EXPORT_BATCH) break;
    }
    // An email with a template keeps only its name as `body`.
    const body = send.email_template_enabled
      ? `Plantilla «${send.email_template_name ?? send.body}»`
      : (send.body ?? send.template_name);
    const message = [send.subject, body].filter(Boolean).join(' · ');
    // On the card nobody answers: they come back to buy (QUI-1492).
    const onCard = send.channel === 'loyalty_card';
    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Destinatarios',
          tz,
          columns: [
            { key: 'customer', header: 'Cliente', type: 'text', width: 30 },
            { key: 'address', header: 'Contacto', type: 'text', width: 28 },
            { key: 'status', header: 'Estado', type: 'text', width: 14 },
            { key: 'sent_at', header: 'Enviado', type: 'datetime', width: 18 },
            { key: 'delivered_at', header: 'Entregado', type: 'datetime', width: 18 },
            { key: 'read_at', header: 'Leído', type: 'datetime', width: 18 },
            { key: 'replied_at', header: onCard ? 'Volvió' : 'Contestó', type: 'datetime', width: 18 },
            ...(onCard
              ? []
              : [{ key: 'reply', header: 'Primera respuesta', type: 'text' as const, width: 50 }]),
            { key: 'opted_out_at', header: 'Se dio de baja', type: 'datetime', width: 18 },
            { key: 'failed_at', header: 'Falló', type: 'datetime', width: 18 },
            { key: 'reason', header: 'Motivo', type: 'text', width: 60 },
          ],
          rows: rows.map((row) => ({
            customer: personName(row.customer) || 'Sin nombre',
            address: row.address,
            status: onCard && row.status === 'sent' ? 'En la tarjeta' : (RECIPIENT_LABELS[row.status] ?? row.status),
            sent_at: row.sent_at,
            delivered_at: row.delivered_at,
            read_at: row.read_at,
            replied_at: row.replied_at,
            reply: row.reply_text ?? '',
            opted_out_at: row.opted_out_at,
            failed_at: row.failed_at,
            reason: row.failure_reason ?? row.notice_note ?? '',
          })),
        },
        {
          name: 'Resumen',
          tz,
          informative: true,
          columns: [
            { key: 'item', header: 'Dato', type: 'text', width: 26 },
            { key: 'value', header: 'Valor', type: 'text', width: 80 },
          ],
          rows: [
            ['Campaña', send.name],
            ['Canal', CHANNEL_LABELS[send.channel as CampaignChannel] ?? send.channel],
            ['Segmentos', send.segments.map((segment) => segment.name).join(', ')],
            ['Estado', STATUS_LABELS[send.status] ?? send.status],
            ['Fecha del envío', sendDate(send).toLocaleString('es-CO', { timeZone: tz })],
            ['Lo envió', send.sent_by?.name ?? ''],
            ['Mensaje', message],
            ['Destinatarios', send.recipients_total],
            ['Enviados', send.recipients_sent],
            ['Entregados', send.recipients_delivered],
            ['Leídos', send.recipients_read],
            [onCard ? 'Volvieron' : 'Contestaron', NO_REPLIES[send.channel as CampaignChannel] ?? send.metrics.replied],
            ['Fallidos', send.recipients_failed],
            ['Se dieron de baja', send.metrics.opted_out],
            ['En proceso', send.recipients_pending],
            ['Costo estimado al confirmar (USD)', send.estimated_cost ?? ''],
            ['Costo estimado de lo enviado (USD)', send.cost ?? ''],
            ['Costo real (USD)', 'El proveedor no lo informa'],
            ...('prize_cost' in send && send.prize_cost
              ? [[`Costo estimado de los premios (${send.prize_cost.currency})`, send.prize_cost.amount ?? 'Sin datos para calcularlo']]
              : []),
            ['No salió', send.failure_reason ?? ''],
          ].map(([item, value]) => ({ item, value: String(value) })),
        },
      ],
    });
    return { buffer, filename: buildReportFilename(`envio-campana-${id}`, { date: new Date(), tz }) };
  }

  /** Recipients and cost of sending again only what failed. */
  async estimateRetry(id: number): Promise<CampaignEstimate> {
    return (await this.evaluateRetry(await this.finishedOrFail(id))).estimate;
  }

  /**
   * Sends again the failed messages of a send, in the same send: each
   * recipient keeps one row, so the totals still add up. The cost must be the
   * one just confirmed, and the consents are read again.
   */
  async retry(id: number, confirmedCost: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    const campaign = await this.finishedOrFail(id);
    const { estimate, message_ids } = await this.evaluateRetry(campaign);
    this.campaigns.assertConfirmed(estimate, confirmedCost);
    await this.campaigns.assertChannelConnected(viewer.store_id, campaign.channel as CampaignChannel);

    const now = new Date();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.crm_campaigns.updateMany({
        // A second tap finds it already sending.
        where: { id, store_id: viewer.store_id, status: campaign.status },
        data: {
          status: 'sending',
          // While it sends again, when it was reopened (see `CAMPAIGN_STUCK_MS`).
          finished_at: now,
          recipients_total: await tx.crm_messages.count({ where: { campaign_id: id } }),
        },
      });
      if (claimed.count === 0) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
      const queued = await tx.crm_messages.updateMany({
        where: {
          id: { in: message_ids },
          store_id: viewer.store_id,
          campaign_id: id,
          status: 'failed',
        },
        data: {
          status: 'queued',
          error_code: null,
          error_message: null,
          status_reason_code: null,
          failed_at: null,
          sent_at: null,
          cost_amount: null,
          // A late event of the first try must not touch this one.
          provider_message_id: null,
          provider_message_id_alt: null,
        },
      });
      if (queued.count !== message_ids.length) {
        throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_011);
      }
    });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: {
        reason: 'crm_campaign_retry',
        recipients: message_ids.length,
        estimated_cost: estimate.estimated_cost,
      },
    });
    const event: CampaignRetryEvent = {
      campaign_id: id,
      message_ids,
      attempt: `r${now.getTime()}`,
    };
    this.events.emit(CRM_CAMPAIGN_RETRY_EVENT, event);
    return this.get(id);
  }

  private async evaluateRetry(
    campaign: CampaignRow,
  ): Promise<{ estimate: CampaignEstimate; message_ids: number[] }> {
    const storeId = this.storeId();
    const channel = campaign.channel as CampaignChannel;
    await this.campaigns.assertTemplateSendable(campaign.id, channel);
    const failed = await this.failedMessages(campaign.id);
    const candidates = failed.filter(isRetryableFailure);
    const customerIds = candidates
      .map((row) => row.conversation.customer_id)
      .filter((value): value is number => value !== null);
    const people = customerIds.length
      ? await this.prisma.store_users.findMany({
          where: { user_id: { in: customerIds } },
          select: {
            user_id: true,
            whatsapp_consent: true,
            sms_consent: true,
            email_consent: true,
            user: { select: { first_name: true, last_name: true, email: true, phone: true } },
          },
        })
      : [];
    const cards = channel === 'loyalty_card' ? await this.cardsToRetry(storeId, campaign, customerIds) : null;
    const audience: CampaignAudience = buildAudience(
      people.map((row) => ({
        id: row.user_id,
        first_name: row.user.first_name ?? '',
        last_name: row.user.last_name ?? '',
        email: row.user.email,
        phone: row.user.phone,
        whatsapp_consent: row.whatsapp_consent,
        sms_consent: row.sms_consent,
        email_consent: row.email_consent,
        ...(cards && { loyalty_account_id: cards.get(row.user_id) }),
      })),
      channel,
      this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57',
    );
    // The message goes to the address it had: a customer who changed it is
    // reached by a new send, not by this one.
    const messageOf = new Map(
      candidates.map((row) => [
        `${row.conversation.customer_id}|${row.conversation.contact_address}`,
        row.id,
      ]),
    );
    const reachable = audience.eligible.filter((row) =>
      messageOf.has(`${row.customer_id}|${row.address}`),
    );
    const moved = audience.eligible.length - reachable.length;
    audience.eligible = reachable;
    const store = await this.prisma.withoutScope().stores.findUnique({
      where: { id: storeId },
      select: { name: true },
    });
    const cost = await this.campaigns.costOf(
      storeId,
      { channel, body: campaign.body },
      audience,
      store?.name ?? '',
    );
    const segmentIds = campaign.segment_ids?.length
      ? campaign.segment_ids
      : campaign.segment_id
        ? [campaign.segment_id]
        : [];
    const excluded =
      audience.excluded_no_consent + audience.excluded_no_address + audience.excluded_duplicate;
    return {
      message_ids: reachable.map(
        (row) => messageOf.get(`${row.customer_id}|${row.address}`) as number,
      ),
      estimate: {
        segment_id: segmentIds[0] ?? 0,
        segment_ids: segmentIds,
        channel,
        segment_total: failed.length,
        segments_overlap: 0,
        recipients: reachable.length,
        recipients_unknown_consent: unknownConsentCount(reachable),
        excluded_no_consent: audience.excluded_no_consent,
        excluded_opted_out: audience.excluded_opted_out,
        excluded_unknown: audience.excluded_unknown,
        excluded_no_address: audience.excluded_no_address + moved,
        excluded_duplicate: audience.excluded_duplicate,
        // Whatever is left, so the figures always add up to the failed ones.
        excluded_not_retryable: failed.length - reachable.length - moved - excluded,
        ...cost,
        max_recipients: this.campaigns.maxRecipients(),
        exceeds_max_recipients: reachable.length > this.campaigns.maxRecipients(),
        template_verified: CAMPAIGN_CHANNEL_TRAITS[channel].meta_template ? true : null,
        sample: null,
      },
    };
  }

  /**
   * Who still has the card. Who already got the benefit keeps it, so it is not
   * asked again whether it may be given: only its notice sounds again.
   */
  private async cardsToRetry(storeId: number, campaign: CampaignRow, customerIds: number[]) {
    const channel = await this.campaigns.loyaltyCard(storeId);
    const ends_at = campaign.loyalty_benefit?.ends_at;
    if (!campaign.loyalty_benefit || (ends_at && ends_at <= new Date())) {
      throw new VendixHttpException(
        ErrorCodes.CRM_CAMPAIGN_004,
        'El beneficio de esta campaña ya terminó: no se puede reintentar.',
      );
    }
    const program = await channel.program(storeId, new Date());
    return program ? channel.accounts(program, customerIds, 'coupon') : new Map<number, number>();
  }

  private failedMessages(campaignId: number) {
    return this.prisma.crm_messages.findMany({
      where: { campaign_id: campaignId, status: { in: ['failed', 'bounced'] } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        error_code: true,
        error_message: true,
        status_reason_code: true,
        conversation: { select: { customer_id: true, contact_address: true } },
      },
    });
  }

  private async finishedOrFail(id: number): Promise<CampaignRow> {
    const campaign = await this.campaigns.findOrFail(id);
    if (campaign.is_prepared || (campaign.status !== 'sent' && campaign.status !== 'failed')) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_002);
    }
    return campaign;
  }

  private where(query: CrmCampaignHistoryQueryDto): Prisma.crm_campaignsWhereInput {
    const search = query.search?.trim();
    const and: Prisma.crm_campaignsWhereInput[] = [IS_SEND];
    if (query.channel) and.push({ channel: query.channel });
    if (query.status) and.push(statusWhere(query.status));
    if (query.segment_id) {
      and.push({
        OR: [{ segment_ids: { has: query.segment_id } }, { segment_id: query.segment_id }],
      });
    }
    if (search) {
      and.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { messages: { some: { conversation: { customer: nameSearch(search) } } } },
        ],
      });
    }
    return { AND: and };
  }

  private async present(storeId: number, rows: CampaignRow[]) {
    const counted = await this.campaigns.withResults(
      await this.campaigns.withSegments<CampaignRow>(rows),
    );
    const [templates, reasons] = await Promise.all([
      this.campaigns.emailTemplatesOf(rows.map((row) => row.id)),
      this.campaigns.failureReasons(counted),
    ]);
    return this.withPeople(
      storeId,
      counted.map((row) => ({
        ...row,
        ...templates(row.id),
        failure_reason: reasons.get(row.id) ?? row.failure_reason,
      })),
    );
  }

  /** Who confirmed each send, and the cost of what left (an estimate, see `sendCost`). */
  private async withPeople<
    T extends SendCostRow & { id: number; created_by_user_id: number | null },
  >(storeId: number, rows: T[]) {
    const [senders, dispatched] = await Promise.all([
      campaignSenders(this.prisma, storeId, rows),
      dispatchedCosts(
        this.prisma,
        storeId,
        rows.map((row) => row.id),
      ),
    ]);
    return rows.map((row) => {
      const neverLeft =
        row.recipients_total === 0 && (row.status === 'failed' || row.status === 'cancelled');
      return {
        ...row,
        sent_by: senders.get(row.id) ?? null,
        cost: sendCost(row, dispatched.get(row.id)),
        cost_is_estimated: !neverLeft,
      };
    });
  }

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_001);
    return storeId;
  }
}
