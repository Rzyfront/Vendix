import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { FormControl, FormGroup, Validators } from '@angular/forms';
import { of, throwError } from 'rxjs';
import { cancelPaymentCopy, OrderDetailsPageComponent, wompiMoneyToReturn } from './order-details-page.component';

/** QUI-1359 — «Resolver manualmente» cuando consta que la pasarela ya devolvió. */
describe('OrderDetailsPageComponent — resolver un reembolso a mano', () => {
  function page() {
    const self = Object.create(OrderDetailsPageComponent.prototype);
    Object.assign(self, {
      showResolveRefundModal: signal(false),
      resolveRefundContext: signal<any>(null),
      resolveRefundForm: new FormGroup({
        target_state: new FormControl('completed', Validators.required),
        resolution_notes: new FormControl('', Validators.required),
        payout_reference: new FormControl(''),
        payout_channel: new FormControl(''),
      }),
    });
    return self;
  }
  const channel = (self: any) => self.resolveRefundForm.get('payout_channel').value;

  it('deja elegida la pasarela, y no la arrastra al siguiente reembolso', () => {
    const self = page();
    self.openResolveRefundModal({ id: 900, gateway_response: { gateway_reversed: true } });
    expect(channel(self)).toBe('gateway');
    self.closeResolveRefundModal();
    self.openResolveRefundModal({ id: 901, gateway_response: { awaiting_gateway: true } });
    expect(channel(self)).toBe('');
  });

  it('sin respuesta de pasarela el canal se elige a mano', () => {
    const self = page();
    self.openResolveRefundModal({ id: 902, gateway_response: null });
    expect(channel(self)).toBe('');
  });

  const submitWithError = (self: any, code: string, form: Record<string, string>, message = 'aviso') => {
    Object.assign(self, {
      orderId: '1', ERROR_COPY: {}, destroyRef: { onDestroy: () => () => undefined },
      isProcessingAction: signal(false),
      toastService: { error: jasmine.createSpy('error') },
      loadRefunds: jasmine.createSpy('loadRefunds'),
      ordersFlowService: {
        resolveRefund: () => throwError(() => new HttpErrorResponse({
          status: 409, error: { error_code: code, message },
        })),
      },
    });
    self.openResolveRefundModal({ id: 900, gateway_response: { awaiting_gateway: true } });
    self.resolveRefundForm.patchValue({ resolution_notes: 'Revisado', ...form });
    self.syncResolvePayoutValidators(form['target_state']);
    self.submitResolveRefund();
  };

  it('si al consultarla la pasarela ya devolvió, cierra el formulario y recarga el historial', () => {
    const self = page();
    submitWithError(self, 'REFUND_GATEWAY_REVERSED_001', { target_state: 'failed' });
    expect(self.toastService.error).toHaveBeenCalled();
    expect(self.showResolveRefundModal()).toBeFalse();
    expect(self.loadRefunds).toHaveBeenCalledTimes(1);
  });

  it('al completarlo vuelve a consultar si falta su nota crédito', () => {
    const self = page();
    Object.assign(self, {
      orderId: '1', destroyRef: { onDestroy: () => () => undefined }, isProcessingAction: signal(false),
      orderRefunds: signal<any[]>([]), toastService: { success: jasmine.createSpy('success') },
      loadRefunds: jasmine.createSpy('loadRefunds'), loadRefundCoverage: jasmine.createSpy('loadRefundCoverage'),
      ordersFlowService: { resolveRefund: () => of({ id: 900, state: 'completed' }) },
    });
    self.openResolveRefundModal({ id: 900, gateway_response: { gateway_reversed: true } });
    self.resolveRefundForm.patchValue({ resolution_notes: 'Revisado', payout_reference: 'COMP-1' });
    self.submitResolveRefund();
    expect(self.loadRefundCoverage).toHaveBeenCalledTimes(1);
  });

  it('durante la espera muestra cuánto falta y deja el formulario abierto', () => {
    const self = page();
    submitWithError(self, 'REFUND_GATEWAY_WAIT_001', { target_state: 'failed' },
      'Wompi todavía puede confirmar esta devolución. Faltan 7 minutos.');
    expect(self.toastService.error).toHaveBeenCalledOnceWith(jasmine.stringContaining('Faltan 7 minutos'));
    expect(self.showResolveRefundModal()).toBeTrue();
  });

  it('avisa en el pago que Wompi ya anuló, mientras siga contando como recibido', () => {
    const self = page();
    const payment = (state: string, void_noticed_at?: string) => ({ state, gateway_response: { void_noticed_at } });
    expect(self.isVoidedByGateway(payment('succeeded', '2026-12-22T10:00:00Z'))).toBeTrue();
    expect(self.isVoidedByGateway(payment('refunded', '2026-12-22T10:00:00Z'))).toBeFalse();
    expect(self.isVoidedByGateway(payment('succeeded'))).toBeFalse();
    expect(self.isVoidedByGateway({ state: 'succeeded' })).toBeFalse();
  });

  it('si la pasarela dice que el pago sigue aprobado, avisa y deja el formulario abierto para cambiar', () => {
    const self = page();
    submitWithError(self, 'REFUND_GATEWAY_STILL_APPROVED_001', {
      target_state: 'completed', payout_channel: 'gateway', payout_reference: 'COMP-1',
    });
    expect(self.toastService.error).toHaveBeenCalledOnceWith(jasmine.stringContaining('sigue aprobado'));
    expect(self.showResolveRefundModal()).toBeTrue();
  });
});

describe('OrderDetailsPageComponent — devolución pendiente de una venta cancelada', () => {
  const OPEN = { id: 900, state: 'processing', gateway_response: { manual_payout_required: true } };
  function page(answer: any, state = 'cancelled') {
    const self = Object.create(OrderDetailsPageComponent.prototype);
    Object.assign(self, {
      orderId: '1', order: signal<any>({ state }), isProcessingAction: signal(false),
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('toast', ['success', 'warning', 'error']),
      loadRefunds: jasmine.createSpy('loadRefunds'), loadRefundCoverage: jasmine.createSpy('loadRefundCoverage'),
      loadData: jasmine.createSpy('loadData'),
      ordersFlowService: { retryGatewayRefund: jasmine.createSpy('retry').and.returnValue(answer) },
    });
    return self;
  }

  it('solo ofrece pedirla otra vez si la orden está cancelada y la pasarela aún no devolvió', () => {
    const self = page(of({}));
    const can = (over: any) => self.canRetryGatewayRefund({ ...OPEN, ...over });
    expect(can({})).toBeTrue();
    expect(can({ gateway_response: { awaiting_gateway: true } })).toBeTrue();
    expect(can({ gateway_response: { manual_payout_required: true, gateway_reversed: true } })).toBeFalse();
    expect(can({ gateway_response: { manual_payout_required: true, gateway_cannot_return: true } })).toBeFalse();
    expect(can({ gateway_response: null })).toBeFalse();
    expect(can({ state: 'completed' })).toBeFalse();
    expect(page(of({}), 'delivered').canRetryGatewayRefund(OPEN)).toBeFalse();
  });

  it('mientras el dinero siga sin devolverse no se puede marcar «Fallido»', () => {
    const owes = (gateway_response: any, state = 'cancelled') =>
      page(of({}), state).owesCancelledSale({ ...OPEN, gateway_response });
    expect(owes({ manual_payout_required: true })).toBeTrue();
    expect(owes({ manual_payout_required: true, gateway_cannot_return: true })).toBeTrue();
    expect(owes({ awaiting_gateway: true })).toBeTrue();
    expect(owes({ awaiting_gateway: true }, 'delivered')).toBeFalse();
    expect(owes(null)).toBeFalse();
    expect(page(of({})).owesCancelledSale(null)).toBeFalse();
  });

  it('dice si la devolvió o si todavía no confirma, y recarga el historial', () => {
    const done = page(of({ id: 900, state: 'completed' }));
    done.retryGatewayRefund(OPEN);
    expect(done.ordersFlowService.retryGatewayRefund).toHaveBeenCalledOnceWith('1', '900');
    expect(done.toastService.success).toHaveBeenCalledTimes(1);
    expect(done.loadData).toHaveBeenCalledTimes(1);

    const waiting = page(of({ id: 900, state: 'processing' }));
    waiting.retryGatewayRefund(OPEN);
    expect(waiting.toastService.success).not.toHaveBeenCalled();
    expect(waiting.toastService.warning).toHaveBeenCalledTimes(1);
    expect(waiting.loadRefunds).toHaveBeenCalledTimes(1);
  });

  it('si la rechaza otra vez, muestra el porqué y deja volver a intentarlo', () => {
    const self = page(throwError(() => new HttpErrorResponse({
      status: 409, error: { error_code: 'REFUND_CANCELLED_REJECTED_001', message: 'x' },
    })));
    self.retryGatewayRefund(OPEN);
    expect(self.toastService.error).toHaveBeenCalledOnceWith(
      jasmine.stringContaining('no devolvió el dinero'), undefined, 10000,
    );
    expect(self.isProcessingAction()).toBeFalse();
    expect(self.loadRefunds).toHaveBeenCalledTimes(1);
  });

  it('pide confirmación antes de volver a pedir el dinero', async () => {
    const self = page(of({ id: 900, state: 'completed' }));
    self.dialogService = { confirm: jasmine.createSpy('confirm').and.returnValues(Promise.resolve(false), Promise.resolve(true)) };
    await self.confirmRetryGatewayRefund(OPEN);
    expect(self.ordersFlowService.retryGatewayRefund).not.toHaveBeenCalled();
    await self.confirmRetryGatewayRefund(OPEN);
    expect(self.ordersFlowService.retryGatewayRefund).toHaveBeenCalledTimes(1);
  });

  it('un segundo clic mientras responde no la pide otra vez', () => {
    const self = page(of({}));
    self.isProcessingAction.set(true);
    self.retryGatewayRefund(OPEN);
    expect(self.ordersFlowService.retryGatewayRefund).not.toHaveBeenCalled();
  });

  it('al cancelar cuenta solo lo cobrado por Wompi que sigue vigente', () => {
    const pay = (state: string, amount: any, type: string) =>
      ({ state, amount, store_payment_method: { system_payment_method: { type } } });
    expect(wompiMoneyToReturn({ payments: [
      pay('succeeded', '60000.00', 'wompi'), pay('failed', 60000, 'wompi'), pay('succeeded', 40000, 'cash'),
    ] } as any)).toBe(60000);
    expect(wompiMoneyToReturn(null)).toBe(0);
  });
});

describe('«Cancelar pago» avisa que también se quita la propina', () => {
  it('solo cuando la orden la tiene', () => {
    for (const state of ['shipped', 'delivered', 'processing']) {
      expect(cancelPaymentCopy(state, '5000.00').confirm).toContain('También se quitará la propina');
      for (const none of [0, '0.00', null, undefined]) {
        expect(cancelPaymentCopy(state, none).confirm).not.toContain('propina');
      }
    }
  });

  it('en una venta a crédito no, porque allí la propina se conserva', () => {
    expect(cancelPaymentCopy('delivered', '5000.00', '2').confirm).not.toContain('propina');
    expect(cancelPaymentCopy('delivered', '5000.00', '1').confirm).toContain('propina');
  });
});
