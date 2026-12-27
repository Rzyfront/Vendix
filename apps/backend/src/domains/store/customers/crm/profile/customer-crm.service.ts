import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import { CustomersService } from '../../customers.service';
import { CustomerHistoryService } from '../../history/customer-history.service';
import { ConsentChanges, recordConsentChanges } from '../../consent/customer-consent';
import { RFM_DEFINITIONS } from '../../../../../ai-engine/tools/domains/customers.tools';
import {
  CRM_RFM_PERIOD_DAYS,
  RfmGroupRow,
  rfmPeriodStart,
  scoreRfmPopulation,
} from '../shared/crm-rfm';
import {
  CrmViewer,
  crmNoteVisibility,
  isActiveStoreStaff,
  isStoreCustomer,
  opportunityVisibility,
  resolveCrmViewer,
} from '../shared/crm-access';
import {
  CreateCrmCustomerNoteDto,
  CrmNotesQueryDto,
  CustomerCrmTimelineQueryDto,
  UpdateCrmCustomerNoteDto,
  UpdateCustomerCrmProfileDto,
} from './dto/customer-crm.dto';

export { CRM_RFM_PERIOD_DAYS } from '../shared/crm-rfm';
/** A customer owner must be able to read customers. */
const CUSTOMER_OWNER_PERMISSION = 'store:customers:read';
const PERSON_SELECT = { id: true, first_name: true, last_name: true } as const;
/** The customer also tells who it is without a personal name (QUI-1445). */
const CUSTOMER_SELECT = {
  ...PERSON_SELECT,
  legal_name: true,
  person_type: true,
  phone: true,
  email: true,
} as const;
/** QUI-1219 · Receivable statuses that still owe money (cartera abierta). */
const OPEN_RECEIVABLE_STATUSES = ['open', 'partial', 'overdue'];
/** QUI-1219 · Bookings that are still ahead (not attended, cancelled nor missed). */
const UPCOMING_BOOKING_STATUSES = ['pending', 'confirmed'] as const;
/** Permission to read the accounts receivable (the header balance needs it). */
const RECEIVABLE_READ_PERMISSION = 'store:accounts_receivable:read';
const INVOICING_READ_PERMISSION = 'invoicing:read';

/** `YYYY-MM-DD` of `now` in `timeZone`, as a UTC midnight Date for `@db.Date`. */
export function businessDay(now: Date, timeZone = DEFAULT_STORE_TIMEZONE): Date {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${ymd}T00:00:00.000Z`);
}

/**
 * Customer 360 (PLAN-CRM §4.4): CRM attributes stored on `store_users` (the
 * per-store customer row), tags, free notes and the unified timeline, which
 * lives in `CustomerHistoryService` next to the booking history it extends.
 */
@Injectable()
export class CustomerCrmService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly customers: CustomersService,
    private readonly history: CustomerHistoryService,
  ) {}

  async getProfile(customerId: number) {
    const viewer = this.viewer();
    const membership = await this.membership(customerId);
    const now = new Date();
    // H8: the balance needs the receivables permission (see `canRead`).
    const canReadBalance = this.canReadReceivables();
    // H12: «próxima reserva» starts at the business day in the store zone.
    const timezone = await resolveStoreTimezone(this.prisma, viewer.store_id);
    const ownTasks = viewer.can_see_all
      ? {}
      : {
          OR: [
            { assigned_user_id: viewer.user_id },
            { created_by_user_id: viewer.user_id },
            { supporters: { some: { user_id: viewer.user_id } } },
          ],
        };
    const ownOpportunities = opportunityVisibility(viewer);

    const [
      customer,
      tags,
      openTasks,
      overdueTasks,
      opportunities,
      rfm,
      receivables,
      nextBooking,
      whatsappChats,
    ] = await Promise.all([
        this.prisma.users.findUnique({
          where: { id: customerId },
          select: CUSTOMER_SELECT,
        }),
        this.tagsOf(customerId),
        this.prisma.crm_tasks.count({
          where: { customer_id: customerId, status: 'pending', ...ownTasks },
        }),
        this.prisma.crm_tasks.count({
          where: {
            customer_id: customerId,
            status: 'pending',
            due_at: { lt: now },
            ...ownTasks,
          },
        }),
        this.prisma.crm_opportunities.aggregate({
          where: {
            customer_id: customerId,
            status: 'open',
            ...ownOpportunities,
          },
          _count: { _all: true },
          _sum: { amount: true },
        }),
        this.rfm(customerId, now),
        // QUI-1219 · header indicators: open receivables and next booking.
        canReadBalance
          ? this.prisma.accounts_receivable.aggregate({
              where: {
                customer_id: customerId,
                status: { in: OPEN_RECEIVABLE_STATUSES },
              },
              _sum: { balance: true },
            })
          : Promise.resolve(null),
        this.prisma.bookings.findFirst({
          where: {
            customer_id: customerId,
            status: { in: [...UPCOMING_BOOKING_STATUSES] },
            date: { gte: businessDay(now, timezone) },
          },
          orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
          select: {
            id: true,
            booking_number: true,
            date: true,
            start_time: true,
            status: true,
            product: { select: { name: true } },
          },
        }),
        this.prisma.crm_conversations.count({
          where: { customer_id: customerId, channel: 'whatsapp' },
        }),
      ]);

    return {
      customer,
      owner: membership.crm_owner,
      source: membership.crm_source,
      ad_origin: membership.crm_ad
        ? {
            ad_id: membership.crm_ad.id,
            source_id: membership.crm_ad.source_id,
            headline: membership.crm_ad.headline,
            source_url: membership.crm_ad.source_url,
            campaign_name: membership.crm_ad.campaign?.name ?? null,
            at: membership.crm_ad_at,
          }
        : null,
      stage: membership.crm_stage,
      last_contact_at: membership.crm_last_contact_at,
      consents: {
        whatsapp: membership.whatsapp_consent,
        sms: membership.sms_consent,
        email: membership.email_consent,
        ai_ads: membership.ai_ads_consent,
        updated_at: membership.consent_updated_at,
        source: membership.consent_source,
      },
      tags,
      open_tasks: openTasks,
      overdue_tasks: overdueTasks,
      open_opportunities: {
        count: opportunities._count._all,
        amount: opportunities._sum.amount?.toString() ?? '0',
      },
      rfm,
      pending_balance: receivables
        ? (receivables._sum.balance?.toString() ?? '0')
        : null,
      next_booking: nextBooking
        ? {
            id: nextBooking.id,
            booking_number: nextBooking.booking_number,
            date: nextBooking.date.toISOString().slice(0, 10),
            start_time: nextBooking.start_time,
            status: nextBooking.status,
            product_name: nextBooking.product?.name ?? null,
          }
        : null,
      // QUI-1257: without a phone, the customer can only be written through a
      // WhatsApp chat they already have (Meta does not accept the user name).
      has_whatsapp_chat: whatsappChats > 0,
    };
  }

  async updateProfile(customerId: number, dto: UpdateCustomerCrmProfileDto) {
    const viewer = this.viewer();
    const before = await this.membership(customerId);
    const data: Prisma.store_usersUncheckedUpdateManyInput = {};

    if (dto.owner_user_id !== undefined) {
      // Changing the owner is an assignment: same permission as the inbox.
      if (!viewer.can_see_all) {
        throw new VendixHttpException(ErrorCodes.CRM_PROFILE_001);
      }
      if (
        dto.owner_user_id !== null &&
        !(await isActiveStoreStaff(
          this.prisma,
          dto.owner_user_id,
          CUSTOMER_OWNER_PERMISSION,
        ))
      ) {
        throw new VendixHttpException(ErrorCodes.CRM_STAFF_001);
      }
      data.crm_owner_user_id = dto.owner_user_id;
    }
    if (dto.source !== undefined) data.crm_source = dto.source;
    if (dto.stage_id !== undefined) {
      if (dto.stage_id !== null) {
        const stage = await this.prisma.crm_pipeline_stages.findFirst({
          where: { id: dto.stage_id, is_active: true },
          select: { id: true },
        });
        if (!stage) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
      }
      data.crm_stage_id = dto.stage_id;
    }
    // QUI-1217: consents go through the shared recorder, which keeps the
    // full history (who, when, from where) and writes only real changes.
    const consentChanges: ConsentChanges = {};
    if (dto.consents) {
      const { whatsapp, sms, email, ai_ads } = dto.consents;
      if (whatsapp) consentChanges.whatsapp = whatsapp;
      if (sms) consentChanges.sms = sms;
      if (email) consentChanges.email = email;
      if (ai_ads) consentChanges.ai_ads = ai_ads;
    }
    const changedConsents = await recordConsentChanges(this.prisma, {
      store_id: viewer.store_id,
      customer_id: customerId,
      changes: consentChanges,
      source: 'crm_profile',
      actor_user_id: viewer.user_id,
    });
    const newValues: Record<string, unknown> = { ...data };
    for (const kind of changedConsents) {
      newValues[`${kind}_consent`] = consentChanges[kind];
    }

    if (Object.keys(newValues).length) {
      if (Object.keys(data).length) {
        await this.prisma.store_users.updateMany({
          where: { id: before.id },
          data,
        });
      }
      await this.audit.log({
        userId: viewer.user_id,
        storeId: viewer.store_id,
        action: 'UPDATE',
        resource: 'customer_crm_profile',
        resourceId: customerId,
        oldValues: {
          crm_owner_user_id: before.crm_owner?.id ?? null,
          crm_source: before.crm_source,
          crm_stage_id: before.crm_stage?.id ?? null,
          whatsapp_consent: before.whatsapp_consent,
          sms_consent: before.sms_consent,
          email_consent: before.email_consent,
          ai_ads_consent: before.ai_ads_consent,
        },
        newValues,
        metadata: { reason: 'crm_profile_update' },
      });
    }
    return this.getProfile(customerId);
  }

  /**
   * QUI-1217 (8B): every permission change of the customer in this store,
   * newest first: which permission, from/to, where it came from and who
   * made it (null when the customer did it, e.g. replying «BAJA»).
   */
  async consentHistory(customerId: number) {
    this.viewer();
    await this.membership(customerId);
    const rows = await this.prisma.crm_consent_events.findMany({
      where: { customer_id: customerId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: 200,
      select: {
        id: true,
        consent: true,
        previous_value: true,
        new_value: true,
        source: true,
        note: true,
        created_at: true,
        actor: { select: PERSON_SELECT },
      },
    });
    return rows;
  }

  /**
   * Whether the request user may change owners (same rule `updateProfile`
   * enforces) and the current owner of each customer of THIS store, in one
   * store-scoped read. Bulk owner assignment from the agent (QUI-1042)
   * previews with it instead of loading the full profile (RFM included) once
   * per customer. Ids that are not customers of the store are absent.
   */
  async ownersOf(customerIds: number[]) {
    const viewer = this.viewer();
    const rows = customerIds.length
      ? await this.prisma.store_users.findMany({
          where: { user_id: { in: customerIds } },
          select: { user_id: true, crm_owner: { select: PERSON_SELECT } },
        })
      : [];
    return {
      can_assign: viewer.can_see_all,
      owners: new Map(rows.map((row) => [row.user_id, row.crm_owner])),
    };
  }

  async timeline(customerId: number, query: CustomerCrmTimelineQueryDto) {
    const viewer = this.viewer();
    await this.membership(customerId);
    return this.history.getCrmTimeline(customerId, {
      types: query.types,
      before: query.before ? new Date(query.before) : undefined,
      limit: query.limit ?? 20,
      viewer,
      can_read_invoices: this.canRead(INVOICING_READ_PERMISSION),
    });
  }

  /** Replaces the customer's tags with `tagIds` (all must be of this store). */
  async setTags(customerId: number, tagIds: number[]) {
    const viewer = this.viewer();
    await this.membership(customerId);
    const wanted = [...new Set(tagIds)];
    if (wanted.length) {
      const found = await this.prisma.crm_tags.count({
        where: { id: { in: wanted } },
      });
      if (found !== wanted.length) {
        throw new VendixHttpException(ErrorCodes.CRM_TAG_001);
      }
    }
    await this.prisma.crm_customer_tags.deleteMany({
      where: { customer_id: customerId, tag_id: { notIn: wanted } },
    });
    if (wanted.length) {
      await this.prisma.crm_customer_tags.createMany({
        data: wanted.map((tagId) => ({
          store_id: viewer.store_id,
          customer_id: customerId,
          tag_id: tagId,
          created_by_user_id: viewer.user_id,
        })),
        skipDuplicates: true,
      });
    }
    return this.tagsOf(customerId);
  }

  async listNotes(customerId: number, query: CrmNotesQueryDto) {
    const viewer = this.viewer();
    await this.membership(customerId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // QUI-1254: a note written in the inbox keeps its conversation's visibility.
    const where = { customer_id: customerId, ...crmNoteVisibility(viewer) };
    const [total, data] = await Promise.all([
      this.prisma.crm_notes.count({ where }),
      this.prisma.crm_notes.findMany({
        where,
        include: { created_by: { select: PERSON_SELECT } },
        orderBy: [{ is_pinned: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { data, total, page, limit };
  }

  async createNote(customerId: number, dto: CreateCrmCustomerNoteDto) {
    const viewer = this.viewer();
    await this.membership(customerId);
    return this.prisma.crm_notes.create({
      data: {
        store_id: viewer.store_id,
        customer_id: customerId,
        body: dto.body.trim(),
        is_pinned: dto.is_pinned ?? false,
        kind: dto.kind ?? 'note',
        created_by_user_id: viewer.user_id,
      },
      include: { created_by: { select: PERSON_SELECT } },
    });
  }

  /**
   * Only the author, or whoever sees the whole store, edits a note. QUI-1254:
   * a note written in the inbox keeps the text of the chat (its record), so
   * only its pin changes here; and it stays behind its conversation's
   * visibility, the same rule as `listNotes` (a seller whose conversation was
   * reassigned no longer reaches it, not even by id).
   */
  async updateNote(
    customerId: number,
    noteId: number,
    dto: UpdateCrmCustomerNoteDto,
  ) {
    const viewer = this.viewer();
    const note = await this.prisma.crm_notes.findFirst({
      where: {
        id: noteId,
        customer_id: customerId,
        ...(viewer.can_see_all ? {} : { created_by_user_id: viewer.user_id }),
        ...crmNoteVisibility(viewer),
      },
      select: { id: true, source_message_id: true },
    });
    if (!note) throw new VendixHttpException(ErrorCodes.CRM_NOTE_001);
    if (dto.body !== undefined && note.source_message_id !== null) {
      throw new VendixHttpException(ErrorCodes.CRM_NOTE_002);
    }
    await this.prisma.crm_notes.updateMany({
      where: { id: noteId, customer_id: customerId },
      data: {
        ...(dto.body !== undefined ? { body: dto.body.trim() } : {}),
        ...(dto.is_pinned !== undefined ? { is_pinned: dto.is_pinned } : {}),
      },
    });
    return this.prisma.crm_notes.findFirst({
      where: { id: noteId, customer_id: customerId },
      include: { created_by: { select: PERSON_SELECT } },
    });
  }

  private canReadReceivables(): boolean {
    return this.canRead(RECEIVABLE_READ_PERMISSION);
  }

  /**
   * Data of another module shown inside the profile (balance, invoices).
   * Super admin: the same bypass as `PermissionsGuard`. Owner: the shortcut
   * the whole customer CRM uses (the frontend's `isOwner()`), which the guard
   * does not have; in practice the owner role holds these permissions anyway
   * (r5 H14). Anyone else needs the module's read permission.
   */
  private canRead(permission: string): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      !!context?.permissions?.includes(permission)
    );
  }

  private viewer(): CrmViewer {
    return resolveCrmViewer(ErrorCodes.CRM_CUSTOMER_001);
  }

  /** `store_users` row of the customer in this store, or 404. */
  private async membership(customerId: number) {
    const row = await this.prisma.store_users.findFirst({
      where: { user_id: customerId },
      select: {
        id: true,
        crm_source: true,
        crm_last_contact_at: true,
        // QUI-1216: first Meta ad the customer arrived through.
        crm_ad_at: true,
        crm_ad: {
          select: {
            id: true,
            source_id: true,
            headline: true,
            source_url: true,
            campaign: { select: { name: true } },
          },
        },
        whatsapp_consent: true,
        sms_consent: true,
        email_consent: true,
        ai_ads_consent: true,
        consent_source: true,
        consent_updated_at: true,
        crm_owner: { select: PERSON_SELECT },
        crm_stage: {
          select: {
            id: true,
            name: true,
            kind: true,
            color: true,
            probability: true,
            pipeline_id: true,
          },
        },
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_CUSTOMER_001);
    return row;
  }

  private async tagsOf(customerId: number) {
    const rows = await this.prisma.crm_customer_tags.findMany({
      where: { customer_id: customerId },
      select: {
        tag: {
          select: {
            id: true,
            name: true,
            color: true,
            group_name: true,
            description: true,
          },
        },
      },
      // Mismo orden que el catálogo: por grupo y luego por nombre.
      orderBy: [{ tag: { group_name: 'asc' } }, { tag: { name: 'asc' } }],
    });
    return rows.map((row) => row.tag);
  }

  /**
   * RFM of the customer against the store's buyers of the last
   * {@link CRM_RFM_PERIOD_DAYS} days, with the same scoring as the agent tool.
   * Without finished orders in the window there is no segment.
   */
  private async rfm(customerId: number, now: Date) {
    const grouped = (await this.customers.getSegmentPopulationForAgent(
      rfmPeriodStart(now),
    )) as RfmGroupRow[];
    const own = scoreRfmPopulation(grouped, now).get(customerId);
    if (!own) {
      return {
        period_days: CRM_RFM_PERIOD_DAYS,
        recency_days: null,
        frequency: 0,
        monetary: '0',
        last_purchase_at: null,
        scores: null,
        segment: null,
        description: null,
      };
    }
    return {
      period_days: CRM_RFM_PERIOD_DAYS,
      recency_days: own.recency_days,
      frequency: own.orders,
      monetary: own.spent.toFixed(2),
      last_purchase_at: own.last_purchase_at,
      scores: own.scores,
      segment: own.segment,
      description: RFM_DEFINITIONS[own.segment] ?? null,
    };
  }
}
