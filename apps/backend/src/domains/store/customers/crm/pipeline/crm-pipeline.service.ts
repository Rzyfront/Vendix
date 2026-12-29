import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { StoreBootstrapHelper } from '../../../../../common/helpers/store-bootstrap.helper';
import {
  CrmViewer,
  crmTaskVisibility,
  isActiveStoreStaff,
  isStoreCustomer,
  opportunityOwnedBy,
  opportunityVisibility,
  resolveCrmViewer,
} from '../shared/crm-access';
import { CrmSegmentMembersService } from '../segments/crm-segment-members.service';
import { NotificationDispatcher } from '../../../notifications/notification-dispatcher.service';
import {
  CRM_OPPORTUNITY_SOURCES,
  CreateCrmOpportunityDto,
  CreateCrmStageDto,
  CrmOpportunitiesQueryDto,
  MoveCrmOpportunityDto,
  OpenCrmOpportunitiesQueryDto,
  UpdateCrmOpportunityDto,
  UpdateCrmStageDto,
} from './dto/crm-pipeline.dto';

export const CRM_PIPELINE_READ_PERMISSION = 'store:crm_pipeline:read';
export const CRM_PIPELINE_MANAGE_PERMISSION = 'store:crm_pipeline:manage';
/** Max cards on one board; the oldest closed ones drop first. */
const BOARD_LIMIT = 500;

const PERSON_SELECT = { id: true, first_name: true, last_name: true } as const;
/** QUI-1220: the customer also tells its natural/legal person type. */
const CUSTOMER_SELECT = {
  ...PERSON_SELECT,
  person_type: true,
  legal_name: true,
  phone: true,
  email: true,
} as const;

export const CRM_OPPORTUNITY_ASSIGNED_NOTIFICATION = 'crm_opportunity_assigned';
export const CRM_PIPELINE_ROUTE = '/admin/customers/pipeline';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Cap of pending tasks read to decorate one board. */
const BOARD_TASKS_LIMIT = 5000;

export const STAGE_SELECT = {
  id: true,
  pipeline_id: true,
  name: true,
  kind: true,
  probability: true,
  color: true,
  sort_order: true,
  is_active: true,
  on_enter_add_segment_id: true,
  on_enter_remove_segment_id: true,
  stale_after_days: true,
} as const;

const OPPORTUNITY_INCLUDE = {
  customer: { select: CUSTOMER_SELECT },
  owner: { select: PERSON_SELECT },
  stage: { select: STAGE_SELECT },
  quotation: { select: { id: true, quotation_number: true, status: true } },
  assignees: {
    select: { user: { select: PERSON_SELECT } },
    orderBy: { id: 'asc' as const },
  },
  products: {
    select: { product: { select: { id: true, name: true, sku: true } } },
    orderBy: { id: 'asc' as const },
  },
  _count: { select: { attachments: true } },
} as const;

type OpportunityRow = Prisma.crm_opportunitiesGetPayload<{
  include: typeof OPPORTUNITY_INCLUDE;
}>;
type StageRow = Prisma.crm_pipeline_stagesGetPayload<{
  select: typeof STAGE_SELECT;
}>;

/** QUI-1220: pending task shown on a card ("próxima tarea"). */
export interface CrmCardTask {
  id: number;
  title: string;
  due_at: Date | null;
}

/** QUI-1220: what the board adds to each card besides its row. */
interface CardActivity {
  pending_tasks: number;
  next_task: CrmCardTask | null;
  last_activity_at: Date;
}

/** Why completing a task did not move its opportunity. */
export type CrmTaskMoveSkipReason =
  | 'opportunity_missing'
  | 'opportunity_closed'
  | 'already_in_stage'
  | 'stage_unavailable'
  | 'failed';

/** What completing a task that "moves the opportunity" did to it. */
export interface CrmTaskOpportunityMove {
  moved: boolean;
  reason: CrmTaskMoveSkipReason | null;
  stage: { id: number; name: string; kind: string } | null;
}

/** Cap of the open opportunities offered by the task form. */
const OPEN_FOR_CUSTOMER_LIMIT = 20;

/**
 * Sales pipeline (PLAN-CRM §4.6). The stage kind drives the opportunity
 * status: moving into a `won` stage wins it, into a `lost` stage loses it
 * (with a reason) and back into an `open` stage reopens it. Probability is the
 * stage's: `crm_opportunities` has no own column for it.
 *
 * A seller only sees and moves the opportunities they own; owner/admin
 * (see-all) see the whole store. Editing stages is store configuration and
 * needs see-all.
 */
@Injectable()
export class CrmPipelineService {
  private readonly logger = new Logger(CrmPipelineService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly bootstrap: StoreBootstrapHelper,
    private readonly segmentMembers: CrmSegmentMembersService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly s3: S3Service,
  ) {}

  /**
   * Pipelines with their stages; creates "Ventas" if the store has none.
   * Archived pipelines (QUI-1220) only come back with `includeArchived`
   * (the pipeline manager).
   */
  async listPipelines(options: { includeArchived?: boolean } = {}) {
    const viewer = this.viewer();
    let pipelines = await this.readPipelines();
    if (!pipelines.length) {
      await this.bootstrap.ensureDefaultCrmPipeline({
        store_id: viewer.store_id,
      });
      pipelines = await this.readPipelines();
    }
    return options.includeArchived
      ? pipelines
      : pipelines.filter((pipeline) => !pipeline.is_archived);
  }

  async createStage(pipelineId: number, dto: CreateCrmStageDto) {
    const viewer = this.viewer();
    this.assertCanConfigure(viewer);
    const pipeline = await this.prisma.crm_pipelines.findFirst({
      where: { id: pipelineId },
      select: { id: true },
    });
    if (!pipeline) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    const last = await this.prisma.crm_pipeline_stages.findFirst({
      where: { pipeline_id: pipelineId },
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    try {
      return await this.prisma.crm_pipeline_stages.create({
        data: {
          store_id: viewer.store_id,
          pipeline_id: pipelineId,
          name: dto.name.trim(),
          kind: dto.kind ?? 'open',
          probability: dto.probability ?? null,
          color: dto.color ?? null,
          sort_order: dto.sort_order ?? (last ? last.sort_order + 1 : 0),
          stale_after_days: dto.stale_after_days ?? null,
        },
        select: STAGE_SELECT,
      });
    } catch (error) {
      throw this.mapStageUnique(error);
    }
  }

  async updateStage(stageId: number, dto: UpdateCrmStageDto) {
    const viewer = this.viewer();
    this.assertCanConfigure(viewer);
    const stage = await this.findStage(stageId);
    await this.assertRuleSegments(dto);
    if (dto.is_active === false && stage.is_active) {
      const open = await this.prisma.crm_opportunities.count({
        where: { stage_id: stageId, status: 'open' },
      });
      if (open) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_006);
    }
    try {
      await this.prisma.crm_pipeline_stages.updateMany({
        where: { id: stageId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.probability !== undefined
            ? { probability: dto.probability }
            : {}),
          ...(dto.color !== undefined ? { color: dto.color } : {}),
          ...(dto.sort_order !== undefined ? { sort_order: dto.sort_order } : {}),
          ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
          ...(dto.on_enter_add_segment_id !== undefined
            ? { on_enter_add_segment_id: dto.on_enter_add_segment_id }
            : {}),
          ...(dto.on_enter_remove_segment_id !== undefined
            ? { on_enter_remove_segment_id: dto.on_enter_remove_segment_id }
            : {}),
          ...(dto.stale_after_days !== undefined
            ? { stale_after_days: dto.stale_after_days }
            : {}),
        },
      });
    } catch (error) {
      throw this.mapStageUnique(error);
    }
    return this.findStage(stageId);
  }

  /**
   * Board of one pipeline: its stages, each with its cards. Without
   * `pipeline_id` it opens the viewer's pinned pipeline (QUI-1220), else the
   * store's default. Each column carries count, total and weighted value;
   * each card its pending tasks, next task, last activity and days in stage.
   */
  async board(query: CrmOpportunitiesQueryDto) {
    const viewer = this.viewer();
    const pipelines = await this.listPipelines({ includeArchived: true });
    const active = pipelines.filter((row) => !row.is_archived);
    const pinnedId = await this.pinnedPipelineId(viewer);
    const pipeline = query.pipeline_id
      ? pipelines.find((row) => row.id === query.pipeline_id)
      : (active.find((row) => row.id === pinnedId) ??
        active.find((row) => row.is_default) ??
        active[0] ??
        pipelines[0]);
    if (!pipeline) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);

    const and: Prisma.crm_opportunitiesWhereInput[] = [
      { pipeline_id: pipeline.id },
      opportunityVisibility(viewer),
    ];
    if (query.owner === 'me') and.push(opportunityOwnedBy(viewer.user_id));
    else if (query.owner) and.push(opportunityOwnedBy(Number(query.owner)));
    if (query.status) and.push({ status: query.status });
    if (query.customer_id) and.push({ customer_id: query.customer_id });
    if (query.source) and.push({ source: query.source });
    if (query.tag_id) {
      and.push({
        customer: {
          crm_customer_tags: {
            some: { tag_id: query.tag_id, store_id: viewer.store_id },
          },
        },
      });
    }
    if (query.close_from || query.close_to) {
      and.push({
        expected_close_date: {
          ...(query.close_from ? { gte: this.dateOnly(query.close_from) } : {}),
          ...(query.close_to ? { lte: this.dateOnly(query.close_to) } : {}),
        },
      });
    }
    const q = query.q?.trim();
    if (q) {
      and.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { customer: { first_name: { contains: q, mode: 'insensitive' } } },
          { customer: { last_name: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    const rows = await this.prisma.crm_opportunities.findMany({
      where: { AND: and },
      include: OPPORTUNITY_INCLUDE,
      orderBy: [{ status: 'asc' }, { updated_at: 'desc' }],
      take: BOARD_LIMIT,
    });
    const activity = await this.activityOf(viewer, rows);
    const now = new Date();
    let cards = rows
      .map((row) => this.toOpportunity(row, activity.get(row.id), now))
      .sort((a, b) => a.sort_order - b.sort_order || b.id - a.id);
    if (query.stale === 'true') cards = cards.filter((card) => card.is_stale);

    let openCount = 0;
    let openAmount = 0;
    let openWeighted = 0;
    for (const card of cards) {
      if (card.status !== 'open') continue;
      openCount++;
      openAmount += Number(card.amount ?? 0);
      openWeighted += card.weighted_amount;
    }

    const stages = pipeline.stages
      .filter(
        (stage) =>
          stage.is_active || cards.some((card) => card.stage_id === stage.id),
      )
      .map((stage) => {
        const opportunities = cards.filter((card) => card.stage_id === stage.id);
        let total = 0;
        let weighted = 0;
        for (const card of opportunities) {
          total += Number(card.amount ?? 0);
          weighted += card.weighted_amount;
        }
        return {
          ...stage,
          count: opportunities.length,
          total_amount: total.toFixed(2),
          weighted_amount: weighted.toFixed(2),
          stale_count: opportunities.filter((card) => card.is_stale).length,
          opportunities,
        };
      });

    return {
      pipeline: {
        id: pipeline.id,
        name: pipeline.name,
        is_default: pipeline.is_default,
        is_archived: pipeline.is_archived,
        lost_reasons: this.lostReasons(pipeline.lost_reasons),
      },
      pipelines: active.map(({ id, name, is_default }) => ({
        id,
        name,
        is_default,
      })),
      pinned_pipeline_id: pinnedId,
      totals: {
        open_count: openCount,
        open_amount: openAmount.toFixed(2),
        weighted_amount: openWeighted.toFixed(2),
      },
      stages,
      truncated: rows.length === BOARD_LIMIT,
    };
  }

  async findOne(id: number) {
    return this.detail(this.viewer(), id);
  }

  /**
   * One visible opportunity with its activity (pending tasks, next task,
   * last activity). Attachments are listed by their own service.
   */
  async detail(viewer: CrmViewer, id: number) {
    const row = await this.findVisible(viewer, id);
    const activity = await this.activityOf(viewer, [row]);
    return this.toOpportunity(row, activity.get(row.id));
  }

  /** Throws CRM_OPPORTUNITY_001 unless the viewer sees the opportunity. */
  async assertVisible(id: number): Promise<{ id: number; customer_id: number }> {
    const row = await this.findVisible(this.viewer(), id);
    return { id: row.id, customer_id: row.customer_id };
  }

  /**
   * Open opportunities of one customer for the task form: board, current
   * stage and the active stages of that board. Same visibility as the board,
   * so a seller only gets their own. `include_id` (the opportunity of the
   * task being edited) is added when it is not in the first page.
   */
  async openForCustomer(query: OpenCrmOpportunitiesQueryDto) {
    const viewer = this.viewer();
    const open: Prisma.crm_opportunitiesWhereInput[] = [
      { customer_id: query.customer_id, status: 'open' },
      opportunityVisibility(viewer),
    ];
    const select = {
      id: true,
      title: true,
      stage: { select: STAGE_SELECT },
      pipeline: {
        select: {
          id: true,
          name: true,
          stages: {
            where: { is_active: true },
            select: STAGE_SELECT,
            orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
          },
        },
      },
    };
    const rows = await this.prisma.crm_opportunities.findMany({
      where: { AND: open },
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      take: OPEN_FOR_CUSTOMER_LIMIT,
      select,
    });
    const includeId = query.include_id;
    if (includeId && !rows.some((row) => row.id === includeId)) {
      const linked = await this.prisma.crm_opportunities.findFirst({
        where: { AND: [{ id: includeId }, ...open] },
        select,
      });
      if (linked) rows.push(linked);
    }
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      pipeline: { id: row.pipeline.id, name: row.pipeline.name },
      stage: row.stage,
      stages: row.pipeline.stages,
    }));
  }

  /**
   * Stage a task may move its linked opportunity to: of the opportunity's
   * board, active and not `lost` (losing needs a reason; that stays on the
   * board). Throws CRM_TASK_002 otherwise.
   */
  async assertTaskTargetStage(
    opportunityId: number,
    stageId: number,
  ): Promise<void> {
    const [opportunity, stage] = await Promise.all([
      this.prisma.crm_opportunities.findFirst({
        where: { id: opportunityId },
        select: { pipeline_id: true },
      }),
      this.prisma.crm_pipeline_stages.findFirst({
        where: { id: stageId },
        select: STAGE_SELECT,
      }),
    ]);
    if (!opportunity || !stage || !this.isTaskTarget(stage, opportunity.pipeline_id)) {
      throw new VendixHttpException(ErrorCodes.CRM_TASK_002);
    }
  }

  /**
   * A task that "moves the opportunity" was completed: same move as the
   * board ({@link applyStage}), a `won` stage wins it. Linking the task is
   * what authorizes it, so whoever completes it (assignee or support) need
   * not own the opportunity. When it is no longer open, is already there or
   * the stage stopped being a valid target, nothing moves and the reason is
   * returned: the task is completed anyway.
   */
  async moveForTask(
    opportunityId: number,
    stageId: number,
  ): Promise<CrmTaskOpportunityMove> {
    const viewer: CrmViewer = { ...this.viewer(), can_see_all: true };
    const [current, stage] = await Promise.all([
      this.prisma.crm_opportunities.findFirst({
        where: { id: opportunityId },
        include: OPPORTUNITY_INCLUDE,
      }),
      this.prisma.crm_pipeline_stages.findFirst({
        where: { id: stageId },
        select: STAGE_SELECT,
      }),
    ]);
    const target = stage
      ? { id: stage.id, name: stage.name, kind: stage.kind }
      : null;
    const skip = (reason: CrmTaskMoveSkipReason): CrmTaskOpportunityMove => ({
      moved: false,
      reason,
      stage: target,
    });
    if (!current) return skip('opportunity_missing');
    if (current.status !== 'open') return skip('opportunity_closed');
    if (!stage || !this.isTaskTarget(stage, current.pipeline_id)) {
      return skip('stage_unavailable');
    }
    if (stage.id === current.stage_id) return skip('already_in_stage');
    await this.applyStage(viewer, current, stage, {});
    return { moved: true, reason: null, stage: target };
  }

  /** `notifyOwner: false`: the caller sends one notice for several opportunities (QUI-1482). */
  async create(dto: CreateCrmOpportunityDto, options: { notifyOwner?: boolean } = {}) {
    const viewer = this.viewer();
    if (!(await isStoreCustomer(this.prisma, dto.customer_id))) {
      throw new VendixHttpException(ErrorCodes.CRM_CUSTOMER_001);
    }
    const owner =
      dto.owner_user_id === undefined ? viewer.user_id : dto.owner_user_id;
    await this.assertOwner(viewer, owner);
    const assigneeIds = await this.assertAssignees(
      viewer,
      dto.assignee_ids ?? [],
      owner,
    );
    const productIds = await this.assertProducts(dto.product_ids ?? []);
    if (dto.quotation_id) {
      await this.assertQuotation(dto.quotation_id, dto.customer_id);
    }
    const stage = await this.resolveInitialStage(dto);
    if (stage.kind === 'lost') {
      // A new opportunity has no reason to start lost.
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_003);
    }
    const last = await this.prisma.crm_opportunities.findFirst({
      where: { stage_id: stage.id },
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    const now = new Date();
    const created = await this.prisma.crm_opportunities.create({
      data: {
        store_id: viewer.store_id,
        customer_id: dto.customer_id,
        pipeline_id: stage.pipeline_id,
        stage_id: stage.id,
        title: dto.title.trim(),
        amount: dto.amount ?? null,
        currency: dto.currency ?? null,
        owner_user_id: owner,
        quotation_id: dto.quotation_id ?? null,
        expected_close_date: dto.expected_close_date
          ? new Date(`${dto.expected_close_date}T00:00:00.000Z`)
          : null,
        status: stage.kind === 'won' ? 'won' : 'open',
        won_at: stage.kind === 'won' ? now : null,
        sort_order: last ? last.sort_order + 1 : 0,
        person_type: dto.person_type ?? null,
        probability: dto.probability ?? null,
        source: dto.source ?? (await this.customerSource(dto.customer_id)),
        stage_entered_at: now,
      },
      select: { id: true },
    });
    await this.replaceAssignees(viewer, created.id, assigneeIds);
    await this.replaceProducts(viewer, created.id, productIds);
    await this.syncCustomerStage(dto.customer_id, stage.id);
    await this.applyStageSegmentRule(dto.customer_id, stage, created.id);
    const result = await this.detail({ ...viewer, can_see_all: true }, created.id);
    await this.notifyAssigned(viewer, result, [
      options.notifyOwner === false ? null : owner,
      ...assigneeIds,
    ]);
    return result;
  }

  async update(id: number, dto: UpdateCrmOpportunityDto) {
    const viewer = this.viewer();
    const current = await this.findVisible(viewer, id);
    const data: Prisma.crm_opportunitiesUncheckedUpdateManyInput = {};

    if (dto.title !== undefined) data.title = dto.title.trim();
    if (dto.amount !== undefined) data.amount = dto.amount;
    if (dto.currency !== undefined) data.currency = dto.currency;
    if (dto.expected_close_date !== undefined) {
      data.expected_close_date = dto.expected_close_date
        ? new Date(`${dto.expected_close_date}T00:00:00.000Z`)
        : null;
    }
    if (
      dto.owner_user_id !== undefined &&
      dto.owner_user_id !== current.owner_user_id
    ) {
      this.assertMainOwner(viewer, current);
      await this.assertOwner(viewer, dto.owner_user_id);
      data.owner_user_id = dto.owner_user_id;
    }
    if (dto.quotation_id !== undefined) {
      if (dto.quotation_id !== null) {
        await this.assertQuotation(dto.quotation_id, current.customer_id);
      }
      data.quotation_id = dto.quotation_id;
    }
    if (dto.lost_reason !== undefined) {
      if (current.status !== 'lost') {
        throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_002);
      }
      data.lost_reason = dto.lost_reason.trim();
    }
    if (dto.person_type !== undefined) data.person_type = dto.person_type;
    if (dto.probability !== undefined) data.probability = dto.probability;
    if (dto.source !== undefined) data.source = dto.source;

    const newOwnerId =
      dto.owner_user_id !== undefined && dto.owner_user_id !== current.owner_user_id
        ? dto.owner_user_id
        : undefined;
    const owner: number | null =
      newOwnerId !== undefined ? newOwnerId : current.owner_user_id;
    const currentAssignees = current.assignees.map((row) => row.user.id);
    let addedAssignees: number[] = [];
    let assigneeIds: number[] | null = null;
    if (dto.assignee_ids !== undefined) {
      const wanted = [...new Set(dto.assignee_ids)].filter((userId) => userId !== owner);
      addedAssignees = wanted.filter((userId) => !currentAssignees.includes(userId));
      const removed = currentAssignees.some((userId) => !wanted.includes(userId));
      if (addedAssignees.length || removed) {
        this.assertAssigneeChange(viewer, current, currentAssignees, wanted);
        assigneeIds = await this.assertAssignees(viewer, wanted, owner, currentAssignees);
      }
    } else if (owner !== null && currentAssignees.includes(owner)) {
      // The new main owner stops being an auxiliary.
      assigneeIds = currentAssignees.filter((userId) => userId !== owner);
    }
    const productIds =
      dto.product_ids !== undefined ? await this.assertProducts(dto.product_ids) : null;

    if (Object.keys(data).length) {
      Object.assign(data, this.keepStageEntered(current));
      await this.prisma.crm_opportunities.updateMany({ where: { id }, data });
      if (data.owner_user_id !== undefined) {
        await this.auditChange(viewer, id, 'crm_opportunity_owner', {
          owner_user_id: current.owner_user_id,
        }, { owner_user_id: data.owner_user_id });
      }
    }
    if (assigneeIds) await this.replaceAssignees(viewer, id, assigneeIds);
    if (productIds) await this.replaceProducts(viewer, id, productIds);

    const result = await this.detail({ ...viewer, can_see_all: true }, id);
    const newOwner = typeof newOwnerId === 'number' ? [newOwnerId] : [];
    await this.notifyAssigned(viewer, result, [...newOwner, ...addedAssignees]);
    return result;
  }

  /**
   * Deletes an opportunity (QUI-1043 H2). Same pattern as the rest of the CRM:
   * physical delete plus an audit row with the full snapshot. Its tasks keep
   * living (`crm_tasks.opportunity_id` is SET NULL). The customer's stage
   * follows its most recently updated remaining opportunity; with none left it
   * keeps the last stage it reached.
   */
  async remove(id: number) {
    const viewer = this.viewer();
    const current = await this.findVisible(viewer, id);
    this.assertMainOwner(viewer, current);
    // The FK cascade drops the attachment rows; their S3 objects go here.
    const attachments = await this.prisma.crm_opportunity_attachments.findMany({
      where: { opportunity_id: id },
      select: { id: true, file_key: true, file_name: true },
    });
    await this.prisma.crm_opportunities.deleteMany({ where: { id } });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'DELETE',
      resource: 'crm_opportunities',
      resourceId: id,
      oldValues: { ...this.toOpportunity(current), attachments },
    });
    await this.deleteAttachmentFiles(id, attachments);
    const latest = await this.prisma.crm_opportunities.findFirst({
      where: { customer_id: current.customer_id },
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      select: { stage_id: true },
    });
    if (latest) await this.syncCustomerStage(current.customer_id, latest.stage_id);
    return { id };
  }

  async move(id: number, dto: MoveCrmOpportunityDto) {
    const viewer = this.viewer();
    const current = await this.findVisible(viewer, id);
    const stage = await this.findStage(dto.stage_id);
    if (stage.pipeline_id !== current.pipeline_id || !stage.is_active) {
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_002);
    }
    return this.applyStage(viewer, current, stage, {
      sort_order: dto.sort_order,
      lost_reason: dto.lost_reason,
    });
  }

  async win(id: number) {
    const viewer = this.viewer();
    const current = await this.findVisible(viewer, id);
    const stage = await this.closingStage(current.pipeline_id, 'won');
    return this.applyStage(viewer, current, stage, {});
  }

  async lose(id: number, lostReason: string) {
    const viewer = this.viewer();
    const current = await this.findVisible(viewer, id);
    const stage = await this.closingStage(current.pipeline_id, 'lost');
    return this.applyStage(viewer, current, stage, { lost_reason: lostReason });
  }

  /**
   * A linked quotation was accepted or converted (PLAN-CRM §2.5): every open
   * opportunity of the store that links it moves to its pipeline's won stage.
   * Event-driven, never an SQL trigger. Returns how many were won.
   */
  async winByQuotation(
    storeId: number,
    quotationId: number,
    orderId: number | null,
  ): Promise<number> {
    const rows = await this.prisma.crm_opportunities.findMany({
      where: { store_id: storeId, quotation_id: quotationId, status: 'open' },
      select: { id: true, pipeline_id: true, customer_id: true },
    });
    let won = 0;
    const now = new Date();
    for (const row of rows) {
      const stage = await this.prisma.crm_pipeline_stages.findFirst({
        where: { pipeline_id: row.pipeline_id, kind: 'won', is_active: true },
        orderBy: { sort_order: 'asc' },
        select: { id: true },
      });
      if (!stage) {
        this.logger.warn(
          `Opportunity ${row.id}: pipeline ${row.pipeline_id} has no won stage`,
        );
        continue;
      }
      const updated = await this.prisma.crm_opportunities.updateMany({
        where: { id: row.id, status: 'open' },
        data: {
          stage_id: stage.id,
          status: 'won',
          won_at: now,
          lost_at: null,
          lost_reason: null,
          stage_entered_at: now,
          probability: null,
          ...(orderId ? { order_id: orderId } : {}),
        },
      });
      if (updated.count) {
        // Event-driven: the store comes from the event, not the request.
        await this.prisma.withoutScope().store_users.updateMany({
          where: { store_id: storeId, user_id: row.customer_id },
          data: { crm_stage_id: stage.id },
        });
      }
      won += updated.count;
    }
    return won;
  }

  private viewer(): CrmViewer {
    return resolveCrmViewer(ErrorCodes.CRM_OPPORTUNITY_001);
  }

  private isTaskTarget(stage: StageRow, pipelineId: number): boolean {
    return (
      stage.pipeline_id === pipelineId && stage.is_active && stage.kind !== 'lost'
    );
  }

  private assertCanConfigure(viewer: CrmViewer): void {
    if (!viewer.can_see_all) {
      throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_007);
    }
  }

  /** Manager order (QUI-1220): `sort_order`, then creation. */
  private readPipelines() {
    return this.prisma.crm_pipelines.findMany({
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        is_default: true,
        sort_order: true,
        is_archived: true,
        lost_reasons: true,
        stages: { select: STAGE_SELECT, orderBy: [{ sort_order: 'asc' }, { id: 'asc' }] },
      },
    });
  }

  /** The viewer's pinned pipeline in this store, if any. */
  private async pinnedPipelineId(viewer: CrmViewer): Promise<number | null> {
    const pref = await this.prisma.crm_pipeline_user_prefs.findFirst({
      where: { user_id: viewer.user_id },
      select: { pipeline_id: true },
    });
    return pref?.pipeline_id ?? null;
  }

  /** Stored lost reasons: only non-empty strings. */
  lostReasons(value: Prisma.JsonValue | null | undefined): string[] {
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && !!item.trim())
      : [];
  }

  private dateOnly(value: string): Date {
    return new Date(`${value}T00:00:00.000Z`);
  }

  /** The customer's CRM origin when it is an opportunity origin; else manual. */
  private async customerSource(customerId: number): Promise<string> {
    const row = await this.prisma.store_users.findFirst({
      where: { user_id: customerId },
      select: { crm_source: true },
    });
    const source = row?.crm_source ?? null;
    return source && (CRM_OPPORTUNITY_SOURCES as readonly string[]).includes(source)
      ? source
      : 'manual';
  }

  /**
   * Auxiliary owners: deduplicated, without the main owner, active staff
   * with pipeline read. Without see-all a seller can only keep the ones
   * already there (`keep`) or add themselves.
   */
  private async assertAssignees(
    viewer: CrmViewer,
    ids: number[],
    owner: number | null,
    keep: number[] = [],
  ): Promise<number[]> {
    const wanted = [...new Set(ids)].filter((userId) => userId !== owner);
    for (const userId of wanted) {
      if (keep.includes(userId) || userId === viewer.user_id) continue;
      if (!viewer.can_see_all) {
        throw new VendixHttpException(ErrorCodes.CRM_ASSIGN_001);
      }
      if (
        !(await isActiveStoreStaff(this.prisma, userId, CRM_PIPELINE_READ_PERMISSION))
      ) {
        throw new VendixHttpException(ErrorCodes.CRM_STAFF_001);
      }
    }
    return wanted;
  }

  /** Products of interest must be of this store. */
  private async assertProducts(ids: number[]): Promise<number[]> {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return wanted;
    const found = await this.prisma.products.count({
      where: { id: { in: wanted } },
    });
    if (found !== wanted.length) {
      throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_003);
    }
    return wanted;
  }

  private async replaceAssignees(viewer: CrmViewer, opportunityId: number, ids: number[]) {
    await this.prisma.crm_opportunity_assignees.deleteMany({
      where: { opportunity_id: opportunityId, user_id: { notIn: ids } },
    });
    if (ids.length) {
      await this.prisma.crm_opportunity_assignees.createMany({
        data: ids.map((user_id) => ({
          store_id: viewer.store_id,
          opportunity_id: opportunityId,
          user_id,
        })),
        skipDuplicates: true,
      });
    }
  }

  private async replaceProducts(viewer: CrmViewer, opportunityId: number, ids: number[]) {
    await this.prisma.crm_opportunity_products.deleteMany({
      where: { opportunity_id: opportunityId, product_id: { notIn: ids } },
    });
    if (ids.length) {
      await this.prisma.crm_opportunity_products.createMany({
        data: ids.map((product_id) => ({
          store_id: viewer.store_id,
          opportunity_id: opportunityId,
          product_id,
        })),
        skipDuplicates: true,
      });
    }
  }

  /**
   * Pending tasks (of the opportunity, or of its customer without an
   * opportunity), the next one by due date, and the last activity: the
   * latest of the opportunity's own update and its tasks' updates.
   * Tasks of the opportunity are shown to whoever sees the opportunity; the
   * customer's loose tasks follow the task visibility of the viewer, so a
   * seller never reads another seller's task through a card.
   */
  private async activityOf(
    viewer: CrmViewer,
    rows: { id: number; customer_id: number; updated_at: Date }[],
  ): Promise<Map<number, CardActivity>> {
    const result = new Map<number, CardActivity>();
    if (!rows.length) return result;
    const ids = rows.map((row) => row.id);
    const customerIds = [...new Set(rows.map((row) => row.customer_id))];
    const [pending, latest] = await Promise.all([
      this.prisma.crm_tasks.findMany({
        where: {
          status: 'pending',
          OR: [
            { opportunity_id: { in: ids } },
            {
              AND: [
                { opportunity_id: null, customer_id: { in: customerIds } },
                crmTaskVisibility(viewer),
              ],
            },
          ],
        },
        select: { id: true, title: true, due_at: true, opportunity_id: true, customer_id: true },
        orderBy: [{ due_at: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        take: BOARD_TASKS_LIMIT,
      }),
      this.prisma.crm_tasks.findMany({
        where: { opportunity_id: { in: ids } },
        select: { opportunity_id: true, updated_at: true },
        orderBy: [{ updated_at: 'desc' }],
        distinct: ['opportunity_id'],
      }),
    ]);
    const lastTask = new Map<number, Date>();
    for (const row of latest) {
      if (row.opportunity_id !== null) lastTask.set(row.opportunity_id, row.updated_at);
    }
    for (const row of rows) {
      const tasks = pending.filter(
        (task) =>
          task.opportunity_id === row.id ||
          (task.opportunity_id === null && task.customer_id === row.customer_id),
      );
      const taskAt = lastTask.get(row.id);
      result.set(row.id, {
        pending_tasks: tasks.length,
        next_task: tasks[0]
          ? { id: tasks[0].id, title: tasks[0].title, due_at: tasks[0].due_at }
          : null,
        last_activity_at:
          taskAt && taskAt > row.updated_at ? taskAt : row.updated_at,
      });
    }
    return result;
  }

  /**
   * Tells each new main owner or auxiliary (never the actor) that the
   * opportunity is now theirs. Never throws: the dispatcher logs.
   */
  private async notifyAssigned(
    viewer: CrmViewer,
    opportunity: { id: number; title: string; customer: { first_name: string | null; last_name: string | null } | null },
    userIds: (number | null)[],
  ): Promise<void> {
    const targets = [
      ...new Set(userIds.filter((id): id is number => !!id && id !== viewer.user_id)),
    ];
    if (!targets.length) return;
    const customer = [opportunity.customer?.first_name, opportunity.customer?.last_name]
      .filter(Boolean)
      .join(' ');
    try {
      await this.dispatcher.notify({
        store_id: viewer.store_id,
        user_ids: targets,
        type: CRM_OPPORTUNITY_ASSIGNED_NOTIFICATION,
        title: 'Nueva oportunidad a tu cargo',
        body: customer ? `${opportunity.title} · ${customer}` : opportunity.title,
        data: {
          kind: 'crm_opportunity',
          opportunity_id: opportunity.id,
          url: CRM_PIPELINE_ROUTE,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Opportunity ${opportunity.id}: assignment notice failed: ${(error as Error).message}`,
      );
    }
  }

  private async findStage(stageId: number): Promise<StageRow> {
    const stage = await this.prisma.crm_pipeline_stages.findFirst({
      where: { id: stageId },
      select: STAGE_SELECT,
    });
    if (!stage) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    return stage;
  }

  private async closingStage(
    pipelineId: number,
    kind: 'won' | 'lost',
  ): Promise<StageRow> {
    const stage = await this.prisma.crm_pipeline_stages.findFirst({
      where: { pipeline_id: pipelineId, kind, is_active: true },
      orderBy: { sort_order: 'asc' },
      select: STAGE_SELECT,
    });
    if (!stage) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_004);
    return stage;
  }

  private async resolveInitialStage(
    dto: CreateCrmOpportunityDto,
  ): Promise<StageRow> {
    if (dto.stage_id) {
      const stage = await this.findStage(dto.stage_id);
      if (
        !stage.is_active ||
        (dto.pipeline_id && stage.pipeline_id !== dto.pipeline_id)
      ) {
        throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_002);
      }
      return stage;
    }
    const pipelines = await this.listPipelines();
    const pipeline = dto.pipeline_id
      ? pipelines.find((row) => row.id === dto.pipeline_id)
      : (pipelines.find((row) => row.is_default) ?? pipelines[0]);
    const stage = pipeline?.stages.find(
      (row) => row.is_active && row.kind === 'open',
    );
    if (!stage) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_001);
    return stage;
  }

  private async applyStage(
    viewer: CrmViewer,
    current: OpportunityRow,
    stage: StageRow,
    options: { sort_order?: number; lost_reason?: string },
  ) {
    const now = new Date();
    const data: Prisma.crm_opportunitiesUncheckedUpdateManyInput = {
      stage_id: stage.id,
    };
    if (stage.id !== current.stage_id) {
      // QUI-1220: days in stage restart and the probability follows the new stage.
      data.stage_entered_at = now;
      data.probability = null;
    }
    if (options.sort_order !== undefined) {
      data.sort_order = options.sort_order;
    } else if (stage.id !== current.stage_id) {
      const last = await this.prisma.crm_opportunities.findFirst({
        where: { stage_id: stage.id },
        orderBy: { sort_order: 'desc' },
        select: { sort_order: true },
      });
      data.sort_order = last ? last.sort_order + 1 : 0;
    }

    if (stage.kind === 'won') {
      data.status = 'won';
      data.won_at = current.status === 'won' ? current.won_at : now;
      data.lost_at = null;
      data.lost_reason = null;
    } else if (stage.kind === 'lost') {
      const reason = options.lost_reason?.trim() || current.lost_reason;
      if (!reason) throw new VendixHttpException(ErrorCodes.CRM_PIPELINE_003);
      data.status = 'lost';
      data.lost_at = current.status === 'lost' ? current.lost_at : now;
      data.lost_reason = reason;
      data.won_at = null;
    } else {
      data.status = 'open';
      data.won_at = null;
      data.lost_at = null;
      data.lost_reason = null;
    }

    await this.prisma.crm_opportunities.updateMany({
      where: { id: current.id },
      data,
    });
    await this.syncCustomerStage(current.customer_id, stage.id);
    if (stage.id !== current.stage_id) {
      await this.applyStageSegmentRule(current.customer_id, stage, current.id);
    }
    if (data.status !== current.status) {
      await this.auditChange(
        viewer,
        current.id,
        'crm_opportunity_status',
        { status: current.status, stage_id: current.stage_id },
        { status: data.status, stage_id: stage.id, lost_reason: data.lost_reason },
      );
    }
    return this.detail(viewer, current.id);
  }

  /**
   * QUI-1135: entering a stage applies its optional segment rule. Off when
   * the stage has none; never blocks or undoes the stage change.
   */
  private async applyStageSegmentRule(
    customerId: number,
    stage: StageRow,
    opportunityId: number,
  ) {
    if (!stage.on_enter_add_segment_id && !stage.on_enter_remove_segment_id) {
      return;
    }
    await this.segmentMembers.applyStageRule(customerId, stage, opportunityId);
  }

  /** The segments a stage rule points to must exist in this store. */
  private async assertRuleSegments(dto: UpdateCrmStageDto) {
    const ids = [dto.on_enter_add_segment_id, dto.on_enter_remove_segment_id]
      .filter((id): id is number => typeof id === 'number');
    if (!ids.length) return;
    const found = await this.prisma.crm_segments.count({
      where: { id: { in: [...new Set(ids)] } },
    });
    if (found !== new Set(ids).size) {
      throw new VendixHttpException(ErrorCodes.CRM_SEGMENT_002);
    }
  }

  /**
   * The customer follows the stage of its last placed opportunity, so the
   * profile and the segment rule `stage` read the same place as the board.
   */
  private async syncCustomerStage(customerId: number, stageId: number) {
    await this.prisma.store_users.updateMany({
      where: { user_id: customerId },
      data: { crm_stage_id: stageId },
    });
  }

  private async findVisible(
    viewer: CrmViewer,
    id: number,
  ): Promise<OpportunityRow> {
    const row = await this.prisma.crm_opportunities.findFirst({
      where: { AND: [{ id }, opportunityVisibility(viewer)] },
      include: OPPORTUNITY_INCLUDE,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_001);
    return row;
  }

  /**
   * Rows from before QUI-1220 have no `stage_entered_at` and count their days
   * in stage from `updated_at`. Any write bumps `updated_at`, so it first pins
   * that date: editing or attaching never restarts the stale counter.
   */
  keepStageEntered(row: {
    stage_entered_at: Date | null;
    updated_at: Date | null;
  }): { stage_entered_at?: Date } {
    return !row.stage_entered_at && row.updated_at
      ? { stage_entered_at: row.updated_at }
      : {};
  }

  /** Activity on the card ("última actividad") that keeps its days in stage. */
  async touch(id: number): Promise<void> {
    const row = await this.prisma.crm_opportunities.findFirst({
      where: { id },
      select: { stage_entered_at: true, updated_at: true },
    });
    if (!row) return;
    await this.prisma.crm_opportunities.updateMany({
      where: { id },
      data: { updated_at: new Date(), ...this.keepStageEntered(row) },
    });
  }

  /** Best effort: a failed S3 delete is logged, never undoes the delete. */
  private async deleteAttachmentFiles(
    opportunityId: number,
    attachments: { id: number; file_key: string }[],
  ): Promise<void> {
    for (const attachment of attachments) {
      try {
        await this.s3.deleteFile(attachment.file_key);
      } catch (error) {
        this.logger.warn(
          `Opportunity ${opportunityId} attachment ${attachment.id}: S3 delete failed: ${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * Ownership is the main owner's (QUI-1220): an auxiliary owner sees and
   * works the opportunity but cannot reassign it nor delete it. See-all may.
   */
  private assertMainOwner(viewer: CrmViewer, current: OpportunityRow): void {
    if (viewer.can_see_all || current.owner_user_id === viewer.user_id) return;
    throw new VendixHttpException(ErrorCodes.CRM_ASSIGN_001);
  }

  /**
   * An auxiliary owner may only leave the opportunity (remove themselves);
   * removing others is the main owner's or see-all's call. Adding teammates
   * is narrower still: without see-all only the viewer themselves may be
   * added ({@link assertAssignees}), the same rule as the main owner.
   */
  private assertAssigneeChange(
    viewer: CrmViewer,
    current: OpportunityRow,
    currentAssignees: number[],
    wanted: number[],
  ): void {
    if (viewer.can_see_all || current.owner_user_id === viewer.user_id) return;
    const leavingOnly =
      wanted.every((userId) => currentAssignees.includes(userId)) &&
      currentAssignees.every(
        (userId) => wanted.includes(userId) || userId === viewer.user_id,
      );
    if (!leavingOnly) throw new VendixHttpException(ErrorCodes.CRM_ASSIGN_001);
  }

  /** Without see-all an opportunity can only be owned by its creator. */
  private async assertOwner(viewer: CrmViewer, ownerId: number | null) {
    if (ownerId === viewer.user_id) return;
    if (!viewer.can_see_all) {
      throw new VendixHttpException(ErrorCodes.CRM_ASSIGN_001);
    }
    if (
      ownerId !== null &&
      !(await isActiveStoreStaff(
        this.prisma,
        ownerId,
        CRM_PIPELINE_READ_PERMISSION,
      ))
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_STAFF_001);
    }
  }

  /** The quotation is of this store and of the same customer (or none). */
  private async assertQuotation(quotationId: number, customerId: number) {
    const quotation = await this.prisma.quotations.findFirst({
      where: { id: quotationId },
      select: { customer_id: true },
    });
    if (
      !quotation ||
      (quotation.customer_id !== null && quotation.customer_id !== customerId)
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_002);
    }
  }

  private auditChange(
    viewer: CrmViewer,
    id: number,
    reason: string,
    oldValues: Record<string, unknown>,
    newValues: Record<string, unknown>,
  ) {
    return this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'UPDATE',
      resource: 'crm_opportunities',
      resourceId: id,
      oldValues,
      newValues,
      metadata: { reason },
    });
  }

  private mapStageUnique(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return new VendixHttpException(ErrorCodes.CRM_PIPELINE_005);
    }
    return error;
  }

  private toOpportunity(
    row: OpportunityRow,
    activity?: CardActivity,
    now: Date = new Date(),
  ) {
    const probability = row.probability ?? row.stage?.probability ?? null;
    const enteredAt = row.stage_entered_at ?? row.updated_at;
    const daysInStage = Math.max(
      0,
      Math.floor((now.getTime() - enteredAt.getTime()) / DAY_MS),
    );
    const staleAfter = row.stage?.stale_after_days ?? null;
    const amount = Number(row.amount ?? 0);
    const { customer } = row;
    return {
      id: row.id,
      title: row.title,
      amount: row.amount?.toString() ?? null,
      currency: row.currency,
      status: row.status,
      probability,
      /** Own probability (null = follows the stage). */
      own_probability: row.probability,
      weighted_amount: probability !== null ? (amount * probability) / 100 : 0,
      person_type:
        row.person_type ??
        (customer?.person_type === 'JURIDICA'
          ? 'juridica'
          : customer?.person_type === 'NATURAL'
            ? 'natural'
            : null),
      source: row.source,
      stage_entered_at: enteredAt,
      days_in_stage: daysInStage,
      is_stale:
        row.status === 'open' && staleAfter !== null && daysInStage >= staleAfter,
      assignees: row.assignees.map((item) => item.user),
      products: row.products.map((item) => item.product),
      attachments_count: row._count.attachments,
      pending_tasks: activity?.pending_tasks ?? 0,
      next_task: activity?.next_task ?? null,
      last_activity_at: activity?.last_activity_at ?? row.updated_at,
      pipeline_id: row.pipeline_id,
      stage_id: row.stage_id,
      stage: row.stage,
      customer: customer
        ? { id: customer.id, first_name: customer.first_name, last_name: customer.last_name }
        : null,
      owner: row.owner,
      quotation: row.quotation,
      order_id: row.order_id,
      expected_close_date: row.expected_close_date
        ? row.expected_close_date.toISOString().slice(0, 10)
        : null,
      won_at: row.won_at,
      lost_at: row.lost_at,
      lost_reason: row.lost_reason,
      sort_order: row.sort_order,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }
}
