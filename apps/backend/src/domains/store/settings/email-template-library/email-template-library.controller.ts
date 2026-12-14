import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { EmailTemplateLibraryService } from './email-template-library.service';
import {
  CreateEmailTemplateDto,
  PreviewEmailTemplateDto,
  QueryEmailTemplatesDto,
  TestSendEmailTemplateDto,
  UpdateEmailTemplateDto,
} from './email-template-library.dto';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import { TemplateSaveQueryDto, templateSaveOptions } from '../../templates/core/template-save-query.dto';

/**
 * QUI-1131 · Marketing → Plantillas de correo. Reusable templates of the
 * store, stored in `email_templates` with `kind = 'library'` (the automatic
 * email overrides keep living under `store/email-templates`).
 */
@Controller('store/email-template-library')
@UseGuards(PermissionsGuard)
export class EmailTemplateLibraryController {
  constructor(
    private readonly library: EmailTemplateLibraryService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('variables')
  @Permissions('store:email_templates:read', 'store:email_templates:write', TEMPLATES_PERMISSIONS.READ, TEMPLATES_PERMISSIONS.MANAGE)
  getVariables() {
    return this.responseService.success(this.library.getVariableCatalog());
  }

  @Post('preview')
  @Permissions('store:email_templates:read', 'store:email_templates:write', TEMPLATES_PERMISSIONS.READ, TEMPLATES_PERMISSIONS.MANAGE)
  async preview(@Body() dto: PreviewEmailTemplateDto) {
    return this.responseService.success(await this.library.preview(dto));
  }

  /**
   * The saved template rendered with sample data (card thumbnail and quick
   * preview). Also «Correo» of the customer profile (QUI-1219), with the
   * permission that sends it (`crm_inbox:manage`); read-only, no customer data.
   */
  @Post(':id/preview')
  @Permissions('store:email_templates:read', 'store:email_templates:write', TEMPLATES_PERMISSIONS.READ, TEMPLATES_PERMISSIONS.MANAGE, 'store:crm_inbox:manage')
  async previewSaved(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.library.previewSaved(id));
  }

  /** Also the template picker of «Correo» in the customer profile (QUI-1219). */
  @Get()
  @Permissions('store:email_templates:read', 'store:email_templates:write', TEMPLATES_PERMISSIONS.READ, TEMPLATES_PERMISSIONS.MANAGE, 'store:crm_inbox:manage')
  async findAll(@Query() query: QueryEmailTemplatesDto) {
    return this.responseService.success(await this.library.findAll(query));
  }

  @Get(':id')
  @Permissions('store:email_templates:read', 'store:email_templates:write', TEMPLATES_PERMISSIONS.READ, TEMPLATES_PERMISSIONS.MANAGE)
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.library.findOne(id));
  }

  @Post()
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  async create(@Body() dto: CreateEmailTemplateDto) {
    return this.responseService.success(
      await this.library.create(dto),
      'Plantilla creada',
    );
  }

  @Patch(':id')
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateEmailTemplateDto,
    @Query() query: TemplateSaveQueryDto = {},
  ) {
    return this.responseService.success(
      await this.library.update(id, dto, templateSaveOptions(query)),
      'Plantilla guardada',
    );
  }

  @Post(':id/test-send')
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  async testSend(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TestSendEmailTemplateDto,
  ) {
    const draft =
      dto.body_html !== undefined && dto.subject !== undefined
        ? { subject: dto.subject, body_html: dto.body_html, preheader: dto.preheader }
        : undefined;
    const result = await this.library.testSend(id, dto.customer_id, dto.order_id, draft);
    return this.responseService.success(
      result,
      `Te enviamos la prueba a ${result.sent_to}`,
    );
  }

  @Post(':id/duplicate')
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  async duplicate(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.library.duplicate(id),
      'Plantilla duplicada',
    );
  }

  @Delete(':id')
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.library.remove(id);
    return this.responseService.success(null, 'Plantilla eliminada');
  }
}
