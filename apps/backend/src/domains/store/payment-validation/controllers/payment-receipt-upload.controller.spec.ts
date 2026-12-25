import { PayloadTooLargeException } from '@nestjs/common';
import { lastValueFrom, throwError } from 'rxjs';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PaymentReceiptUploadController, StoreReceiptTooLargeInterceptor } from './payment-receipt-upload.controller';

const result = { payment_id: 55, order_id: 9, has_receipt: true, replaced: false } as never;

function build() {
  const uploads: any = {
    uploadForOrderPayment: jest.fn().mockResolvedValue(result),
    uploadForRef: jest.fn().mockResolvedValue({ ...(result as object), replaced: true }),
  };
  const responses: any = { success: jest.fn((data, message) => ({ success: true, data, message })) };
  return { uploads, responses, controller: new PaymentReceiptUploadController(uploads, responses) };
}

describe('PaymentReceiptUploadController (QUI-1197)', () => {
  it('desde la orden: editar órdenes o manejar caja (QUI-1351); desde Pagos, validar pagos', () => {
    const proto = PaymentReceiptUploadController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.uploadFromOrder)).toEqual([
      'store:orders:update',
      'store:payments:validate',
      'store:cash_registers:open_session',
      'store:cash_registers:movements',
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.uploadFromPaymentCenter)).toEqual(['store:payments:validate']);
  });

  it('delegan al servicio con la orden/pago o la ref y responden con el mensaje correcto', async () => {
    const { controller, uploads } = build();
    const file = { buffer: Buffer.from('x') } as Express.Multer.File;
    await expect(controller.uploadFromOrder(9, 55, file)).resolves.toMatchObject({ message: 'Comprobante guardado' });
    expect(uploads.uploadForOrderPayment).toHaveBeenCalledWith(9, 55, file);
    await expect(controller.uploadFromPaymentCenter('order_payment:55', file)).resolves.toMatchObject({
      message: 'Comprobante reemplazado',
    });
    expect(uploads.uploadForRef).toHaveBeenCalledWith('order_payment:55', file);
  });

  it('el tope de Multer («File too large») sale como el mismo mensaje en español', async () => {
    const interceptor = new StoreReceiptTooLargeInterceptor();
    const out = interceptor.intercept({} as never, { handle: () => throwError(() => new PayloadTooLargeException('File too large')) });
    await expect(lastValueFrom(out)).rejects.toMatchObject({ errorCode: 'PAYVAL_RECEIPT_TOO_LARGE' });
  });

  it('otros errores pasan intactos', async () => {
    const interceptor = new StoreReceiptTooLargeInterceptor();
    const boom = new Error('boom');
    const out = interceptor.intercept({} as never, { handle: () => throwError(() => boom) });
    await expect(lastValueFrom(out)).rejects.toBe(boom);
  });
});
