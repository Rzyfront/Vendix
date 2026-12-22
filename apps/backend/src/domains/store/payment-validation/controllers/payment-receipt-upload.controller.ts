import {
  Controller,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ReceiptTooLargeInterceptor } from './receipt-too-large.interceptor';
import {
  PaymentReceiptUploadService,
  STORE_RECEIPT_MAX_BYTES,
  StoreReceiptUploadResult,
} from '../services/payment-receipt-upload.service';

/** El mismo traductor del 413, con el mensaje de 10 MB de la tienda. */
@Injectable()
export class StoreReceiptTooLargeInterceptor extends ReceiptTooLargeInterceptor {
  constructor() {
    super(ErrorCodes.PAYVAL_RECEIPT_TOO_LARGE);
  }
}

const RECEIPT_UPLOAD = [
  StoreReceiptTooLargeInterceptor,
  FileInterceptor('file', { limits: { fileSize: STORE_RECEIPT_MAX_BYTES, files: 1 } }),
] as const;

function uploadedMessage(result: StoreReceiptUploadResult): string {
  return result.replaced ? 'Comprobante reemplazado' : 'Comprobante guardado';
}

/**
 * QUI-1197 — la tienda sube o reemplaza el comprobante de un pago:
 * - desde la mesa o el detalle de la orden (editar órdenes o manejar caja);
 * - desde el detalle del pago en Pagos (permiso de validar pagos).
 * Ver, descargar: `GET store/orders/:id/payments/:paymentId/receipt-url`
 * (orden) y `GET store/payment-center/payments/:ref` (Pagos).
 */
@Controller('store')
@UseGuards(PermissionsGuard)
export class PaymentReceiptUploadController {
  constructor(
    private readonly uploads: PaymentReceiptUploadService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('orders/:orderId/payments/:paymentId/receipt')
  // QUI-1351: quien maneja caja adjunta el comprobante aunque no edite órdenes.
  @Permissions(
    'store:orders:update',
    'store:payments:validate',
    'store:cash_registers:open_session',
    'store:cash_registers:movements',
  )
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(...RECEIPT_UPLOAD)
  async uploadFromOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('paymentId', ParseIntPipe) paymentId: number,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const result = await this.uploads.uploadForOrderPayment(orderId, paymentId, file);
    return this.responseService.success(result, uploadedMessage(result));
  }

  @Post('payment-center/payments/:ref/receipt')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(...RECEIPT_UPLOAD)
  async uploadFromPaymentCenter(
    @Param('ref') ref: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const result = await this.uploads.uploadForRef(ref, file);
    return this.responseService.success(result, uploadedMessage(result));
  }
}
