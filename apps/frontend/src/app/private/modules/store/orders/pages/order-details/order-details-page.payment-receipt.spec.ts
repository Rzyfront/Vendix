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
      toastService: jasmine.createSpyObj('ToastService', ['error', 'success', 'info']),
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

  it('QUI-1351: quien maneja caja adjunta el comprobante aunque no edite órdenes', () => {
    expect(page({ permissions: ['store:cash_registers:open_session'] }).canUploadPaymentReceipt(payment())).toBeTrue();
  });

  describe('QUI-1351: confirmar desde la orden el pago pendiente de su mesa', () => {
    const transfer = { store_payment_method: { id: 3, system_payment_method: { type: 'bank_transfer' } } };
    const table = (over: Record<string, unknown> = {}, split = false) => {
      const self = page({ permissions: ['store:payments:validate'] });
      Object.assign(self, {
        tableSession: signal({ id: 77, closed_at: null, ...over }),
        splitLocked: signal(split),
        isConfirmingTablePayment: signal(false),
        confirmingPaymentId: signal<number | null>(55),
        destroyRef: { onDestroy: () => () => undefined },
        orderId: '5',
        saleTicket: { afterCharge: jasmine.createSpy('afterCharge').and.resolveTo(), trackTransfer: jasmine.createSpy('trackTransfer') },
        tablesService: { confirmPayment: jasmine.createSpy('confirmPayment').and.returnValue(of({ state: 'succeeded' })) },
      });
      return self;
    };
    const pending = (over: Record<string, unknown> = {}) => payment({ state: 'pending', ...transfer, ...over });

    it('se ofrece solo para un pago manual pendiente de una mesa abierta y sin dividir', () => {
      expect(table().isTablePaymentToConfirm(pending())).toBeTrue();
      expect(table().isTablePaymentToConfirm(pending({ state: 'succeeded' }))).toBeFalse();
      expect(table().isTablePaymentToConfirm(pending({ financial_account_id: 4 }))).toBeFalse();
      expect(table({ closed_at: '2026-12-22T10:00:00Z' }).isTablePaymentToConfirm(pending())).toBeFalse();
      expect(table({}, true).isTablePaymentToConfirm(pending())).toBeFalse();
      const online = { store_payment_method: { id: 1, system_payment_method: { type: 'wompi' } } };
      expect(table().isTablePaymentToConfirm(pending(online))).toBeFalse();
    });

    it('confirma por el mismo camino de la mesa, una sola vez, y recarga la orden', () => {
      const self = table();
      self.confirmTablePayment(55);
      expect(self.tablesService.confirmPayment).toHaveBeenCalledOnceWith(77, 55, {}, jasmine.any(Function));
      expect(self.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { invoice: false });
      expect(self.refreshOrder).toHaveBeenCalled();
      expect(self.confirmingPaymentId()).toBeNull();

      self.isConfirmingTablePayment.set(true);
      self.confirmTablePayment(55);
      expect(self.tablesService.confirmPayment).toHaveBeenCalledTimes(1);
    });

    it('un pago que otro equipo ya confirmó no repite el ticket', () => {
      const self = table();
      const repeated = of({ state: 'succeeded', payment_confirmation_applied: false });
      self.tablesService.confirmPayment.and.returnValue(repeated);
      self.confirmTablePayment(55);
      expect(self.saleTicket.afterCharge).not.toHaveBeenCalled();

      // Tras un intento sin respuesta decide la fecha del pago.
      self.tablesService.confirmPayment.and.returnValue(
        of({ state: 'succeeded', payment_confirmation_applied: false, lost_since: 123 }),
      );
      self.confirmTablePayment(55);
      expect(self.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { invoice: false, uncertain: true, since: 123 });
    });

    it('QUI-1488: si la transferencia queda esperando al banco no dice «Pago confirmado» ni se ofrece otra vez', () => {
      const self = table();
      self.tablesService.confirmPayment.and.returnValue(of({ state: 'pending', payment_id: 55, awaiting_transfer: true }));
      self.confirmTablePayment(55);
      expect(self.saleTicket.trackTransfer).toHaveBeenCalledOnceWith('5', jasmine.objectContaining({ payment_id: 55 }));
      expect(self.toastService.success).not.toHaveBeenCalled();
      expect(self.toastService.info).toHaveBeenCalledOnceWith(jasmine.stringContaining('por verificar en Pagos'));
      expect(self.refreshOrder).toHaveBeenCalled();

      const awaiting = { metadata: { awaiting_bank: true } };
      expect(self.isTablePaymentToConfirm(pending({ gateway_response: awaiting }))).toBeFalse();
      const rejected = { metadata: { awaiting_bank: true, bank_rejected_at: '2026-12-29T10:00:00Z' } };
      expect(self.isTablePaymentToConfirm(pending({ gateway_response: rejected }))).toBeFalse();
    });

    it('si el servidor lo rechaza muestra el motivo y trae el estado real', () => {
      const self = table();
      self.tablesService.confirmPayment.and.returnValue(throwError(() => 'Solo quien maneja la caja puede confirmar este pago.'));
      self.confirmTablePayment(55);
      expect(self.toastService.error).toHaveBeenCalledWith('Solo quien maneja la caja puede confirmar este pago.');
      expect(self.saleTicket.afterCharge).not.toHaveBeenCalled();
      expect(self.refreshOrder).toHaveBeenCalled();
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
        uploaded_by: 'Ana Mesera',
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
      uploadedBy: 'Ana Mesera',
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

  it('QUI-1519: el historial dice qué pasó con un aviso de pago; los demás anulados siguen igual', () => {
    const label = (payload: object | null) =>
      orderEventLabel({ event_type: 'payment_cancelled', from_state: null, to_state: null, amount: null, payload } as any, String);
    expect(label({ reported: true, registered_as_payment_id: 90 })).toBe('Aviso de pago registrado por caja');
    expect(label({ reported: true, registered_as_payment_id: null })).toBe(
      'Aviso de pago anulado: caja registró la cuenta de otra forma',
    );
    expect(label(null)).toBe('Pago anulado');
  });
});
