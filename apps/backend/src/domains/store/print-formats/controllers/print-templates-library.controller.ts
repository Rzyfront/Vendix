import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Put,
  Param,
  Body,
  Query,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { print_format_type_enum } from '@prisma/client';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { PrintFormatsService } from '../services/print-formats.service';
import {
  CreatePrintTemplateDto,
  UpdatePrintTemplateDto,
  UpdateTemplateShareDto,
} from '../dto/print-template.dto';
import { ParsePrintFormatTypePipe } from '../lib/parse-print-format-type.pipe';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import { TemplateSaveQueryDto, templateSaveOptions } from '../../templates/core/template-save-query.dto';
import { requireTemplatesStoreScope } from '../../templates/core/store-scope';

@ApiTags('Store Print Templates Library')
@Controller('store/print-formats/library')
@UseGuards(PermissionsGuard)
export class PrintTemplatesLibraryController {
  constructor(
    private readonly printFormatsService: PrintFormatsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions(
    'organization:settings:read',
    'store:settings:read',
    'invoicing:read',
    'store:settings:update',
    TEMPLATES_PERMISSIONS.READ,
    TEMPLATES_PERMISSIONS.MANAGE,
  )
  // `invoicing:read` se suma el 2026-08-24: el selector de formato de la
  // factura (E.1) lista esta biblioteca, y quien factura no siempre tiene
  // permisos de ajustes de tienda u organización.
  @ApiOperation({ summary: 'List shared print templates available for organization' })
  async listTemplates(@Query('formatType', ParsePrintFormatTypePipe) formatType?: print_format_type_enum) {
    const context = RequestContextService.getContext();
    const orgId = context?.organization_id;

    if (!orgId) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_002);
    }

    // QUI-1199 (D5): a store sees the organization library and its own
    // templates, never those of another store.
    const templates = await this.printFormatsService.listLibraryTemplates(
      orgId,
      formatType,
      context?.store_id,
    );
    return this.responseService.success(templates);
  }

  @Post()
  @Permissions('organization:settings:update', 'store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Create new organization print template' })
  async createTemplate(@Body() dto: CreatePrintTemplateDto) {
    const context = RequestContextService.getContext();
    const orgId = context?.organization_id;
    const userId = context?.user_id;

    if (!orgId || !userId) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_002);
    }

    // r5 H22 · «configuración por tienda, nunca por organización»: una plantilla
    // de la organización la ven y la imprimen todas las tiendas, así que solo la
    // crea quien tiene permiso de organización. Con permiso de tienda se crea como
    // plantilla de la tienda (privada, la ven solo ellos).
    if (!this.printFormatsService.canManageOrganizationTemplates()) {
      const storeId = context?.store_id;
      if (!storeId) throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
      const own = await this.printFormatsService.createStoreTemplate(storeId, orgId, userId, dto);
      return this.responseService.success(own, 'Plantilla creada en tu tienda.');
    }
    const template = await this.printFormatsService.createLibraryTemplate(
      orgId,
      userId,
      dto,
    );
    return this.responseService.success(template, 'Plantilla creada exitosamente en la biblioteca.');
  }

  @Post(':id/clone')
  @Permissions('store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Clone a library template to current store configuration' })
  async cloneTemplate(@Param('id', ParseIntPipe) templateId: number) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const orgId = context?.organization_id;

    if (!storeId || !orgId) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
    }

    const cloned = await this.printFormatsService.cloneTemplateToStore(
      storeId,
      orgId,
      templateId,
    );
    return this.responseService.success(cloned, 'Plantilla clonada y aplicada a la tienda.');
  }

  @Put(':id/share')
  @Permissions('organization:settings:update', 'store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Update template sharing status across organization stores' })
  async updateShare(
    @Param('id', ParseIntPipe) templateId: number,
    @Body() dto: UpdateTemplateShareDto,
  ) {
    const context = RequestContextService.getContext();
    const orgId = context?.organization_id;
    const storeId = context?.store_id;

    if (!orgId) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_002);
    }
    // r7 H10 · sharing is an organization decision: with the organization
    // permission it works without a store (the organization console, as before
    // QUI-1199); a store-only token still needs its store.
    if (!storeId && !this.printFormatsService.canManageOrganizationTemplates()) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
    }

    const updated = await this.printFormatsService.updateTemplateShareState(
      storeId ?? null,
      orgId,
      templateId,
      dto.is_shared,
    );
    return this.responseService.success(updated, 'Estado de visibilidad de plantilla actualizado.');
  }

  /**
   * QUI-1199 (P9): one template for its editor, with `editable` (D44): the
   * editor opens read-only what the store may only use or duplicate.
   */
  @Get(':id')
  @Permissions(
    'organization:settings:read',
    'store:settings:read',
    'invoicing:read',
    'store:settings:update',
    TEMPLATES_PERMISSIONS.READ,
    TEMPLATES_PERMISSIONS.MANAGE,
  )
  @ApiOperation({ summary: 'Get one print template visible to the store' })
  async getTemplate(@Param('id', ParseIntPipe) templateId: number) {
    const { storeId, organizationId } = requireTemplatesStoreScope();
    const template = await this.printFormatsService.getLibraryTemplate(storeId, organizationId, templateId);
    return this.responseService.success({
      ...template,
      editable: this.printFormatsService.canEditLibraryTemplate(template, storeId),
    });
  }

  /** QUI-1199 (E-P16): rename, describe or redesign a template the store can edit. */
  @Patch(':id')
  @Permissions('organization:settings:update', 'store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Update a store or organization print template' })
  async updateTemplate(
    @Param('id', ParseIntPipe) templateId: number,
    @Body() dto: UpdatePrintTemplateDto,
    @Query() query: TemplateSaveQueryDto = {},
  ) {
    const { storeId, organizationId } = requireTemplatesStoreScope();
    const updated = await this.printFormatsService.updateLibraryTemplate(
      storeId,
      organizationId,
      templateId,
      dto,
      templateSaveOptions(query),
    );
    return this.responseService.success(updated, 'Plantilla guardada.');
  }

  /** QUI-1199 (E-P16, D7): only when nothing uses it; otherwise 409 with the uses. */
  @Delete(':id')
  @Permissions('organization:settings:update', 'store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Delete a print template nothing uses' })
  async deleteTemplate(@Param('id', ParseIntPipe) templateId: number) {
    const { storeId, organizationId } = requireTemplatesStoreScope();
    const deleted = await this.printFormatsService.deleteLibraryTemplate(storeId, organizationId, templateId);
    return this.responseService.success(deleted, 'Plantilla eliminada.');
  }

  /** QUI-1199 (D5): copy any visible template (system included) as a store template. */
  @Post(':id/duplicate')
  @Permissions('store:settings:update', TEMPLATES_PERMISSIONS.MANAGE)
  @ApiOperation({ summary: 'Duplicate a print template into the store' })
  async duplicateTemplate(@Param('id', ParseIntPipe) templateId: number) {
    const { storeId, organizationId, userId } = requireTemplatesStoreScope();
    const copy = await this.printFormatsService.duplicateLibraryTemplate(storeId, organizationId, userId, templateId);
    return this.responseService.success(copy, 'Plantilla duplicada en tu tienda.');
  }
}
