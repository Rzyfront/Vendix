import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { NotificationDispatcher } from '../../../notifications/notification-dispatcher.service';
import {
  CRM_OPPORTUNITY_ASSIGNED_NOTIFICATION,
  CRM_PIPELINE_MANAGE_PERMISSION,
  CRM_PIPELINE_ROUTE,
  CrmPipelineService,
} from '../pipeline/crm-pipeline.service';
import {
  BULK_MEMBERS_MAX,
  CrmSegmentMembersService,
} from '../segments/crm-segment-members.service';
import { CrmSegmentsService } from '../segments/crm-segments.service';
import { type CrmViewer, resolveCrmViewer } from '../shared/crm-access';
import {
  CRM_TASK_ASSIGNED_NOTIFICATION,
  CRM_TASKS_ROUTE,
} from '../tasks/crm-task-notifications';
import { CRM_TASKS_PERMISSION, CrmTasksService } from '../tasks/crm-tasks.service';
import { CrmCampaignsService } from './crm-campaigns.service';
import type { CrmCampaignFollowUpDto } from './dto/crm-campaigns.dto';

/** Tasks or opportunities created one per customer in one go. */
export const FOLLOW_UP_MAX_EACH = 100;
/** A second tap finds the first one still working. */
const LOCK_SECONDS = 120;

const ACTION_PERMISSION = {
  segment: 'store:crm_segments:manage',
  task: CRM_TASKS_PERMISSION,
  opportunity: CRM_PIPELINE_MANAGE_PERMISSION,
} as const;

export interface CampaignFollowUpResult {
  created: number;
  /** Customers of the group that could not be added (archived, deleted). */
  failed: number;
  segment: { id: number; name: string } | null;
}

/**
 * Follow-up of a send (QUI-1482): a group of its customers (did not read,
 * read without answering, answered) becomes a segment, or one task or one
 * opportunity per customer. Each one goes through its own service, so its
 * rules and history are the same as when it is created by hand. Sending
 * another campaign to the group is sending it to its segment, with the
 * recipients and cost confirmed there: nothing is sent from here.
 */
@Injectable()
export class CrmCampaignFollowUpService {
  private readonly logger = new Logger(CrmCampaignFollowUpService.name);

  constructor(
    private readonly campaigns: CrmCampaignsService,
    private readonly segments: CrmSegmentsService,
    private readonly members: CrmSegmentMembersService,
    private readonly tasks: CrmTasksService,
    private readonly pipeline: CrmPipelineService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly audit: AuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async create(id: number, dto: CrmCampaignFollowUpDto): Promise<CampaignFollowUpResult> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_CAMPAIGN_001);
    this.assertAllowed(dto.action);
    const campaign = await this.campaigns.findOrFail(id);
    const customers = await this.campaigns.customersWith(campaign, dto.group);
    if (!customers.length || customers.length !== dto.confirm_customers) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_012, undefined, {
        customers: customers.length,
      });
    }
    if (dto.action !== 'segment' && customers.length > FOLLOW_UP_MAX_EACH) {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_013);
    }

    const key = `crm:campaign:follow-up:${viewer.store_id}:${id}:${dto.group}:${dto.action}:${dto.name}`;
    if ((await this.redis.set(key, '1', 'EX', LOCK_SECONDS, 'NX')) !== 'OK') {
      throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_014);
    }
    let result: CampaignFollowUpResult;
    try {
      result =
        dto.action === 'segment'
          ? await this.createSegment(dto.name, campaign.name, customers)
          : await this.createEach(viewer, dto, campaign.name, customers);
    } catch (error) {
      await this.redis.del(key);
      throw error;
    }
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'CUSTOM',
      resource: 'crm_campaigns',
      resourceId: id,
      metadata: {
        reason: 'crm_campaign_follow_up',
        group: dto.group,
        action: dto.action,
        created: result.created,
        failed: result.failed,
        segment_id: result.segment?.id ?? null,
      },
    });
    return result;
  }

  private async createSegment(
    name: string,
    campaignName: string,
    customers: number[],
  ): Promise<CampaignFollowUpResult> {
    const segment = await this.segments.create({
      name,
      description: `Seguimiento de la campaña «${campaignName}»`,
      is_dynamic: false,
    });
    let added = 0;
    try {
      for (let i = 0; i < customers.length; i += BULK_MEMBERS_MAX) {
        const batch = customers.slice(i, i + BULK_MEMBERS_MAX);
        added += (await this.members.addMany(segment.id, batch)).added;
      }
    } catch (error) {
      // Half a segment would look like the whole group.
      await this.segments.remove(segment.id).catch(() => undefined);
      throw error;
    }
    return {
      created: added,
      failed: customers.length - added,
      segment: { id: segment.id, name: segment.name },
    };
  }

  /** One by one: a customer that fails does not stop the rest. */
  private async createEach(
    viewer: CrmViewer,
    dto: CrmCampaignFollowUpDto,
    campaignName: string,
    customers: number[],
  ): Promise<CampaignFollowUpResult> {
    let created = 0;
    let firstError: unknown = null;
    for (const customer_id of customers) {
      try {
        if (dto.action === 'task') {
          await this.tasks.create(
            {
              title: dto.name,
              description: `Seguimiento de la campaña «${campaignName}»`,
              customer_id,
              ...(dto.due_at ? { due_at: dto.due_at } : {}),
              ...(dto.assigned_user_id ? { assigned_user_id: dto.assigned_user_id } : {}),
            },
            { notifyAssignee: false },
          );
        } else {
          await this.pipeline.create(
            {
              title: dto.name,
              customer_id,
              ...(dto.assigned_user_id ? { owner_user_id: dto.assigned_user_id } : {}),
            },
            { notifyOwner: false },
          );
        }
        created += 1;
      } catch (error) {
        firstError ??= error;
        this.logger.warn(
          `Follow-up ${dto.action} for customer ${customer_id} failed: ${(error as Error)?.message}`,
        );
      }
    }
    // Nothing was created: its reason (who may take it, no pipeline) is the answer.
    if (!created) throw firstError;
    await this.notifyOwner(viewer, dto, created);
    return { created, failed: customers.length - created, segment: null };
  }

  /** One notice for all of them, not one per customer. */
  private async notifyOwner(viewer: CrmViewer, dto: CrmCampaignFollowUpDto, created: number) {
    if (!dto.assigned_user_id || dto.assigned_user_id === viewer.user_id) return;
    const isTask = dto.action === 'task';
    const noun = isTask
      ? created === 1 ? 'tarea' : 'tareas'
      : created === 1 ? 'oportunidad' : 'oportunidades';
    await this.dispatcher
      .notify({
        store_id: viewer.store_id,
        user_ids: [dto.assigned_user_id],
        type: isTask ? CRM_TASK_ASSIGNED_NOTIFICATION : CRM_OPPORTUNITY_ASSIGNED_NOTIFICATION,
        title: `${created} ${noun} a tu cargo`,
        body: dto.name,
        data: {
          kind: isTask ? 'crm_task' : 'crm_opportunity',
          url: isTask ? CRM_TASKS_ROUTE : CRM_PIPELINE_ROUTE,
        },
      })
      .catch((error: unknown) =>
        this.logger.warn(`Follow-up notice not sent: ${(error as Error)?.message}`),
      );
  }

  /** The route asks for sending campaigns; what it creates asks for its own permission too. */
  private assertAllowed(action: CrmCampaignFollowUpDto['action']): void {
    const context = RequestContextService.getContext();
    if (context?.is_super_admin || context?.is_owner) return;
    if (!context?.permissions?.includes(ACTION_PERMISSION[action])) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
  }
}
