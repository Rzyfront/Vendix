import { Prisma, crm_message_channel_enum } from '@prisma/client';
import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MetadataValuesService } from '../../metadata/metadata-values.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { crmNoteVisibility } from '../crm/shared/crm-access';

/** Sources of the CRM timeline (PLAN-CRM §4.4). */
export const CRM_TIMELINE_TYPES = [
  'order',
  'payment',
  'quotation',
  'booking',
  'message',
  'task',
  'note',
  'segment',
  // QUI-1219 · `email`/`whatsapp` filter the inbox messages of that channel
  // (the items stay `message`, with `channel`); `invoice` and `activity`
  // (calls, meetings, visits logged as typed CRM notes) are their own items.
  'email',
  'whatsapp',
  'invoice',
  'activity',
  // QUI-1219 · `other_message` reads the inbox messages of any channel that is
  // not email, WhatsApp nor internal note (e.g. sms).
  'other_message',
] as const;
export type CrmTimelineType = (typeof CRM_TIMELINE_TYPES)[number];

export interface CrmTimelinePerson {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

export interface CrmTimelineItem {
  type: CrmTimelineType;
  at: Date;
  title: string;
  summary: string | null;
  status: string | null;
  amount: string | null;
  currency: string | null;
  ref: { kind: CrmTimelineType; id: number };
  actor: CrmTimelinePerson | null;
  /** QUI-1198 · Origin of a recorded email (notification, direct, campaign...). */
  origin?: string | null;
  /**
   * QUI-1221 · Tasks: `created` (at `created_at`) or `completed` (at
   * `completed_at`, with the outcome note); a follow-up names the task it
   * came from. `outcome_note` only travels on `completed`.
   */
  event?: 'created' | 'completed';
  outcome_note?: string | null;
  previous_task?: { id: number; title: string } | null;
  /** QUI-1221 · Task due date, apart so the client formats it in the store time zone. */
  due_at?: Date | null;
  /** QUI-1219 · Messages: their channel (`whatsapp`, `email`, `sms`, `internal_note`). */
  channel?: string | null;
  /** QUI-1219 · Activities: what was logged (`call`, `meeting`, `visit`, `other`). */
  activity_kind?: string | null;
  /**
   * QUI-1254 · Notes written as an internal note in the inbox: the
   * conversation they came from (the profile links to it).
   */
  source_conversation_id?: number | null;
}

/** QUI-1219 · Kinds of a CRM note; anything but `note` is a logged activity. */
export const CRM_NOTE_KINDS = ['note', 'call', 'meeting', 'visit', 'other'] as const;
export type CrmNoteKind = (typeof CRM_NOTE_KINDS)[number];

const ACTIVITY_TITLE: Record<string, string> = {
  call: 'Llamada',
  meeting: 'Reunión',
  visit: 'Visita',
  other: 'Actividad',
};

/** Channels that have their own timeline filter (everything else is `other_message`). */
const MESSAGE_NAMED_CHANNELS = ['email', 'whatsapp', 'internal_note'] as const;

const INVOICE_TYPE_TITLE: Record<string, string> = {
  credit_note: 'Nota crédito',
  debit_note: 'Nota débito',
};

export interface CrmTimelineOptions {
  types?: CrmTimelineType[];
  before?: Date;
  limit: number;
  /** Seller/cashier: only messages and tasks assigned to them (DECISIONES §6). */
  viewer: { user_id: number; can_see_all: boolean };
  /**
   * QUI-1219 r5 H3: invoices only for whoever can read Facturación
   * (`invoicing:read`), like the profile's Facturas tab. Absent = no invoices.
   */
  can_read_invoices?: boolean;
}

const TIMELINE_PERSON = { id: true, first_name: true, last_name: true } as const;
const TIMELINE_SUMMARY_LENGTH = 160;

/** QUI-1135: how the timeline names where a segment change came from. */
export function segmentChangeSummary(
  source: string,
  label: string | null,
): string {
  switch (source) {
    case 'pipeline':
      return label ? `Desde el pipeline · ${label}` : 'Desde el pipeline';
    case 'stage_rule':
      return label
        ? `Automático al entrar a la etapa ${label}`
        : 'Automático por etapa';
    case 'task':
      return label ? `Al completar la tarea · ${label}` : 'Al completar una tarea';
    default:
      return 'A mano desde la ficha';
  }
}

@Injectable()
export class CustomerHistoryService {
  private readonly logger = new Logger(CustomerHistoryService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly metadataValues: MetadataValuesService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async getTimeline(customerId: number, page = 1, limit = 20) {
    const skip = (page - 1) * limit;

    const [bookings, total] = await Promise.all([
      this.prisma.bookings.findMany({
        where: { customer_id: customerId },
        include: {
          product: { select: { id: true, name: true } },
          provider: { select: { id: true, display_name: true } },
          data_collection_submissions: {
            select: { id: true, status: true, ai_prediagnosis: true },
            take: 1,
            orderBy: { created_at: 'desc' as const },
          },
          metadata_snapshot: { select: { id: true } },
          consultation_notes: { select: { id: true } },
        },
        orderBy: { date: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.bookings.count({ where: { customer_id: customerId } }),
    ]);

    const data = bookings.map((b: any) => ({
      id: b.id,
      booking_number: b.booking_number,
      date: b.date,
      start_time: b.start_time,
      end_time: b.end_time,
      status: b.status,
      product: b.product,
      provider: b.provider,
      has_intake_data:
        b.data_collection_submissions?.length > 0 &&
        b.data_collection_submissions[0].status !== 'pending',
      has_prediagnosis: !!b.data_collection_submissions?.[0]?.ai_prediagnosis,
      notes_count: b.consultation_notes?.length ?? 0,
      has_snapshot: !!b.metadata_snapshot,
    }));

    return {
      data,
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  async getBookingDetail(customerId: number, bookingId: number) {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, customer_id: customerId },
      include: {
        product: { select: { id: true, name: true } },
        provider: { select: { id: true, display_name: true } },
        data_collection_submissions: {
          select: { id: true, status: true, ai_prediagnosis: true },
          take: 1,
          orderBy: { created_at: 'desc' as const },
        },
        metadata_snapshot: true,
        consultation_notes: {
          orderBy: { created_at: 'desc' as const },
        },
      },
    });

    if (!booking) throw new VendixHttpException(ErrorCodes.CUST_HISTORY_002);
    return booking;
  }

  async getSummaryNotes(customerId: number) {
    return this.prisma.customer_consultation_notes.findMany({
      where: { customer_id: customerId, include_in_summary: true },
      include: {
        booking: {
          select: {
            id: true,
            booking_number: true,
            date: true,
            product: { select: { name: true } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async addNote(
    customerId: number,
    bookingId: number,
    noteKey: string,
    noteValue: string,
    createdById?: number,
  ) {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, customer_id: customerId },
    });
    if (!booking) throw new VendixHttpException(ErrorCodes.CUST_HISTORY_002);

    return this.prisma.customer_consultation_notes.create({
      data: {
        customer_id: customerId,
        booking_id: bookingId,
        note_key: noteKey,
        note_value: noteValue,
        created_by_id: createdById,
      },
    });
  }

  async toggleNoteSummary(noteId: number) {
    const note = await this.prisma.customer_consultation_notes.findUnique({
      where: { id: noteId },
    });
    if (!note) throw new VendixHttpException(ErrorCodes.CUST_HISTORY_003);

    return this.prisma.customer_consultation_notes.update({
      where: { id: noteId },
      data: {
        include_in_summary: !note.include_in_summary,
        updated_at: new Date(),
      },
    });
  }

  async getFullContext(customerId: number) {
    const [customerMetadata, summaryNotes, recentBookings] = await Promise.all([
      this.metadataValues.getValues('customer', customerId),
      this.getSummaryNotes(customerId),
      this.prisma.bookings.findMany({
        where: { customer_id: customerId },
        include: { product: { select: { name: true } } },
        orderBy: { date: 'desc' },
        take: 5,
      }),
    ]);

    return {
      customer_metadata: customerMetadata,
      summary_notes: summaryNotes,
      recent_bookings: recentBookings,
    };
  }

  /**
   * CRM timeline of one customer (PLAN-CRM §4.4): orders, payments,
   * quotations, bookings, inbox messages, CRM tasks and CRM notes, newest
   * first. Each source reads at most `limit` rows older than `before`, so the
   * merged page is exact and `next_before` continues it. Rows that share the
   * exact boundary timestamp with the last item of a page can be skipped:
   * acceptable for a human-paced feed.
   *
   * Every query goes through `StorePrismaService`, so another store's rows are
   * never read. `getTimeline` (bookings only) keeps its contract.
   */
  async getCrmTimeline(customerId: number, options: CrmTimelineOptions) {
    const types = new Set<CrmTimelineType>(
      options.types?.length ? options.types : CRM_TIMELINE_TYPES,
    );
    const take = options.limit;
    // No filter on the first page: `{ not: null }` is rejected by Prisma on
    // the non-nullable `created_at` of the CRM tables.
    const createdBefore = options.before
      ? { created_at: { lt: options.before } }
      : {};
    const ownOnly = !options.viewer.can_see_all;
    const me = options.viewer.user_id;
    // Seller/cashier: only tasks assigned to them, created by them or where
    // they are support.
    const ownTasks = ownOnly
      ? {
          OR: [
            { assigned_user_id: me },
            { created_by_user_id: me },
            { supporters: { some: { user_id: me } } },
          ],
        }
      : {};
    // QUI-1254: a note written in the inbox keeps the visibility of its
    // conversation, like the message it came from.
    const ownNotes = crmNoteVisibility(options.viewer);
    const none = Promise.resolve([] as CrmTimelineItem[]);
    // QUI-1219: `message` reads every channel; otherwise `email`/`whatsapp`
    // read only theirs, `note` also reads the inbox internal notes and
    // `other_message` every channel that no other filter covers.
    const readAllChannels = types.has('message');
    const namedChannels: crm_message_channel_enum[] = [
      ...(['email', 'whatsapp'] as const).filter((channel) => types.has(channel)),
      ...(types.has('note') ? (['internal_note'] as const) : []),
    ];
    const readOtherChannels = types.has('other_message');
    const readMessages =
      readAllChannels || namedChannels.length > 0 || readOtherChannels;
    const channelFilter = (): Prisma.crm_messagesWhereInput => {
      if (readAllChannels) return {};
      const named = { channel: { in: namedChannels } };
      const other = { channel: { notIn: [...MESSAGE_NAMED_CHANNELS] } };
      if (namedChannels.length && readOtherChannels) return { OR: [named, other] };
      return readOtherChannels ? other : named;
    };

    const sources: Promise<CrmTimelineItem[]>[] = [
      types.has('order')
        ? this.prisma.orders
            .findMany({
              where: { customer_id: customerId, ...createdBefore },
              select: {
                id: true,
                order_number: true,
                grand_total: true,
                currency: true,
                state: true,
                channel: true,
                created_at: true,
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'order' as const,
                at: row.created_at as Date,
                title: `Pedido ${row.order_number}`,
                summary: `Canal: ${row.channel}`,
                status: row.state,
                amount: row.grand_total?.toString() ?? null,
                currency: row.currency,
                ref: { kind: 'order' as const, id: row.id },
                actor: null,
              })),
            )
        : none,
      types.has('payment')
        ? this.prisma.payments
            .findMany({
              where: { orders: { customer_id: customerId }, ...createdBefore },
              select: {
                id: true,
                amount: true,
                currency: true,
                state: true,
                created_at: true,
                orders: { select: { id: true, order_number: true } },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'payment' as const,
                at: row.created_at as Date,
                title: `Pago del pedido ${row.orders?.order_number ?? ''}`.trim(),
                summary: null,
                status: row.state,
                amount: row.amount?.toString() ?? null,
                currency: row.currency,
                ref: { kind: 'payment' as const, id: row.id },
                actor: null,
              })),
            )
        : none,
      types.has('quotation')
        ? this.prisma.quotations
            .findMany({
              where: { customer_id: customerId, ...createdBefore },
              select: {
                id: true,
                quotation_number: true,
                grand_total: true,
                status: true,
                valid_until: true,
                created_at: true,
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'quotation' as const,
                at: row.created_at as Date,
                title: `Cotización ${row.quotation_number}`,
                summary: null,
                status: row.status,
                amount: row.grand_total?.toString() ?? null,
                currency: null,
                ref: { kind: 'quotation' as const, id: row.id },
                actor: null,
              })),
            )
        : none,
      types.has('booking')
        ? this.prisma.bookings
            .findMany({
              where: { customer_id: customerId, ...createdBefore },
              select: {
                id: true,
                booking_number: true,
                date: true,
                start_time: true,
                status: true,
                created_at: true,
                product: { select: { name: true } },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'booking' as const,
                at: row.created_at as Date,
                title: `Reserva ${row.booking_number}`,
                summary: [
                  row.product?.name,
                  `${row.date.toISOString().slice(0, 10)} ${row.start_time}`,
                ]
                  .filter(Boolean)
                  .join(' · '),
                status: row.status,
                amount: null,
                currency: null,
                ref: { kind: 'booking' as const, id: row.id },
                actor: null,
              })),
            )
        : none,
      readMessages
        ? this.prisma.crm_messages
            .findMany({
              where: {
                ...createdBefore,
                ...channelFilter(),
                conversation: {
                  customer_id: customerId,
                  ...(ownOnly ? { assigned_user_id: me } : {}),
                },
                // QUI-1254: an internal note that became a profile note is
                // shown once, as that note.
                profile_note: { is: null },
              },
              select: {
                id: true,
                conversation_id: true,
                direction: true,
                channel: true,
                status: true,
                body: true,
                subject: true,
                origin: true,
                template_name: true,
                created_at: true,
                sent_by: { select: TIMELINE_PERSON },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'message' as const,
                at: row.created_at,
                title:
                  row.channel === 'internal_note'
                    ? 'Nota interna en la bandeja'
                    : row.channel === 'loyalty_card'
                      ? 'Aviso en la tarjeta de fidelidad'
                      : `${row.direction === 'inbound' ? 'Mensaje recibido' : 'Mensaje enviado'} por ${row.channel}`,
                // An email reads by its subject; its body is only a text summary.
                summary: row.subject
                  ? row.subject.slice(0, TIMELINE_SUMMARY_LENGTH)
                  : row.body
                    ? row.body.slice(0, TIMELINE_SUMMARY_LENGTH)
                    : row.template_name
                      ? `[plantilla] ${row.template_name}`
                      : null,
                // An internal note is never sent: no delivery status (QUI-1254).
                status: row.channel === 'internal_note' ? null : row.status,
                amount: null,
                currency: null,
                // The inbox opens a conversation, not a message.
                ref: { kind: 'message' as const, id: row.conversation_id },
                actor: row.sent_by,
                origin: row.origin,
                channel: row.channel,
              })),
            )
        : none,
      types.has('task')
        ? this.prisma.crm_tasks
            .findMany({
              where: {
                customer_id: customerId,
                ...createdBefore,
                ...ownTasks,
              },
              select: {
                id: true,
                title: true,
                status: true,
                due_at: true,
                created_at: true,
                assigned_user: { select: TIMELINE_PERSON },
                created_by: { select: TIMELINE_PERSON },
                previous_task: { select: { id: true, title: true } },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'task' as const,
                at: row.created_at,
                title: row.title,
                summary: row.previous_task
                  ? `Viene de «${row.previous_task.title}»`
                  : null,
                status: row.status,
                amount: null,
                currency: null,
                ref: { kind: 'task' as const, id: row.id },
                actor: row.created_by,
                event: 'created' as const,
                previous_task: row.previous_task,
                due_at: row.due_at,
              })),
            )
        : none,
      // QUI-1221: a completed task is its own event, when it was completed,
      // with the outcome note written in that step.
      types.has('task')
        ? this.prisma.crm_tasks
            .findMany({
              where: {
                customer_id: customerId,
                status: 'done',
                completed_at: options.before
                  ? { lt: options.before }
                  : { not: null },
                ...ownTasks,
              },
              select: {
                id: true,
                title: true,
                outcome_note: true,
                completed_at: true,
                assigned_user: { select: TIMELINE_PERSON },
                completed_by: { select: TIMELINE_PERSON },
                previous_task: { select: { id: true, title: true } },
              },
              orderBy: { completed_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'task' as const,
                at: row.completed_at as Date,
                title: `Tarea completada: ${row.title}`,
                // Shown whole, like a note: it is what the seller wrote.
                summary: row.outcome_note ? `Resultado: ${row.outcome_note}` : null,
                status: 'done',
                amount: null,
                currency: null,
                ref: { kind: 'task' as const, id: row.id },
                // Who completed it; tasks completed before it was stored
                // fall back to their assignee.
                actor: row.completed_by ?? row.assigned_user,
                event: 'completed' as const,
                outcome_note: row.outcome_note,
                previous_task: row.previous_task,
              })),
            )
        : none,
      types.has('note')
        ? this.prisma.crm_notes
            .findMany({
              where: {
                customer_id: customerId,
                kind: 'note',
                ...createdBefore,
                ...ownNotes,
              },
              select: {
                id: true,
                body: true,
                is_pinned: true,
                created_at: true,
                source_conversation_id: true,
                created_by: { select: TIMELINE_PERSON },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'note' as const,
                at: row.created_at,
                title: row.is_pinned ? 'Nota fijada' : 'Nota',
                summary: row.body,
                status: null,
                amount: null,
                currency: null,
                ref: { kind: 'note' as const, id: row.id },
                actor: row.created_by,
                source_conversation_id: row.source_conversation_id,
              })),
            )
        : none,
      // QUI-1219: calls, meetings and visits logged from the profile.
      types.has('activity')
        ? this.prisma.crm_notes
            .findMany({
              where: {
                customer_id: customerId,
                kind: { not: 'note' },
                ...createdBefore,
              },
              select: {
                id: true,
                body: true,
                kind: true,
                created_at: true,
                created_by: { select: TIMELINE_PERSON },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'activity' as const,
                at: row.created_at,
                title: ACTIVITY_TITLE[row.kind] ?? 'Actividad',
                summary: row.body,
                status: null,
                amount: null,
                currency: null,
                ref: { kind: 'activity' as const, id: row.id },
                actor: row.created_by,
                activity_kind: row.kind,
              })),
            )
        : none,
      // QUI-1219: invoices of the customer, at their issue date (always set).
      types.has('invoice') && options.can_read_invoices
        ? this.prisma.invoices
            .findMany({
              where: {
                customer_id: customerId,
                ...(options.before ? { issue_date: { lt: options.before } } : {}),
              },
              select: {
                id: true,
                invoice_number: true,
                invoice_type: true,
                status: true,
                total_amount: true,
                currency: true,
                issue_date: true,
              },
              orderBy: { issue_date: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'invoice' as const,
                at: row.issue_date,
                title: `${INVOICE_TYPE_TITLE[row.invoice_type as string] ?? 'Factura'} ${row.invoice_number ?? '(borrador)'}`,
                summary: null,
                status: row.status,
                amount: row.total_amount?.toString() ?? null,
                currency: row.currency ?? null,
                ref: { kind: 'invoice' as const, id: row.id },
                actor: null,
              })),
            )
        : none,
      types.has('segment')
        ? this.prisma.crm_segment_member_events
            .findMany({
              where: { customer_id: customerId, ...createdBefore },
              select: {
                id: true,
                segment_name: true,
                action: true,
                source: true,
                source_label: true,
                created_at: true,
                created_by: { select: TIMELINE_PERSON },
              },
              orderBy: { created_at: 'desc' },
              take,
            })
            .then((rows) =>
              rows.map((row) => ({
                type: 'segment' as const,
                at: row.created_at,
                title:
                  row.action === 'removed'
                    ? `Quitado del segmento ${row.segment_name}`
                    : `Agregado al segmento ${row.segment_name}`,
                summary: segmentChangeSummary(row.source, row.source_label),
                status: row.source,
                amount: null,
                currency: null,
                ref: { kind: 'segment' as const, id: row.id },
                actor: row.created_by,
              })),
            )
        : none,
    ];

    const results = await Promise.all(sources);
    const merged = results
      .flat()
      .sort((a, b) => b.at.getTime() - a.at.getTime());
    const data = merged.slice(0, take);
    // A source that filled its `take` may still hold older rows.
    const hasMore =
      merged.length > take || results.some((rows) => rows.length === take);
    return {
      data,
      meta: {
        has_more: hasMore,
        next_before: hasMore ? data[data.length - 1].at.toISOString() : null,
      },
    };
  }
}
