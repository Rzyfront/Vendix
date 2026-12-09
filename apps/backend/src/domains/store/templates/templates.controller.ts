import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { TemplatesService } from './templates.service';
import {
  CreateStoreTemplateDto,
  QueryTemplatesDto,
  QueryTemplateVersionsDto,
  SetTemplateActiveDto,
} from './templates.dto';
import { TEMPLATES_MANAGE_ANY_OF, TEMPLATES_READ_ANY_OF } from './templates-permissions.constant';
import { parseTemplateVersionId } from './core/template-target';

/**
 * QUI-1199 (P5) · Configuración → Plantillas. Templates are addressed as
 * `:channel/:ref` (`print/pos_sale_ticket`, `print/lib:12`, `email/5`,
 * `whatsapp/9`). The decorator lets in the module permission or any old
 * channel permission (D3); the service then checks the channel itself.
 */
@Controller('store/templates')
@UseGuards(PermissionsGuard)
export class TemplatesController {
  constructor(
    private readonly templates: TemplatesService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(...TEMPLATES_READ_ANY_OF)
  async list(@Query() query: QueryTemplatesDto) {
    return this.responseService.success(await this.templates.list(query));
  }

  @Post()
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async create(@Body() dto: CreateStoreTemplateDto) {
    return this.responseService.success(await this.templates.create(dto), 'Plantilla creada.');
  }

  @Get(':channel/:ref/usage')
  @Permissions(...TEMPLATES_READ_ANY_OF)
  async usage(@Param('channel') channel: string, @Param('ref') ref: string) {
    return this.responseService.success(await this.templates.usageOf(channel, ref));
  }

  @Get(':channel/:ref/versions')
  @Permissions(...TEMPLATES_READ_ANY_OF)
  async versions(
    @Param('channel') channel: string,
    @Param('ref') ref: string,
    @Query() query: QueryTemplateVersionsDto = {},
  ) {
    // `data` stays the array the history drawer reads; the page lives in `meta`.
    const page = await this.templates.listVersions(channel, ref, query);
    return this.responseService.paginated(page.items, page.total, page.page, page.limit);
  }

  @Get(':channel/:ref/versions/:versionId')
  @Permissions(...TEMPLATES_READ_ANY_OF)
  async version(
    @Param('channel') channel: string,
    @Param('ref') ref: string,
    @Param('versionId') versionId: string,
  ) {
    return this.responseService.success(await this.templates.getVersion(channel, ref, parseTemplateVersionId(versionId)));
  }

  @Post(':channel/:ref/versions/:versionId/restore')
  @HttpCode(200)
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async restore(
    @Param('channel') channel: string,
    @Param('ref') ref: string,
    @Param('versionId') versionId: string,
  ) {
    return this.responseService.success(
      await this.templates.restoreVersion(channel, ref, parseTemplateVersionId(versionId)),
      'Versión restaurada.',
    );
  }

  @Post(':channel/:ref/factory')
  @HttpCode(200)
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async factory(@Param('channel') channel: string, @Param('ref') ref: string) {
    return this.responseService.success(
      await this.templates.restoreFactory(channel, ref),
      'Plantilla restaurada de fábrica.',
    );
  }

  @Patch(':channel/:ref/active')
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async setActive(
    @Param('channel') channel: string,
    @Param('ref') ref: string,
    @Body() dto: SetTemplateActiveDto,
  ) {
    return this.responseService.success(
      await this.templates.setActive(channel, ref, dto.is_active),
      dto.is_active ? 'Plantilla activada.' : 'Plantilla desactivada.',
    );
  }

  @Post(':channel/:ref/duplicate')
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async duplicate(@Param('channel') channel: string, @Param('ref') ref: string) {
    return this.responseService.success(
      await this.templates.duplicate(channel, ref),
      'Plantilla duplicada.',
    );
  }

  @Delete(':channel/:ref')
  @Permissions(...TEMPLATES_MANAGE_ANY_OF)
  async remove(@Param('channel') channel: string, @Param('ref') ref: string) {
    return this.responseService.success(await this.templates.remove(channel, ref), 'Plantilla eliminada.');
  }
}
