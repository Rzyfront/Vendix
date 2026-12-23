import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { FormControl, FormGroup, Validators } from '@angular/forms';
import { of, throwError } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';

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
