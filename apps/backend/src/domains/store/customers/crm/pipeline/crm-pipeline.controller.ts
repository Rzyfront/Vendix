import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import {
  CRM_PIPELINE_MANAGE_PERMISSION,
  CRM_PIPELINE_READ_PERMISSION,
  CrmPipelineService,
} from './crm-pipeline.service';
import { CrmStageTemplatesService } from './crm-stage-templates.service';
import { CrmPipelineConfigService } from './crm-pipeline-config.service';
import {
  CRM_OPPORTUNITY_ATTACHMENT_MAX_BYTES,
  CrmOpportunityAttachmentsService,
} from './crm-opportunity-attachments.service';
import {
  ApplyCrmStageTemplateDto,
  DuplicateCrmPipelineDto,
  PinCrmPipelineDto,
  ReorderCrmDto,
  UpdateCrmPipelineDto,
  CreateCrmOpportunityDto,
  CreateCrmPipelineDto,
  CreateCrmStageDto,
  CreateCrmStageTemplateDto,
  CrmOpportunitiesQueryDto,
  LoseCrmOpportunityDto,
  MoveCrmOpportunityDto,
  OpenCrmOpportunitiesQueryDto,
  UpdateCrmOpportunityDto,
  UpdateCrmStageDto,
  UpdateCrmStageTemplateDto,
} from './dto/crm-pipeline.dto';

/**
 * Sales pipeline (PLAN-CRM §4.6).
 *
 *   GET   /store/customers/crm/pipelines
 *   POST  /store/customers/crm/pipelines                 {name, template_id}, see-all only
 *   POST  /store/customers/crm/pipelines/:id/apply-template {template_id}, see-all only
 *   POST  /store/customers/crm/pipelines/:id/stages      see-all only
 *   PATCH /store/customers/crm/stages/:id                see-all only, no delete
 *   GET   /store/customers/crm/opportunities             board grouped by stage
 *   GET   /store/customers/crm/opportunities/open        ?customer_id, for the task form
 *   GET   /store/customers/crm/opportunities/:id
 *   POST  /store/customers/crm/opportunities
 *   PATCH /store/customers/crm/opportunities/:id
 *   POST  /store/customers/crm/opportunities/:id/move    {stage_id, sort_order?, lost_reason?}
 *   POST  /store/customers/crm/opportunities/:id/win
 *   POST  /store/customers/crm/opportunities/:id/lose    {lost_reason}
 *   DELETE /store/customers/crm/opportunities/:id        audited
 *   GET    /store/customers/crm/stage-templates          seeds "Embudo estándar"
 *   POST   /store/customers/crm/stage-templates          see-all only
 *   PATCH  /store/customers/crm/stage-templates/:id      see-all only
 *   DELETE /store/customers/crm/stage-templates/:id      see-all only
 * QUI-1220 (pipeline manager, pin, attachments):
 *   GET    /store/customers/crm/pipelines/manage         archived included, open counts
 *   POST   /store/customers/crm/pipelines/reorder        {ids}, see-all only
 *   PUT    /store/customers/crm/pipelines/pin            {pipeline_id|null}, personal
 *   PATCH  /store/customers/crm/pipelines/:id            {name, lost_reasons, is_default, is_archived}
 *   POST   /store/customers/crm/pipelines/:id/duplicate  {name}
 *   POST   /store/customers/crm/pipelines/:id/stages/reorder {ids}
 *   GET    /store/customers/crm/opportunities/:id/attachments
 *   POST   /store/customers/crm/opportunities/:id/attachments   multipart `file`
 *   DELETE /store/customers/crm/opportunities/:id/attachments/:attachmentId
 */
@Controller('store/customers/crm')
@UseGuards(PermissionsGuard)
export class CrmPipelineController {
  constructor(
    private readonly service: CrmPipelineService,
    private readonly templates: CrmStageTemplatesService,
    private readonly response: ResponseService,
    private readonly config: CrmPipelineConfigService,
    private readonly attachments: CrmOpportunityAttachmentsService,
  ) {}

  @Get('pipelines/manage')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async managePipelines() {
    return this.response.success(await this.config.list());
  }

  @Post('pipelines/reorder')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async reorderPipelines(@Body() dto: ReorderCrmDto) {
    return this.response.success(await this.config.reorder(dto.ids), 'Orden guardado');
  }

  @Put('pipelines/pin')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async pinPipeline(@Body() dto: PinCrmPipelineDto) {
    return this.response.success(
      await this.config.pin(dto.pipeline_id),
      dto.pipeline_id ? 'Pipeline fijado' : 'Pipeline sin fijar',
    );
  }

  @Patch('pipelines/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async updatePipeline(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmPipelineDto,
  ) {
    return this.response.success(await this.config.update(id, dto), 'Pipeline actualizado');
  }

  @Post('pipelines/:id/duplicate')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async duplicatePipeline(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DuplicateCrmPipelineDto,
  ) {
    return this.response.success(await this.config.duplicate(id, dto), 'Pipeline duplicado');
  }

  @Post('pipelines/:id/stages/reorder')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async reorderStages(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReorderCrmDto,
  ) {
    return this.response.success(
      await this.config.reorderStages(id, dto.ids),
      'Orden de etapas guardado',
    );
  }

  @Get('opportunities/:id/attachments')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async listAttachments(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.attachments.list(id));
  }

  @Post('opportunities/:id/attachments')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: CRM_OPPORTUNITY_ATTACHMENT_MAX_BYTES } }),
  )
  async uploadAttachment(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.response.success(await this.attachments.upload(id, file), 'Archivo adjuntado');
  }

  @Delete('opportunities/:id/attachments/:attachmentId')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async removeAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
  ) {
    return this.response.success(
      await this.attachments.remove(id, attachmentId),
      'Adjunto eliminado',
    );
  }

  @Get('pipelines')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async pipelines() {
    return this.response.success(await this.service.listPipelines());
  }

  @Post('pipelines')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async createPipeline(@Body() dto: CreateCrmPipelineDto) {
    return this.response.success(
      await this.templates.createPipeline(dto),
      'Pipeline creado',
    );
  }

  @Post('pipelines/:id/apply-template')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async applyTemplate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApplyCrmStageTemplateDto,
  ) {
    return this.response.success(
      await this.templates.applyTemplate(id, dto.template_id),
      'Plantilla aplicada',
    );
  }

  @Get('stage-templates')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async stageTemplates() {
    return this.response.success(await this.templates.list());
  }

  @Post('stage-templates')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async createStageTemplate(@Body() dto: CreateCrmStageTemplateDto) {
    return this.response.success(
      await this.templates.create(dto),
      'Plantilla creada',
    );
  }

  @Patch('stage-templates/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async updateStageTemplate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmStageTemplateDto,
  ) {
    return this.response.success(
      await this.templates.update(id, dto),
      'Plantilla actualizada',
    );
  }

  @Delete('stage-templates/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async removeStageTemplate(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.templates.remove(id),
      'Plantilla eliminada',
    );
  }

  @Post('pipelines/:id/stages')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async createStage(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCrmStageDto,
  ) {
    return this.response.success(
      await this.service.createStage(id, dto),
      'Etapa creada',
    );
  }

  @Patch('stages/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async updateStage(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmStageDto,
  ) {
    return this.response.success(
      await this.service.updateStage(id, dto),
      'Etapa actualizada',
    );
  }

  @Get('opportunities')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async board(@Query() query: CrmOpportunitiesQueryDto) {
    return this.response.success(await this.service.board(query));
  }

  /** Declared before `opportunities/:id`, which would swallow `open`. */
  @Get('opportunities/open')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async openForCustomer(@Query() query: OpenCrmOpportunitiesQueryDto) {
    return this.response.success(await this.service.openForCustomer(query));
  }

  @Get('opportunities/:id')
  @Permissions(CRM_PIPELINE_READ_PERMISSION)
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.findOne(id));
  }

  @Post('opportunities')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async create(@Body() dto: CreateCrmOpportunityDto) {
    return this.response.success(
      await this.service.create(dto),
      'Oportunidad creada',
    );
  }

  @Patch('opportunities/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmOpportunityDto,
  ) {
    return this.response.success(
      await this.service.update(id, dto),
      'Oportunidad actualizada',
    );
  }

  @Delete('opportunities/:id')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.remove(id),
      'Oportunidad eliminada',
    );
  }

  @Post('opportunities/:id/move')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async move(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MoveCrmOpportunityDto,
  ) {
    return this.response.success(await this.service.move(id, dto));
  }

  @Post('opportunities/:id/win')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async win(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.win(id),
      'Oportunidad ganada',
    );
  }

  @Post('opportunities/:id/lose')
  @Permissions(CRM_PIPELINE_MANAGE_PERMISSION)
  async lose(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LoseCrmOpportunityDto,
  ) {
    return this.response.success(
      await this.service.lose(id, dto.lost_reason),
      'Oportunidad perdida',
    );
  }
}
