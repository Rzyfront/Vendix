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
  @Permissions('store:email_templates:read')
  getVariables() {
    return this.responseService.success(this.library.getVariableCatalog());
  }

  @Post('preview')
  @Permissions('store:email_templates:read')
  async preview(@Body() dto: PreviewEmailTemplateDto) {
    return this.responseService.success(await this.library.preview(dto));
  }

  @Get()
  @Permissions('store:email_templates:read')
  async findAll(@Query() query: QueryEmailTemplatesDto) {
    return this.responseService.success(await this.library.findAll(query));
  }

  @Get(':id')
  @Permissions('store:email_templates:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.library.findOne(id));
  }

  @Post()
  @Permissions('store:email_templates:write')
  async create(@Body() dto: CreateEmailTemplateDto) {
    return this.responseService.success(
      await this.library.create(dto),
      'Plantilla creada',
    );
  }

  @Patch(':id')
  @Permissions('store:email_templates:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateEmailTemplateDto,
  ) {
    return this.responseService.success(
      await this.library.update(id, dto),
      'Plantilla guardada',
    );
  }

  @Post(':id/test-send')
  @Permissions('store:email_templates:write')
  async testSend(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TestSendEmailTemplateDto,
  ) {
    const result = await this.library.testSend(id, dto.customer_id);
    return this.responseService.success(
      result,
      `Te enviamos la prueba a ${result.sent_to}`,
    );
  }

  @Post(':id/duplicate')
  @Permissions('store:email_templates:write')
  async duplicate(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.library.duplicate(id),
      'Plantilla duplicada',
    );
  }

  @Delete(':id')
  @Permissions('store:email_templates:write')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.library.remove(id);
    return this.responseService.success(null, 'Plantilla eliminada');
  }
}
