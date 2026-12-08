import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { TemplateVariablesCatalogService } from './template-variables-catalog.service';
import { QueryTemplateVariablesDto, ValidateTemplateVariablesDto } from './template-variables.dto';

/**
 * QUI-1199 (S7) · Configuración → Plantillas: variable catalog and
 * validation. Readable with the module permission or with the permission of
 * any channel the store already granted (D3), so nobody loses access.
 */
const READ_PERMISSIONS = [
  'store:templates:read',
  'store:settings:read',
  'store:email_templates:read',
  'store:social_sales:read',
] as const;

@Controller('store/templates/variables')
@UseGuards(PermissionsGuard)
export class TemplateVariablesController {
  constructor(
    private readonly catalog: TemplateVariablesCatalogService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(...READ_PERMISSIONS)
  getCatalog(@Query() query: QueryTemplateVariablesDto) {
    return this.responseService.success(this.catalog.getCatalog(query));
  }

  /** Never fails because of the variables: it lists them (`valid`, `issues`). */
  @Post('validate')
  @HttpCode(200)
  @Permissions(...READ_PERMISSIONS)
  validate(@Body() dto: ValidateTemplateVariablesDto) {
    return this.responseService.success(this.catalog.validate(dto));
  }
}
