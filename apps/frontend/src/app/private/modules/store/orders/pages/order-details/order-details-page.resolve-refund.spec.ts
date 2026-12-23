import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { FormControl, FormGroup, Validators } from '@angular/forms';
import { throwError } from 'rxjs';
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

  it('si al consultarla la pasarela ya devolvió, cierra el formulario y recarga el historial', () => {
    const self = page();
    Object.assign(self, {
      orderId: '1', ERROR_COPY: {}, destroyRef: { onDestroy: () => () => undefined },
      isProcessingAction: signal(false),
      toastService: { error: jasmine.createSpy('error') },
      loadRefunds: jasmine.createSpy('loadRefunds'),
      ordersFlowService: {
        resolveRefund: () => throwError(() => new HttpErrorResponse({
          status: 409, error: { error_code: 'REFUND_GATEWAY_REVERSED_001', message: 'ya devolvió' },
        })),
      },
    });
    self.openResolveRefundModal({ id: 900, gateway_response: { awaiting_gateway: true } });
    self.resolveRefundForm.patchValue({ target_state: 'failed', resolution_notes: 'No aparece' });
    self.syncResolvePayoutValidators('failed');
    self.submitResolveRefund();
    expect(self.toastService.error).toHaveBeenCalled();
    expect(self.showResolveRefundModal()).toBeFalse();
    expect(self.loadRefunds).toHaveBeenCalledTimes(1);
  });
});
