import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ApiPartnerDocumentsService } from './documents.service';
import { ListPartnerDocumentsQueryDto } from './dto/documents.dto';

/**
 * «Documentos» of the partner app (S17): read only, every comercio of the
 * organization of the request. 403 if the organization is not `API_PARTNER`.
 */
@Controller('organization/api-partner/documents')
@UseGuards(PermissionsGuard)
export class ApiPartnerDocumentsController {
  constructor(
    private readonly documents: ApiPartnerDocumentsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:invoicing:read')
  async list(@Query() query: ListPartnerDocumentsQueryDto) {
    const result = await this.documents.list(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Documentos obtenidos exitosamente',
    );
  }

  @Get(':id')
  @Permissions('organization:invoicing:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.documents.findOne(id));
  }

  @Get(':id/pdf')
  @Permissions('organization:invoicing:read')
  async pdf(@Param('id', ParseIntPipe) id: number) {
    const url = await this.documents.getPdfUrl(id);
    if (!url) {
      throw new NotFoundException('Este documento todavía no tiene PDF.');
    }
    return this.responseService.success({ url });
  }

  /** Raw `application/xml` download (same pattern as the platform invoices). */
  @Get(':id/xml')
  @Permissions('organization:invoicing:read')
  async xml(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.documents.getXml(id);
    if (!result) {
      throw new NotFoundException('Este documento no tiene XML.');
    }
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.send(result.xml);
  }
}
