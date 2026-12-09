import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { OrderDetailsPageComponent, orderEventLabel } from './order-details-page.component';

/**
 * QUI-1197 — comprobante de cada pago desde el detalle de la orden: quién
 * puede subir/reemplazar, el visor con «Descargar» y el historial. Corre los
 * métodos REALES del prototipo con dobles mínimos (patrón de `*.audit.spec`).
 */
describe('OrderDetailsPageComponent — comprobante de pago (QUI-1197)', () => {
  const proto = OrderDetailsPageComponent.prototype as any;

  function page(opts: { owner?: boolean; admin?: boolean; permissions?: string[]; receipt$?: any } = {}) {
    const self = Object.create(proto);
    Object.assign(self, {
      orderId: '9',
      authFacade: {
        isOwner: () => !!opts.owner,
        isAdmin: () => !!opts.admin,
        userPermissions: () => opts.permissions ?? [],
        userRoles: () => [],
      },
      ordersService: { getPaymentReceiptUrl: jasmine.createSpy('getPaymentReceiptUrl').and.returnValue(opts.receipt$ ?? of(null)) },
      toastService: jasmine.createSpyObj('ToastService', ['error', 'success']),
      refreshOrder: jasmine.createSpy('refreshOrder'),
      isLoadingPaymentReceipt: signal(false),
      loadingPaymentReceiptId: signal<number | null>(null),
      paymentReceiptPreview: signal<any>(null),
      showPaymentReceiptModal: signal(false),
    });
    return self;
  }

  const payment = (over: Record<string, unknown> = {}) =>
    ({ id: 55, order_id: 9, state: 'succeeded', receipt_s3_key: null, receipt_uploaded_at: null, ...over }) as any;

  describe('canUploadPaymentReceipt', () => {
    it('con permiso de editar órdenes puede subir en cualquier pago no anulado', () => {
      const self = page({ permissions: ['store:orders:update'] });
      expect(self.canUploadPaymentReceipt(payment())).toBeTrue();
      expect(self.canUploadPaymentReceipt(payment({ state: 'pending' }))).toBeTrue();
    });

    it('el dueño también; un administrador sin el permiso no (el backend respondería 403)', () => {
      expect(page({ owner: true }).canUploadPaymentReceipt(payment())).toBeTrue();
      expect(page({ admin: true }).canUploadPaymentReceipt(payment())).toBeFalse();
    });

    it('sin permiso (solo lectura) no ve subir/reemplazar', () => {
      expect(page({ permissions: ['store:orders:read'] }).canUploadPaymentReceipt(payment())).toBeFalse();
    });

    it('pago anulado o fallido: nunca', () => {
      const self = page({ owner: true });
      expect(self.canUploadPaymentReceipt(payment({ state: 'cancelled' }))).toBeFalse();
      expect(self.canUploadPaymentReceipt(payment({ state: 'failed' }))).toBeFalse();
    });
  });

  it('tras subir recarga la orden («Ver comprobante» e historial al día)', () => {
    const self = page({ owner: true });
    self.onPaymentReceiptUploaded();
    expect(self.refreshOrder).toHaveBeenCalled();
  });

  it('«Ver comprobante» abre el visor con el enlace de descarga y el tipo real', async () => {
    const self = page({
      receipt$: of({
        url: 'https://s3/r/a.heic?sig=1',
        download_url: 'https://s3/r/a.heic?sig=2',
        content_type: 'image/heic',
        uploaded_at: '2026-12-09T10:00:00.000Z',
        expires_at: '2026-12-09T10:05:00.000Z',
      }),
    });
    await self.viewPaymentReceipt(payment({ receipt_s3_key: 'r/a.heic' }));
    expect(self.ordersService.getPaymentReceiptUrl).toHaveBeenCalledWith('9', 55);
    expect(self.paymentReceiptPreview()).toEqual({
      url: 'https://s3/r/a.heic?sig=1',
      downloadUrl: 'https://s3/r/a.heic?sig=2',
      contentType: 'image/heic',
      uploadedAt: '2026-12-09T10:00:00.000Z',
    });
    expect(self.showPaymentReceiptModal()).toBeTrue();
  });

  it('si falla la URL firmada avisa y no abre el visor', async () => {
    const self = page({ receipt$: throwError(() => new Error('No encontramos este pago en la tienda.')) });
    await self.viewPaymentReceipt(payment({ receipt_s3_key: 'r/a.png' }));
    expect(self.toastService.error).toHaveBeenCalled();
    expect(self.showPaymentReceiptModal()).toBeFalse();
  });

  it('el historial muestra la subida y el reemplazo del comprobante', () => {
    const fmt = (v: unknown) => `$${v}`;
    const evt = (event_type: string) => ({ event_type, from_state: null, to_state: null, amount: null, payload: null }) as any;
    expect(orderEventLabel(evt('payment_receipt_uploaded'), fmt)).toBe('Comprobante de pago subido');
    expect(orderEventLabel(evt('payment_receipt_replaced'), fmt)).toBe(
      'Comprobante de pago reemplazado (el anterior queda guardado)',
    );
  });
});
