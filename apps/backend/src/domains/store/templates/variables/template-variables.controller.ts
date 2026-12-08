import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { TemplateVariablesCatalogService } from './template-variables-catalog.service';
import { TemplateSampleDataService } from './template-sample-data.service';
import {
  QueryTemplateVariablesDto,
  SampleTemplateVariablesDto,
  ValidateTemplateVariablesDto,
} from './template-variables.dto';
import { TEMPLATES_READ_ANY_OF } from '../templates-permissions.constant';

/**
 * QUI-1199 (S7) · Configuración → Plantillas: variable catalog and
 * validation. Readable with the module permission or with the permission of
 * any channel the store already granted (D3), so nobody loses access.
 */
@Controller('store/templates/variables')
@UseGuards(PermissionsGuard)
export class TemplateVariablesController {
  constructor(
    private readonly catalog: TemplateVariablesCatalogService,
    private readonly sampleData: TemplateSampleDataService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(...TEMPLATES_READ_ANY_OF)
  getCatalog(@Query() query: QueryTemplateVariablesDto) {
    return this.responseService.success(this.catalog.getCatalog(query));
  }

  /**
   * D93 · values for the email and WhatsApp previews: real data of a customer
   * and/or an order of the store, else the example of each variable. The
   * channel's own read permission is checked by the service (the guard admits
   * the module permission or any channel's old one, like the catalog).
   */
  @Post('sample')
  @HttpCode(200)
  @Permissions(...TEMPLATES_READ_ANY_OF)
  async sample(@Body() dto: SampleTemplateVariablesDto) {
    return this.responseService.success(await this.sampleData.sample(dto));
  }

  /** Never fails because of the variables: it lists them (`valid`, `issues`). */
  @Post('validate')
  @HttpCode(200)
  @Permissions(...TEMPLATES_READ_ANY_OF)
  validate(@Body() dto: ValidateTemplateVariablesDto) {
    return this.responseService.success(this.catalog.validate(dto));
  }
}
