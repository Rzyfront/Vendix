import {
  CallHandler,
  Controller,
  ExecutionContext,
  HttpCode,
  HttpStatus,
  Injectable,
  NestInterceptor,
  Param,
  ParseIntPipe,
  PayloadTooLargeException,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Observable, catchError, throwError } from 'rxjs';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import {
  PaymentReceiptUploadService,
  STORE_RECEIPT_MAX_BYTES,
  StoreReceiptUploadResult,
} from '../services/payment-receipt-upload.service';

/**
 * Multer corta un byte después del tope (el archivo nunca queda entero en
 * memoria) y lo reporta como `PayloadTooLargeException('File too large')`;
 * aquí se vuelve el mismo mensaje en español que usa el servicio.
 */
@Injectable()
export class StoreReceiptTooLargeInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) =>
        throwError(() =>
          error instanceof PayloadTooLargeException
            ? new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_TOO_LARGE)
            : error,
        ),
      ),
    );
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
 * - desde el detalle de la orden (permiso de editar órdenes);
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
  @Permissions('store:orders:update')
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
