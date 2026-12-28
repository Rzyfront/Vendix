import {
  Body,
  Controller,
  Get,
  MaxFileSizeValidator,
  Param,
  ParseFilePipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AgentImportGuard } from '../../imports/vex/agent-import.guard';
import { ApplyTaxExcelDto, TaxHistoryQueryDto } from './dto/product-tax-excel.dto';
import {
  assertCanApproveTaxes,
  holdsPermission,
  TAX_APPROVE_PERMISSION,
  type PermissionRequest,
} from './product-tax-approval';
import { ProductTaxExcelService } from './product-tax-excel.service';
import { ProductTaxReviewService } from './product-tax-review.service';
import { TAX_REVIEW_MAX_PRODUCTS } from './product-tax-review.types';

const EDIT_PERMISSION = 'store:products:bulk_update';

/**
 * QUI-1209 — impuestos de los productos por Excel, y el registro de los cambios
 * hechos por cualquiera de las tres vías.
 */
@Controller('store/products/taxes')
@UseGuards(PermissionsGuard)
export class ProductTaxesController {
  constructor(
    private readonly excel: ProductTaxExcelService,
    private readonly review: ProductTaxReviewService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Descargar los productos con su impuesto actual en Excel',
  })
  @Get('excel/export')
  @Permissions('store:products:read', TAX_APPROVE_PERMISSION)
  async exportExcel(@Res() res: Response) {
    // Sin try/catch: si falla, responde el filtro global con el error real.
    const buffer = await this.excel.exportWorkbook();
    const date = await this.review.localToday();
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="impuestos_productos_${date}.xlsx"`,
      'Content-Length': String(buffer.length),
    });
    res.end(buffer);
  }

  @ApiOperation({
    summary:
      'Leer el Excel de impuestos y mostrar qué cambiaría, sin guardar nada',
  })
  @Post('excel/preview')
  @Permissions(EDIT_PERMISSION, TAX_APPROVE_PERMISSION)
  @UseInterceptors(FileInterceptor('file'))
  async previewExcel(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: 20 * 1024 * 1024 })],
      }),
    )
    file: Express.Multer.File,
    @Req() request: PermissionRequest,
  ) {
    // Preparar no guarda nada: lo hace quien edita en lista o quien aprueba.
    if (!holdsPermission(request, EDIT_PERMISSION, TAX_APPROVE_PERMISSION)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    return this.responseService.success(
      await this.excel.preview(file.buffer),
      'Archivo revisado',
    );
  }

  @ApiOperation({
    summary: 'Aplicar los cambios de impuesto aprobados en el resumen del Excel',
  })
  // Not a load the Importer already does: there a blank tax cell leaves the
  // product as it was, and here it takes the tax away or marks «Excluido de
  // IVA». At most 100 products per call, each one approved in the preview.
  @Post('excel/apply')
  @AgentImportGuard('pass', { reason: 'not_bulk_load' })
  @Permissions(TAX_APPROVE_PERMISSION)
  async applyExcel(
    @Body() dto: ApplyTaxExcelDto,
    @Req() request: PermissionRequest,
  ) {
    assertCanApproveTaxes(request);
    return this.responseService.updated(
      await this.excel.apply(dto),
      'Impuestos actualizados',
    );
  }

  @ApiOperation({
    summary:
      'Ver los últimos cambios de impuesto: quién, cuándo, antes, después y por qué vía',
  })
  @Get('changes')
  @Permissions('store:products:read', TAX_APPROVE_PERMISSION)
  async changes(@Query() query: TaxHistoryQueryDto) {
    return this.responseService.success(
      await this.review.history(query),
      'Cambios de impuesto',
    );
  }

  @ApiOperation({
    summary: 'Deshacer en bloque un cambio de impuestos ya aplicado',
  })
  @Post('changes/:batch_id/revert')
  @Permissions(TAX_APPROVE_PERMISSION)
  async revert(
    @Param('batch_id', ParseUUIDPipe) batch_id: string,
    @Req() request: PermissionRequest,
  ) {
    assertCanApproveTaxes(request);
    return this.responseService.updated(
      await this.review.revertBatch(batch_id, {
        limit: TAX_REVIEW_MAX_PRODUCTS,
      }),
      'Cambio de impuestos deshecho',
    );
  }
}
