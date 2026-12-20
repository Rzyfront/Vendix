import { Injectable } from '@nestjs/common';
import { CustomerCrmService } from '../../../customers/crm/profile/customer-crm.service';
import {
  CreateCrmCustomerNoteDto,
  UpdateCustomerCrmProfileDto,
} from '../../../customers/crm/profile/dto/customer-crm.dto';
import { CrmPipelineService } from '../../../customers/crm/pipeline/crm-pipeline.service';
import {
  CreateCrmOpportunityDto,
  MoveCrmOpportunityDto,
} from '../../../customers/crm/pipeline/dto/crm-pipeline.dto';
import { CrmSegmentMembersService } from '../../../customers/crm/segments/crm-segment-members.service';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionResult,
  actionInputs,
  must,
  returnedId,
  validated,
} from './workflow-action.types';

/**
 * QUI-1225 (F3): CRM actions as nodes and AI tools. Each one runs through the
 * same domain service as the CRM screens, as the publisher of the flow (the
 * services read the viewer, `can_see_all` and the staff rules from that
 * context, so the publisher's real permissions decide).
 */
@Injectable()
export class WorkflowCrmActions implements WorkflowActionGroup {
  constructor(
    private readonly profile: CustomerCrmService,
    private readonly pipeline: CrmPipelineService,
    private readonly segmentMembers: CrmSegmentMembersService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.customer.add_note': (ctx) => this.addNote(ctx),
    'vendix.customer.assign_owner': (ctx) => this.assignOwner(ctx),
    'vendix.crm_opportunity.create': (ctx) => this.createOpportunity(ctx),
    'vendix.crm_opportunity.move': (ctx) => this.moveOpportunity(ctx),
    'vendix.segment.add_member': (ctx) => this.addSegmentMember(ctx),
  };

  /** Note or logged activity on the customer's timeline. `record_id` is the note. */
  private async addNote(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.customer.add_note', ctx.map);
    const customerId = must(input.id('customer_id'), 'customer_id');
    const body = must(input.text('body', 5000), 'body');
    const kind = input.enum<string>('kind');
    const dto = validated(CreateCrmCustomerNoteDto, { body, ...(kind && { kind }) });
    const note = await ctx.asPublisher(() => this.profile.createNote(customerId, dto));
    return { record_id: returnedId(note, 'CRM service') };
  }

  /**
   * Sets who attends the customer. The service requires the publisher to see
   * the whole CRM (`can_see_all`) and the new owner to be active staff; its
   * domain error is the node's failure message. `record_id` is the customer.
   */
  private async assignOwner(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.customer.assign_owner', ctx.map);
    const customerId = must(input.id('customer_id'), 'customer_id');
    const ownerUserId = must(input.id('owner_user_id'), 'owner_user_id');
    const dto = validated(UpdateCustomerCrmProfileDto, { owner_user_id: ownerUserId });
    await ctx.asPublisher(() => this.profile.updateProfile(customerId, dto));
    return { record_id: customerId };
  }

  /** Opportunity in the funnel (defaults: store pipeline, first stage, publisher as owner). */
  private async createOpportunity(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.crm_opportunity.create', ctx.map);
    const customerId = must(input.id('customer_id'), 'customer_id');
    const title = must(input.text('title', 160), 'title');
    const amount = input.money('amount');
    const pipelineId = input.id('pipeline_id');
    const stageId = input.id('stage_id');
    const ownerUserId = input.id('owner_user_id');
    const expectedCloseDate = input.date('expected_close_date');
    const dto = validated(CreateCrmOpportunityDto, {
      customer_id: customerId,
      title,
      ...(amount !== undefined && { amount }),
      ...(pipelineId !== undefined && { pipeline_id: pipelineId }),
      ...(stageId !== undefined && { stage_id: stageId }),
      ...(ownerUserId !== undefined && { owner_user_id: ownerUserId }),
      ...(expectedCloseDate && { expected_close_date: expectedCloseDate }),
    });
    const created = await ctx.asPublisher(() => this.pipeline.create(dto));
    return { record_id: returnedId(created, 'CRM pipeline service') };
  }

  /** Moves an opportunity to another stage of its pipeline. `record_id` is the opportunity. */
  private async moveOpportunity(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.crm_opportunity.move', ctx.map);
    const opportunityId = must(input.id('opportunity_id'), 'opportunity_id');
    const stageId = must(input.id('stage_id'), 'stage_id');
    const lostReason = input.text('lost_reason', 160);
    const dto = validated(MoveCrmOpportunityDto, {
      stage_id: stageId,
      ...(lostReason && { lost_reason: lostReason }),
    });
    await ctx.asPublisher(() => this.pipeline.move(opportunityId, dto));
    return { record_id: opportunityId };
  }

  /**
   * Adds the customer to the segment by hand (adding twice is a no-op, as in
   * the screen). The service returns no id: `record_id` is the customer.
   */
  private async addSegmentMember(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.segment.add_member', ctx.map);
    const segmentId = must(input.id('segment_id'), 'segment_id');
    const customerId = must(input.id('customer_id'), 'customer_id');
    await ctx.asPublisher(() => this.segmentMembers.add(customerId, segmentId));
    return { record_id: customerId };
  }
}
