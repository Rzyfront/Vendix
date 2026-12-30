import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { StoreReceiptTooLargeInterceptor } from '../payment-validation/controllers/payment-receipt-upload.controller';
import { STORE_RECEIPT_MAX_BYTES } from '../payment-validation/services/payment-receipt-upload.service';
import { ReportPaymentDto } from './dto/report-payment.dto';
import { ReportedPaymentsService } from './reported-payments.service';

const RECEIPT = [
  StoreReceiptTooLargeInterceptor,
  FileInterceptor('file', { limits: { fileSize: STORE_RECEIPT_MAX_BYTES, files: 1 } }),
] as const;

/**
 * QUI-1519 — avisos de pago. Ver la orden o la mesa deja leerlos; avisar exige
 * además el ajuste de la tienda y uno de los roles elegidos (lo revisa el servicio).
 */
@Controller('store')
@UseGuards(PermissionsGuard)
export class ReportedPaymentsController {
  constructor(
    private readonly reports: ReportedPaymentsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('reported-payments')
  @Permissions('store:payments:view')
  async listOpen() {
    return this.responseService.success(await this.reports.listOpen(), 'Avisos de pago');
  }

  @Get('orders/:orderId/reported-payments')
  @Permissions('store:orders:read', 'store:table_sessions:read')
  async forOrder(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.reports.forOrder(orderId), 'Avisos de pago de la orden');
  }

  @Post('orders/:orderId/reported-payments')
  @Permissions('store:orders:read', 'store:table_sessions:read')
  @UseInterceptors(...RECEIPT)
  async report(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: ReportPaymentDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.responseService.success(
      await this.reports.reportAsStaff(orderId, dto, file),
      'Aviso enviado: caja lo registra',
    );
  }

  @Patch('orders/:orderId/reported-payments/:paymentId')
  @Permissions('store:orders:read', 'store:table_sessions:read')
  @UseInterceptors(...RECEIPT)
  async correct(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('paymentId', ParseIntPipe) paymentId: number,
    @Body() dto: ReportPaymentDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.responseService.success(
      await this.reports.correctAsStaff(orderId, paymentId, dto, file),
      'Aviso corregido',
    );
  }

  @Delete('orders/:orderId/reported-payments/:paymentId')
  @Permissions('store:orders:read', 'store:table_sessions:read')
  async withdraw(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('paymentId', ParseIntPipe) paymentId: number,
  ) {
    return this.responseService.success(
      await this.reports.withdrawAsStaff(orderId, paymentId),
      'Aviso retirado',
    );
  }
}
