import { randomUUID } from 'crypto';
import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { CreateTicketDto } from './dto/create-ticket.dto';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { TicketQueryDto } from './dto/ticket-query.dto';
import { AssignTicketDto } from './dto/ticket-assignment.dto';
import { UpdateTicketStatusDto, CloseTicketDto } from './dto/ticket-status.dto';
import {
  Prisma,
  ticket_status_enum,
  ticket_priority_enum,
  ticket_category_enum,
  ticket_attachment_type_enum,
} from '@prisma/client';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { ImageContext } from '@common/config/image-presets';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  CAPABILITY_REQUEST_TAG,
  CAPABILITY_VOTE_TAG_PREFIX,
  capabilityKeyTag,
  capabilityVoteTag,
  isReservedCapabilityTag,
  withoutReservedCapabilityTags,
} from './capability-tags';
import {
  assertSupportTicket,
  loadTicketForWrite,
  ticketStoreWhere,
  visibleTicketCommentsWhere,
  withoutPqrTag,
} from './ticket-access';
import { assertTicketAssignee } from './ticket-assignee';

export {
  CAPABILITY_REQUEST_TAG,
  capabilityKeyTag,
  capabilityVoteTag,
  isReservedCapabilityTag,
  withoutReservedCapabilityTags,
} from './capability-tags';

/**
 * What the caller may learn about the open request for a capability. The
 * ticket number is only revealed to the organization that owns the ticket.
 */
export interface CapabilityRequestStatus {
  exists: boolean;
  /** This store already asked (it filed it or voted). */
  already_voted: boolean;
  /** The ticket belongs to the caller's organization. */
  own: boolean;
  ticket_number: string | null;
  votes: number;
}

export interface CapabilityRequestInput {
  organizationId: number;
  storeId: number;
  userId: number;
  capabilityKey: string;
  title: string;
  description: string;
}

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    private readonly prisma: OrganizationPrismaService,
    /**
     * Only for capability requests (Vex T5): one ticket per capability across
     * tenants. Reads by capability tag and appends a hashed vote tag; it never
     * returns another organization's data to the caller.
     */
    private readonly globalPrisma: GlobalPrismaService,
    private readonly s3Service: S3Service,
    private readonly s3PathHelper: S3PathHelper,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async create(
    organizationId: number,
    storeId: number | undefined,
    userId: number,
    createTicketDto: CreateTicketDto,
    /** Internal: only `recordCapabilityRequest` may write capability tags. */
    options: { allowReservedTags?: boolean } = {},
  ) {
    try {
      // Get organization for S3 path
      const organization = await this.prisma.organizations.findUnique({
        where: { id: organizationId },
        select: { id: true, slug: true },
      });

      if (!organization) {
        throw new VendixHttpException(ErrorCodes.SUP_ORG_001);
      }

      // Calculate SLA deadline based on priority
      const slaDeadline = this.calculateSlaDeadline(
        createTicketDto.priority || ticket_priority_enum.P3,
      );

      // Process and upload attachments BEFORE persisting the ticket so a
      // failed image/S3 upload never leaves an orphaned ticket in the DB.
      const uploadedKeys: string[] = [];
      let preparedAttachments: Prisma.support_attachmentsUncheckedCreateWithoutTicketInput[] =
        [];
      if (
        createTicketDto.attachments &&
        createTicketDto.attachments.length > 0
      ) {
        preparedAttachments = await this.uploadAttachments(
          organization,
          createTicketDto.attachments,
          userId,
          uploadedKeys,
        );
      }

      // Create ticket and attachment rows atomically; if DB persistence fails,
      // clean up the S3 objects that were already uploaded.
      const ticket = await this.insertWithTicketNumber(
        organizationId,
        async (ticketNumber) =>
          this.prisma.support_tickets.create({
            data: {
              ticket_number: ticketNumber,
              organization_id: organizationId,
              store_id: storeId,
              created_by_user_id: userId,
              title: createTicketDto.title,
              description: createTicketDto.description,
              category: createTicketDto.category || ticket_category_enum.QUESTION,
              priority: createTicketDto.priority || ticket_priority_enum.P3,
              status: ticket_status_enum.NEW,
              related_order_id: createTicketDto.related_order_id,
              related_order_type: createTicketDto.related_order_type,
              related_product_id: createTicketDto.related_product_id,
              tags: withoutPqrTag(createTicketDto.tags || []).filter(
                (tag) =>
                  options.allowReservedTags || !isReservedCapabilityTag(tag),
              ),
              sla_deadline: slaDeadline,
              created_at: new Date(),
              updated_at: new Date(),
              ...(preparedAttachments.length > 0
                ? { attachments: { create: preparedAttachments } }
                : {}),
            },
            include: {
              created_by: {
                select: {
                  id: true,
                  email: true,
                  first_name: true,
                  last_name: true,
                },
              },
            },
          }),
      ).catch(async (dbError) => {
        await this.cleanupUploadedKeys(uploadedKeys);
        throw dbError;
      });

      // Emit event for notifications
      this.eventEmitter.emit('ticket.created', {
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        organization_id: ticket.organization_id,
        store_id: ticket.store_id,
        created_by_user_id: userId,
        priority: ticket.priority,
        category: ticket.category,
        title: ticket.title,
      });

      this.logger.log(`Ticket created: ${ticket.ticket_number}`);
      return { success: true, data: ticket };
    } catch (error) {
      this.logger.error(`Error creating ticket: ${error.message}`);
      throw error;
    }
  }

  /**
   * The open capability request for `capabilityKey`, as the caller may see
   * it. Cross-tenant on purpose (one ticket per capability), read-only.
   */
  async findCapabilityRequest(
    capabilityKey: string,
    organizationId: number,
    storeId: number,
  ): Promise<CapabilityRequestStatus> {
    const ticket = await this.findOpenCapabilityTicket(capabilityKey);
    if (!ticket) {
      return {
        exists: false,
        already_voted: false,
        own: false,
        ticket_number: null,
        votes: 0,
      };
    }
    return this.toCapabilityStatus(ticket, organizationId, storeId);
  }

  /**
   * Files the capability request, or adds this store's vote to the open one.
   * Idempotent per store: asking twice never adds a second vote or ticket.
   * Known limit: two stores asking for a brand-new capability at the same
   * instant can open two tickets (no unique constraint without a migration).
   */
  async recordCapabilityRequest(
    input: CapabilityRequestInput,
  ): Promise<CapabilityRequestStatus & { outcome: 'created' | 'voted' | 'already_voted' }> {
    const voteTag = capabilityVoteTag(input.storeId);
    const existing = await this.findOpenCapabilityTicket(input.capabilityKey);

    if (!existing) {
      const created = await this.create(
        input.organizationId,
        input.storeId,
        input.userId,
        {
          title: input.title,
          description: input.description,
          category: ticket_category_enum.SERVICE_REQUEST,
          priority: ticket_priority_enum.P3,
          tags: [
            CAPABILITY_REQUEST_TAG,
            capabilityKeyTag(input.capabilityKey),
            voteTag,
          ],
        } as CreateTicketDto,
        { allowReservedTags: true },
      );
      return {
        outcome: 'created',
        exists: true,
        already_voted: true,
        own: true,
        ticket_number: created.data.ticket_number,
        votes: 1,
      };
    }

    if (existing.tags.includes(voteTag)) {
      return {
        outcome: 'already_voted',
        ...this.toCapabilityStatus(existing, input.organizationId, input.storeId),
      };
    }

    const updated = await this.globalPrisma.support_tickets.update({
      where: { id: existing.id },
      data: { tags: { push: voteTag }, updated_at: new Date() },
      select: { id: true, ticket_number: true, organization_id: true, tags: true },
    });
    this.logger.log(
      `Capability vote added: ${input.capabilityKey} (ticket ${updated.id})`,
    );
    return {
      outcome: 'voted',
      ...this.toCapabilityStatus(updated, input.organizationId, input.storeId),
    };
  }

  private async findOpenCapabilityTicket(capabilityKey: string) {
    return this.globalPrisma.support_tickets.findFirst({
      where: {
        // Both tags: only tickets the capability flow created (no HTTP writer
        // keeps reserved tags) can collect votes. The flow files them as
        // SERVICE_REQUEST and never as a PQR, so a PQR or another category
        // carrying the tags anyway is never taken (B3: PQR admin update).
        tags: {
          hasEvery: [CAPABILITY_REQUEST_TAG, capabilityKeyTag(capabilityKey)],
        },
        category: ticket_category_enum.SERVICE_REQUEST,
        NOT: { tags: { has: 'pqr' } },
        status: {
          notIn: [ticket_status_enum.RESOLVED, ticket_status_enum.CLOSED],
        },
      },
      orderBy: { id: 'asc' },
      select: { id: true, ticket_number: true, organization_id: true, tags: true },
    });
  }

  private toCapabilityStatus(
    ticket: { ticket_number: string; organization_id: number; tags: string[] },
    organizationId: number,
    storeId: number,
  ): CapabilityRequestStatus {
    const own = ticket.organization_id === organizationId;
    return {
      exists: true,
      already_voted: ticket.tags.includes(capabilityVoteTag(storeId)),
      own,
      ticket_number: own ? ticket.ticket_number : null,
      votes: ticket.tags.filter((tag) =>
        tag.startsWith(CAPABILITY_VOTE_TAG_PREFIX),
      ).length,
    };
  }

  async findAll(
    organizationId: number,
    storeId: number | undefined,
    query: TicketQueryDto,
  ) {
    try {
      const where: any = {
        organization_id: organizationId,
        // Exclude PQR rows — those have their own dedicated list at
        // /store/support/pqr (and /admin/support/pqr / /superadmin/
        // support/pqrs at higher privilege levels). Without this
        // filter the Tickets view shows every PQR too, which the
        // operator sees duplicated in both tabs.
        NOT: { tags: { has: 'pqr' } },
      };

      if (storeId) {
        where.store_id = storeId;
      }

      // Apply filters
      if (query.status) {
        where.status = query.status;
      }
      if (query.priority) {
        where.priority = query.priority;
      }
      if (query.category) {
        where.category = query.category;
      }
      if (query.assigned_to_user_id) {
        where.assigned_to_user_id = query.assigned_to_user_id;
      }
      if (query.customer_id) {
        where.created_by_user_id = query.customer_id;
      }
      if (query.search) {
        where.OR = [
          { title: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
          { ticket_number: { contains: query.search, mode: 'insensitive' } },
        ];
      }
      if (query.tag) {
        where.tags = {
          has: query.tag,
        };
      }
      if (query.date_from || query.date_to) {
        where.created_at = {};
        if (query.date_from) {
          where.created_at.gte = new Date(query.date_from);
        }
        if (query.date_to) {
          where.created_at.lte = new Date(query.date_to);
        }
      }

      const page = Number(query.page) || 1;
      const limit = Number(query.limit) || 10;

      const [total, data] = await Promise.all([
        this.prisma.support_tickets.count({ where }),
        this.prisma.support_tickets.findMany({
          where,
          orderBy: { created_at: 'desc' },
          take: limit,
          skip: (page - 1) * limit,
          include: {
            created_by: {
              select: {
                id: true,
                email: true,
                first_name: true,
                last_name: true,
              },
            },
            assigned_to: {
              select: {
                id: true,
                email: true,
                first_name: true,
                last_name: true,
              },
            },
            attachments: {
              select: {
                id: true,
                file_name: true,
                file_key: true,
                thumbnail_key: true,
                file_type: true,
              },
            },
            _count: {
              select: {
                comments: { where: visibleTicketCommentsWhere() },
              },
            },
          },
        }),
      ]);

      // Sign URLs for attachments
      const ticketsWithUrls = await Promise.all(
        data.map(async (ticket) => {
          const attachmentsWithUrls = await Promise.all(
            ticket.attachments.map(async (att) => ({
              ...att,
              file_url: await this.s3Service.signUrl(att.file_key),
              thumbnail_url: att.thumbnail_key
                ? await this.s3Service.signUrl(att.thumbnail_key)
                : null,
            })),
          );

          return {
            ...ticket,
            attachments: attachmentsWithUrls,
          };
        }),
      );

      return {
        success: true,
        data: ticketsWithUrls,
        meta: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      this.logger.error(`Error fetching tickets: ${error.message}`);
      throw error;
    }
  }

  async findOne(ticketId: number) {
    try {
      const ticket = await this.prisma.support_tickets.findUnique({
        where: { id: ticketId, ...ticketStoreWhere() },
        include: {
          created_by: {
            select: {
              id: true,
              email: true,
              first_name: true,
              last_name: true,
              phone: true,
            },
          },
          assigned_to: {
            select: {
              id: true,
              email: true,
              first_name: true,
              last_name: true,
            },
          },
          attachments: true,
          comments: {
            where: visibleTicketCommentsWhere(),
            orderBy: { created_at: 'asc' },
            include: {
              author: {
                select: {
                  id: true,
                  email: true,
                  first_name: true,
                  last_name: true,
                },
              },
            },
          },
          status_history: {
            orderBy: { created_at: 'desc' },
            include: {
              changed_by: {
                select: {
                  id: true,
                  email: true,
                  first_name: true,
                  last_name: true,
                },
              },
            },
          },
        },
      });

      assertSupportTicket(ticket);

      // Sign URLs for attachments
      const attachmentsWithUrls = await Promise.all(
        ticket.attachments.map(async (att) => ({
          ...att,
          file_url: await this.s3Service.signUrl(att.file_key),
          thumbnail_url: att.thumbnail_key
            ? await this.s3Service.signUrl(att.thumbnail_key)
            : null,
        })),
      );

      return {
        success: true,
        data: {
          ...ticket,
          attachments: attachmentsWithUrls,
        },
      };
    } catch (error) {
      this.logger.error(`Error fetching ticket: ${error.message}`);
      throw error;
    }
  }

  async update(
    ticketId: number,
    updateTicketDto: UpdateTicketDto,
    userId: number,
  ) {
    try {
      const ticket = await loadTicketForWrite(this.prisma, ticketId);
      await this.assertAssignee(ticket, updateTicketDto.assigned_to_user_id, userId);

      // Capability tags are owned by the capability flow: an HTTP update can
      // neither add them nor drop the ones the ticket already has.
      const data = { ...updateTicketDto } as Record<string, unknown>;
      if (Array.isArray(data.tags)) {
        data.tags = withoutReservedCapabilityTags(
          withoutPqrTag(data.tags as string[]),
          ticket.tags ?? [],
        );
      }
      const updated = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: data as unknown as Prisma.support_ticketsUncheckedUpdateInput,
      });

      // Emit event if status changed
      if (updateTicketDto.status && updateTicketDto.status !== ticket.status) {
        this.eventEmitter.emit('ticket.status_changed', {
          ticket_id: ticket.id,
          ticket_number: ticket.ticket_number,
          old_status: ticket.status,
          new_status: updateTicketDto.status,
          changed_by_user_id: userId,
        });
      }

      return { success: true, data: updated };
    } catch (error) {
      this.logger.error(`Error updating ticket: ${error.message}`);
      throw error;
    }
  }

  async assign(ticketId: number, assignDto: AssignTicketDto, userId: number) {
    try {
      const ticket = await loadTicketForWrite(this.prisma, ticketId);
      await this.assertAssignee(ticket, assignDto.assigned_to_user_id, userId);

      // Update ticket
      const updated = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: {
          assigned_to_user_id: assignDto.assigned_to_user_id,
          status: ticket_status_enum.OPEN,
          updated_at: new Date(),
        },
        include: {
          assigned_to: {
            select: {
              id: true,
              email: true,
              first_name: true,
              last_name: true,
            },
          },
        },
      });

      // Create status history
      await this.prisma.support_status_history.create({
        data: {
          ticket_id: ticketId,
          old_status: ticket.status,
          new_status: ticket_status_enum.OPEN,
          change_reason: `Assigned to user ${assignDto.assigned_to_user_id}${assignDto.notes ? ': ' + assignDto.notes : ''}`,
          changed_by_user_id: userId,
          created_at: new Date(),
        },
      });

      // Emit event
      this.eventEmitter.emit('ticket.assigned', {
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        assigned_to_user_id: assignDto.assigned_to_user_id,
        assigned_by_user_id: userId,
      });

      return { success: true, data: updated };
    } catch (error) {
      this.logger.error(`Error assigning ticket: ${error.message}`);
      throw error;
    }
  }

  async updateStatus(
    ticketId: number,
    statusDto: UpdateTicketStatusDto,
    userId: number,
  ) {
    try {
      const ticket = await loadTicketForWrite(this.prisma, ticketId);

      const updateData: any = {
        status: statusDto.status,
        updated_at: new Date(),
      };

      // Set timestamps based on status
      if (statusDto.status === ticket_status_enum.RESOLVED) {
        updateData.resolved_at = new Date();
      } else if (statusDto.status === ticket_status_enum.CLOSED) {
        updateData.closed_at = new Date();
      }

      const updated = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: updateData,
      });

      // Create status history
      await this.prisma.support_status_history.create({
        data: {
          ticket_id: ticketId,
          old_status: ticket.status,
          new_status: statusDto.status,
          change_reason: statusDto.reason,
          change_notes: statusDto.notes,
          changed_by_user_id: userId,
          created_at: new Date(),
        },
      });

      // Emit event
      this.eventEmitter.emit('ticket.status_changed', {
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        old_status: ticket.status,
        new_status: statusDto.status,
        changed_by_user_id: userId,
      });

      return { success: true, data: updated };
    } catch (error) {
      this.logger.error(`Error updating ticket status: ${error.message}`);
      throw error;
    }
  }

  async close(ticketId: number, closeDto: CloseTicketDto, userId: number) {
    try {
      const ticket = await loadTicketForWrite(this.prisma, ticketId);

      const resolutionTime = this.calculateResolutionTime(ticket.created_at);

      const closed = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: {
          status: ticket_status_enum.CLOSED,
          resolution_summary: closeDto.resolution_summary,
          customer_satisfied: closeDto.customer_satisfied,
          resolution_time_minutes: resolutionTime,
          closed_at: new Date(),
          updated_at: new Date(),
        },
      });

      // Create status history
      await this.prisma.support_status_history.create({
        data: {
          ticket_id: ticketId,
          old_status: ticket.status,
          new_status: ticket_status_enum.CLOSED,
          change_reason: 'Ticket closed',
          change_notes: closeDto.resolution_summary,
          changed_by_user_id: userId,
          created_at: new Date(),
        },
      });

      // Emit event
      this.eventEmitter.emit('ticket.closed', {
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        resolution_summary: closeDto.resolution_summary,
        customer_satisfied: closeDto.customer_satisfied,
      });

      return { success: true, data: closed };
    } catch (error) {
      this.logger.error(`Error closing ticket: ${error.message}`);
      throw error;
    }
  }

  async reopen(ticketId: number, userId: number) {
    try {
      const ticket = await loadTicketForWrite(this.prisma, ticketId);

      const reopened = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: {
          status: ticket_status_enum.REOPENED,
          updated_at: new Date(),
        },
      });

      // Create status history
      await this.prisma.support_status_history.create({
        data: {
          ticket_id: ticketId,
          old_status: ticket.status,
          new_status: ticket_status_enum.REOPENED,
          change_reason: 'Ticket reopened by user',
          changed_by_user_id: userId,
          created_at: new Date(),
        },
      });

      return { success: true, data: reopened };
    } catch (error) {
      this.logger.error(`Error reopening ticket: ${error.message}`);
      throw error;
    }
  }

  async getStats(organizationId: number, storeId?: number) {
    try {
      const where: any = { organization_id: organizationId };
      if (storeId) {
        where.store_id = storeId;
      }

      const [
        total,
        byStatus,
        byPriority,
        byCategory,
        overdue,
        avgResolutionTime,
      ] = await Promise.all([
        this.prisma.support_tickets.count({ where }),

        this.prisma.support_tickets.groupBy({
          by: ['status'],
          where,
          _count: true,
        }),

        this.prisma.support_tickets.groupBy({
          by: ['priority'],
          where,
          _count: true,
        }),

        this.prisma.support_tickets.groupBy({
          by: ['category'],
          where,
          _count: true,
        }),

        this.prisma.support_tickets.count({
          where: {
            ...where,
            sla_deadline: { lt: new Date() },
            status: {
              notIn: [ticket_status_enum.RESOLVED, ticket_status_enum.CLOSED],
            },
          },
        }),

        this.prisma.support_tickets.aggregate({
          where: {
            ...where,
            resolution_time_minutes: { not: null },
          },
          _avg: {
            resolution_time_minutes: true,
          },
        }),
      ]);

      return {
        success: true,
        data: {
          total,
          by_status: byStatus.reduce((acc: any, item) => {
            acc[item.status] = item._count;
            return acc;
          }, {}),
          by_priority: byPriority.reduce((acc: any, item) => {
            acc[item.priority] = item._count;
            return acc;
          }, {}),
          by_category: byCategory.reduce((acc: any, item) => {
            acc[item.category] = item._count;
            return acc;
          }, {}),
          overdue,
          avg_resolution_time: avgResolutionTime._avg.resolution_time_minutes,
        },
      };
    } catch (error) {
      this.logger.error(`Error fetching ticket stats: ${error.message}`);
      throw error;
    }
  }

  // Private helper methods

  private assertAssignee(
    ticket: { organization_id: number; assigned_to_user_id: number | null },
    assigneeId: number | null | undefined,
    actingUserId: number,
  ): Promise<void> {
    return assertTicketAssignee(this.prisma, {
      assigneeId,
      currentAssigneeId: ticket.assigned_to_user_id,
      actingUserId,
      team: { organization_id: ticket.organization_id, ...ticketStoreWhere() },
    });
  }

  private async generateTicketNumber(organizationId: number): Promise<string> {
    const prefix = 'TKT';
    const count = await this.prisma.support_tickets.count({
      where: { organization_id: organizationId },
    });
    // Include organization_id to ensure global uniqueness
    return `${prefix}${organizationId}${String(count + 1).padStart(4, '0')}`;
  }

  /**
   * Numbers the ticket right before inserting it. The number comes from
   * `count + 1`, so two simultaneous requests can pick the same one: the
   * unique index rejects the second (P2002), which retries with a new number.
   */
  private async insertWithTicketNumber<T>(
    organizationId: number,
    insert: (ticketNumber: string) => Promise<T>,
  ): Promise<T> {
    const maxAttempts = 5;
    for (let attempt = 1; ; attempt++) {
      const ticketNumber = await this.generateTicketNumber(organizationId);
      try {
        return await insert(ticketNumber);
      } catch (error) {
        const isDuplicate = (error as { code?: string })?.code === 'P2002';
        if (!isDuplicate || attempt >= maxAttempts) throw error;
        this.logger.warn(
          `Ticket number ${ticketNumber} already taken, retrying (${attempt}/${maxAttempts})`,
        );
      }
    }
  }

  private calculateSlaDeadline(priority: ticket_priority_enum): Date {
    const slaMinutes: Record<ticket_priority_enum, number> = {
      [ticket_priority_enum.P0]: 60,
      [ticket_priority_enum.P1]: 240,
      [ticket_priority_enum.P2]: 480,
      [ticket_priority_enum.P3]: 1440,
      [ticket_priority_enum.P4]: 2880,
    };

    const minutes = slaMinutes[priority] || 1440;
    return new Date(Date.now() + minutes * 60 * 1000);
  }

  private calculateResolutionTime(createdAt: Date | null): number | null {
    if (!createdAt) return null;
    const created = new Date(createdAt).getTime();
    const now = Date.now();
    return Math.round((now - created) / (1000 * 60));
  }

  private async uploadAttachments(
    organization: { id: number; slug: string },
    attachments: Array<{
      base64_data: string;
      file_name: string;
      mime_type: string;
      description?: string;
    }>,
    uploadedBy: number,
    uploadedKeys: string[],
  ): Promise<Prisma.support_attachmentsUncheckedCreateWithoutTicketInput[]> {
    // The ticket has no id or number yet, so its files get a random folder.
    const basePath = `${this.s3PathHelper.buildOrgEntityPath(
      organization,
      'support',
    )}/${randomUUID()}`;
    const prepared: Prisma.support_attachmentsUncheckedCreateWithoutTicketInput[] =
      [];

    for (const attachment of attachments) {
      try {
        // Characters like "%" make the key unsafe to sign or delete later; the
        // original name is kept in the `file_name` column.
        const safeName = attachment.file_name
          .replace(/\.[^.]*$/, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '_');
        // Images are stored as WebP. Using that extension here keeps the final
        // key equal to this one, so the main file can be cleaned up even when
        // the upload fails halfway (e.g. on the thumbnail).
        const fileName = `${Date.now()}-${safeName}.webp`;
        const s3Key = `${basePath}/${fileName}`;
        uploadedKeys.push(s3Key);

        const uploadResult = await this.s3Service.uploadBase64(
          attachment.base64_data,
          s3Key,
          attachment.mime_type,
          {
            generateThumbnail: attachment.mime_type.startsWith('image/'),
            context: ImageContext.SUPPORT,
          },
        );

        if (uploadResult.thumbKey) {
          uploadedKeys.push(uploadResult.thumbKey);
        }

        // Get file size from base64
        const buffer = Buffer.from(
          attachment.base64_data.split(',')[1] || attachment.base64_data,
          'base64',
        );
        const fileSize = buffer.length;

        // Determine file type
        const fileType = attachment.mime_type.startsWith('image/')
          ? ticket_attachment_type_enum.IMAGE
          : ticket_attachment_type_enum.DOCUMENT;

        // Only store keys, URLs are generated on demand
        prepared.push({
          file_name: attachment.file_name,
          file_key: uploadResult.key,
          file_size: fileSize,
          file_type: fileType,
          mime_type: attachment.mime_type,
          thumbnail_key: uploadResult.thumbKey,
          uploaded_by_user_id: uploadedBy,
          description: attachment.description,
          created_at: new Date(),
        });

        this.logger.log(`Attachment uploaded successfully: ${fileName}`);
      } catch (error) {
        this.logger.error(`Error uploading attachment: ${error.message}`);
        await this.cleanupUploadedKeys(uploadedKeys);
        throw error;
      }
    }

    return prepared;
  }

  private async cleanupUploadedKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }

    for (const key of keys) {
      try {
        await this.s3Service.deleteFile(key);
      } catch (cleanupError) {
        const message =
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError);
        this.logger.warn(
          `Failed to clean up orphaned S3 object ${key}: ${message}`,
        );
      }
    }
  }
}
