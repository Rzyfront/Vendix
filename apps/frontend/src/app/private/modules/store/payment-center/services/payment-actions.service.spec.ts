import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { acknowledgementPrompt, PaymentActionsService } from './payment-actions.service';
import { PaymentCenterService } from './payment-center.service';
import { PaymentRequestsService } from '../../payment-requests/services/payment-requests.service';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';

describe('PaymentActionsService (QUI-1197)', () => {
  let service: PaymentActionsService;
  let api: jasmine.SpyObj<PaymentCenterService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  const item = { ref: 'order_payment:10', amount: 50000, source_type: 'order_payment' as const };
  const origin = { type: 'order', id: 7, number: 'ORD-7', order_id: 7, payment_request_id: null, layaway_plan_id: null, reservation_id: null };
  let afterCharge: jasmine.Spy;
  let recoverCharge: jasmine.Spy;
  let recoverTicket: jasmine.Spy;

  const untrusted = () =>
    throwError(
      () =>
        new HttpErrorResponse({
          status: 409,
          error: { error_code: 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED', message: 'El aviso no es confiable.' },
        }),
    );

  beforeEach(() => {
    api = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['validate', 'reject', 'revert', 'linkNotice', 'discardNotice']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    recoverCharge = jasmine.createSpy('recoverCharge').and.resolveTo();
    recoverTicket = jasmine.createSpy('recoverTicket');
    TestBed.configureTestingModule({
      providers: [
        PaymentActionsService,
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge, recoverCharge } },
        { provide: PaymentRequestsService, useValue: { recoverTicket } },
        { provide: PaymentCenterService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
    service = TestBed.inject(PaymentActionsService);
  });

  it('validate: cancelling the confirmation calls nothing', async () => {
    dialog.confirm.and.resolveTo(false);
    expect(await service.validate(item, 4)).toBeFalse();
    expect(api.validate).not.toHaveBeenCalled();
  });

  it('verificar o enlazar la transferencia de una orden pide su ticket una vez', async () => {
    const ok = of({ payment_ref: item.ref, status: 'validated' as const, notice_id: 4, score: 90, explanation: 'x', warning: null, order_id: 7, payment_id: 10 });
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(ok);
    await service.validate({ ...item, origin });
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });

    afterCharge.calls.reset();
    api.linkNotice.and.returnValue(ok);
    await service.linkNotice({ id: 4, amount: 50000 } as never, { ...item, origin });
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });

  it('no pide ticket si no se verificó o si ya estaba cobrado, aunque la fila esté vieja', async () => {
    dialog.confirm.and.resolveTo(false);
    await service.validate({ ...item, origin });
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(throwError(() => new Error('red')));
    await service.validate({ ...item, origin });
    api.validate.and.returnValue(of({ payment_ref: item.ref, status: 'validated', notice_id: null, score: null, explanation: null, warning: null }));
    await service.validate({ ...item, origin, collected: true });
    // Otro equipo la cobró después de cargar la lista: el servidor responde sin orden.
    await service.validate({ ...item, origin, collected: false });
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('si se pierde la respuesta al verificar o enlazar, revisa la orden o la reserva cobrada', async () => {
    const lost = new HttpErrorResponse({ status: 504 });
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(throwError(() => lost));
    api.linkNotice.and.returnValue(throwError(() => lost));
    await service.validate({ ...item, origin });
    await service.linkNotice({ id: 4, amount: 50000 } as never, { ...item, origin });
    expect(recoverCharge.calls.allArgs()).toEqual([
      [lost, 7, { paymentId: 10, since: jasmine.any(Number) }],
      [lost, 7, { paymentId: 10, since: jasmine.any(Number) }],
    ]);

    await service.validate({ ...item, ref: 'payment_request:3' });
    expect(recoverTicket).toHaveBeenCalledOnceWith(3, lost, jasmine.any(Number));

    // Verificar el pago de una mesa no emite la factura: el ticket no la espera.
    await service.validate({ ...item, origin, at_table: true });
    expect(recoverCharge.calls.mostRecent().args[2]).toEqual({ paymentId: 10, invoice: false, since: jasmine.any(Number) });

    // Lo ya cobrado sacó su ticket al venderse.
    recoverCharge.calls.reset();
    await service.validate({ ...item, origin, collected: true });
    expect(recoverCharge).not.toHaveBeenCalled();
  });

  it('un «cobro para reservar» pide el ticket de la orden que devuelve el servidor', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(of({ payment_ref: 'payment_request:3', status: 'validated', notice_id: null, score: null, explanation: null, warning: null, order_id: 7, await_payment: true, invoice: false }));
    await service.validate({ ...item, ref: 'payment_request:3', origin: { ...origin, order_id: null } });
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: undefined, awaitPayment: true, invoice: false });
  });

  it('validate with a notice sends it and reports success', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(of({ payment_ref: item.ref, status: 'validated', notice_id: 4, score: 90, explanation: 'x', warning: null }));
    expect(await service.validate(item, 4)).toBeTrue();
    expect(api.validate).toHaveBeenCalledOnceWith(item.ref, { notice_id: 4 });
    expect(toast.success).toHaveBeenCalledWith('Pago verificado');
  });

  it('QUI-1488: «No llegó» y revertir dicen que la venta no cambia', async () => {
    dialog.prompt.and.resolveTo('No aparece en la cuenta');
    api.reject.and.returnValue(of({}));
    expect(await service.reject({ ...item, collected: true })).toBeTrue();
    expect(api.reject).toHaveBeenCalledOnceWith(item.ref, 'No aparece en la cuenta');
    expect(dialog.prompt.calls.mostRecent().args[0].message).toContain('La venta no cambia');
    expect(toast.success).toHaveBeenCalledWith('Quedó marcado como «No llegó»');

    api.revert.and.returnValue(of({ ref: item.ref, order_id: null, released_notice_id: 4 }));
    expect(await service.revert({ ...item, revert_voids_payment: false })).toBeTrue();
    expect(dialog.prompt.calls.mostRecent().args[0].message).toContain('vuelve a quedar por verificar');
    expect(dialog.prompt.calls.mostRecent().args[0].message).not.toContain('Se anula el pago');
  });

  it('validate without a notice sends an empty body', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(of({ payment_ref: item.ref, status: 'validated', notice_id: null, score: null, explanation: null, warning: null }));
    await service.validate(item);
    expect(api.validate).toHaveBeenCalledOnceWith(item.ref, {});
  });

  it('an untrusted notice asks again and retries with acknowledge_untrusted', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValues(
      untrusted(),
      of({ payment_ref: item.ref, status: 'validated', notice_id: 4, score: 60, explanation: 'x', warning: null }),
    );
    expect(await service.validate(item, 4)).toBeTrue();
    expect(dialog.confirm).toHaveBeenCalledTimes(2);
    expect(api.validate.calls.argsFor(1)).toEqual([item.ref, { notice_id: 4, acknowledge_untrusted: true }]);
  });

  it('declining the untrusted acknowledgement leaves the payment pending', async () => {
    dialog.confirm.and.returnValues(Promise.resolve(true), Promise.resolve(false));
    api.validate.and.returnValue(untrusted());
    expect(await service.validate(item, 4)).toBeFalse();
    expect(api.validate).toHaveBeenCalledTimes(1);
  });

  it('a post-commit warning is shown as a warning, not an error', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(of({ payment_ref: item.ref, status: 'validated', notice_id: null, score: null, explanation: null, warning: 'POST_COMMIT_EFFECT_FAILED' }));
    expect(await service.validate(item)).toBeTrue();
    expect(toast.warning).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a backend error is shown with its message', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'PAYVAL_NOTICE_ALREADY_USED', message: 'Este aviso del banco ya se usó para validar otro pago.' } })),
    );
    expect(await service.validate(item, 4)).toBeFalse();
    expect(toast.error).toHaveBeenCalledWith('Este aviso del banco ya se usó para validar otro pago.');
  });

  it('reject requires a reason: a short one asks again, cancel aborts', async () => {
    dialog.prompt.and.returnValues(Promise.resolve('no'), Promise.resolve(undefined));
    expect(await service.reject(item)).toBeFalse();
    expect(dialog.prompt).toHaveBeenCalledTimes(2);
    expect(toast.warning).toHaveBeenCalled();
    expect(api.reject).not.toHaveBeenCalled();
  });

  it('reject sends the trimmed reason', async () => {
    dialog.prompt.and.resolveTo('  El valor no coincide  ');
    api.reject.and.returnValue(of({}));
    expect(await service.reject(item)).toBeTrue();
    expect(api.reject).toHaveBeenCalledOnceWith(item.ref, 'El valor no coincide');
    expect(toast.success).toHaveBeenCalledWith('Pago rechazado');
  });

  it('revert sends the reason and warns when the notice stayed retained', async () => {
    dialog.prompt.and.resolveTo('Aviso de otro pedido');
    api.revert.and.returnValue(of({ ref: item.ref, order_id: 7, released_notice_id: null, warning: 'PAYVAL_REVERT_BOOKKEEPING_FAILED' }));
    expect(await service.revert(item)).toBeTrue();
    expect(api.revert).toHaveBeenCalledOnceWith(item.ref, 'Aviso de otro pedido');
    expect(toast.warning).toHaveBeenCalled();
  });

  it('revert says the tip is removed too, only when it is', async () => {
    dialog.prompt.and.resolveTo(undefined);
    for (const revert_removes_tip of [true, false, undefined]) {
      await service.revert({ ...item, revert_removes_tip });
      const { message } = dialog.prompt.calls.mostRecent().args[0];
      expect(message.includes('propina')).toBe(revert_removes_tip === true);
    }
  });

  it('linkNotice confirms, then links with the payment ref', async () => {
    dialog.confirm.and.resolveTo(true);
    api.linkNotice.and.returnValue(of({ payment_ref: item.ref, status: 'validated', notice_id: 4, score: 90, explanation: 'x', warning: null }));
    expect(await service.linkNotice({ id: 4, status: 'unassigned', received_at: null, amount: 50000 }, item)).toBeTrue();
    expect(api.linkNotice).toHaveBeenCalledOnceWith(4, item.ref);
  });

  it('linking a notice outside the payment window asks to confirm and retries acknowledged', async () => {
    dialog.confirm.and.resolveTo(true);
    const ok = of({ payment_ref: item.ref, status: 'validated' as const, notice_id: 4, score: null, explanation: null, warning: null });
    api.linkNotice.and.returnValues(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { error_code: 'PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED', message: 'Fuera de ventana.' },
          }),
      ),
      ok,
    );
    expect(await service.linkNotice({ id: 4, status: 'unassigned', received_at: null, amount: 50000 }, item)).toBeTrue();
    expect(dialog.confirm.calls.mostRecent().args[0].title).toBe('Aviso fuera de lo esperado');
    expect(api.linkNotice.calls.mostRecent().args).toEqual([4, item.ref, { acknowledge_warnings: true }]);
    expect(toast.success).toHaveBeenCalledWith('Pago verificado');
  });

  it('a notice both untrusted and outside the window is confirmed once and retried with both flags', async () => {
    dialog.confirm.and.resolveTo(true);
    api.validate.and.returnValues(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              error_code: 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED',
              message: 'No confiable.',
              details: { pending_acknowledgements: ['untrusted', 'outside_window'] },
            },
          }),
      ),
      of({ payment_ref: item.ref, status: 'validated', notice_id: 4, score: 60, explanation: 'x', warning: null }),
    );
    expect(await service.validate(item, 4)).toBeTrue();
    // One confirmation for validating plus one for the risks.
    expect(dialog.confirm).toHaveBeenCalledTimes(2);
    expect(dialog.confirm.calls.mostRecent().args[0].title).toBe('Confirma el aviso antes de verificar');
    expect(api.validate.calls.argsFor(1)).toEqual([item.ref, { notice_id: 4, acknowledge_untrusted: true, acknowledge_warnings: true }]);
  });

  it('a risk that appears after the first confirmation asks again and keeps the earlier flag', async () => {
    dialog.confirm.and.resolveTo(true);
    const conflict = (code: string, pending: string[]) =>
      throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: code, message: 'x', details: { pending_acknowledgements: pending } } }));
    api.linkNotice.and.returnValues(
      conflict('PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED', ['needs_review']),
      conflict('PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED', ['account_not_configured']),
      of({ payment_ref: item.ref, status: 'validated' as const, notice_id: 4, score: null, explanation: null, warning: null }),
    );
    expect(await service.linkNotice({ id: 4, status: 'unassigned', received_at: null, amount: 50000 }, item)).toBeTrue();
    expect(api.linkNotice.calls.argsFor(2)).toEqual([4, item.ref, { acknowledge_untrusted: true, acknowledge_warnings: true }]);
  });

  it('acknowledgementPrompt names each pending risk and ignores other errors', () => {
    const prompt = acknowledgementPrompt('PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED', {
      pending_acknowledgements: ['outside_window', 'account_not_configured'],
    })!;
    expect(prompt.acks).toEqual({ acknowledge_warnings: true });
    expect(prompt.message).toContain('ventana de tiempo del pago');
    expect(prompt.message).toContain('cuenta que no está configurada');
    expect(acknowledgementPrompt('PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED', null)!.acks).toEqual({ acknowledge_untrusted: true });
    expect(acknowledgementPrompt('PAYVAL_NOTICE_ALREADY_USED', null)).toBeNull();
  });

  it('discardNotice sends the reason', async () => {
    dialog.prompt.and.resolveTo('Es de otra cuenta');
    api.discardNotice.and.returnValue(of({}));
    expect(await service.discardNotice({ id: 4, status: 'unassigned', received_at: null })).toBeTrue();
    expect(api.discardNotice).toHaveBeenCalledOnceWith(4, 'Es de otra cuenta');
  });
});
