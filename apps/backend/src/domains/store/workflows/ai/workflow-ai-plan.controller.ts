import { Controller, Get, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { WorkflowAiPlanService } from './workflow-ai-plan.service';

/**
 * QUI-1094: plan switch the flow editor needs (AI nodes and Vex in the
 * editor share it) plus the paywall offer.
 */
@Controller('store/workflows/ai-plan')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('flows')
export class WorkflowAiPlanController {
  constructor(
    private readonly plan: WorkflowAiPlanService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:workflows:read')
  async get() {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
    return this.responseService.success(await this.plan.capabilities(storeId));
  }
}
