import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { OfficialFiscalQueryService } from './official-fiscal-query.service';

@Controller('store/official-fiscal')
@UseGuards(PermissionsGuard)
export class StoreOfficialFiscalController {
  constructor(
    private readonly officialFiscal: OfficialFiscalQueryService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary:
      'Categorías fiscales de producto con el impuesto que propone la tabla oficial',
  })
  @Get('table')
  @Permissions('store:taxes:read')
  async table() {
    return this.responseService.success(await this.officialFiscal.getTable());
  }

  @ApiOperation({ summary: 'Documentos fiscales oficiales publicados' })
  @Get('documents')
  @Permissions('store:taxes:read')
  async documents() {
    return this.responseService.success(
      await this.officialFiscal.listDocuments(),
    );
  }

  @ApiOperation({ summary: 'Enlace temporal para descargar un documento' })
  @Get('documents/:id/download')
  @Permissions('store:taxes:read')
  async download(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.officialFiscal.getDocumentDownload(id),
    );
  }
}
