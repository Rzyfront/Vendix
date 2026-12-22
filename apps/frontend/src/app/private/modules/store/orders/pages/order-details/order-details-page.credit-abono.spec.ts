import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';

/** QUI-1287 — abonar una venta a crédito combinando métodos de pago. */
describe('OrderDetailsPageComponent — abono a crédito con varios métodos', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const destroyRef = { onDestroy: () => () => undefined };
  const combined = {
    storePaymentMethodId: 1,
    methodType: 'cash',
    mode: 'contado',
    amount: 90000,
    amountReceived: 50000,
    installmentId: 31,
    legs: [
      { storePaymentMethodId: 1, methodType: 'cash', amount: 40000, amountReceived: 50000 },
      { storePaymentMethodId: 9, methodType: 'wompi', amount: 50000 },
    ],
    wompi: { subMethod: 'NEQUI', payload: { type: 'NEQUI', phone_number: '3000000000' } },
  };

  function page(response$: any, credit = true) {
    const self = Object.create(proto);
    Object.assign(self, {
      orderId: '5',
      destroyRef,
      order: signal<any>({ id: 5 }),
      isCreditOrder: signal(credit),
      isManualPayPending: signal(false),
      isProcessingAction: signal(false),
      showPayModal: signal(true),
      payModalError: signal<unknown>(null),
      verifyingPaymentId: signal<number | null>(null),
      abonoAttempt: null,
      MULTI_TENDER_COPY: {},
      ABONO_COPY: { PAY_CREDIT_EXCEEDS_BALANCE: 'El abono supera el saldo disponible.' },
      settingsFacade: { tipPolicy: signal({ manualEnabled: false }) },
      currencyService: { format: (n: number) => `$${n}` },
      toastService: jasmine.createSpyObj('toast', ['success', 'error', 'info']),
      loadData: jasmine.createSpy('loadData'),
      ordersService: {
        flowCreditPayment: jasmine.createSpy('flowCreditPayment').and.returnValue(response$),
        flowPayOrder: jasmine.createSpy('flowPayOrder').and.returnValue(response$),
        verifyOnlineAbono: jasmine.createSpy('verifyOnlineAbono').and.returnValue(response$),
      },
    });
    return self;
  }

  it('envía cada método con su monto, la cuota, el medio en línea y una clave de intento', () => {
    const self = page(
      of({
        payment: {},
        payment_recorded: true,
        online_payment: { payment_id: 8, amount: 50000, state: 'pending', next_action: null },
      }),
    );
    self.onPaymentSubmitted(combined);

    const [orderId, dto] = self.ordersService.flowCreditPayment.calls.mostRecent().args;
    expect(orderId).toBe('5');
    expect(dto.amount).toBe(90000);
    expect(dto.installment_id).toBe(31);
    expect(dto.payments).toEqual([
      { store_payment_method_id: 1, amount: 40000, amount_received: 50000 },
      { store_payment_method_id: 9, amount: 50000 },
    ]);
    expect(dto.wompi_payment_method).toEqual({ type: 'NEQUI', phone_number: '3000000000' });
    expect(dto.idempotency_key).toBeTruthy();
    expect(self.toastService.success).toHaveBeenCalled();
    expect(self.toastService.info.calls.mostRecent().args[0]).toContain('$50000 queda pendiente');
  });

  it('un abono solo en línea no se anuncia como pago registrado', () => {
    const self = page(
      of({
        payment: {},
        payment_recorded: false,
        online_payment: { payment_id: 8, amount: 50000, state: 'pending', next_action: null },
      }),
    );
    self.onPaymentSubmitted({ ...combined, legs: undefined, methodType: 'wompi' });
    expect(self.toastService.success).not.toHaveBeenCalled();
    expect(self.toastService.info).toHaveBeenCalled();
  });

  it('reintentar el mismo abono tras un error conserva la clave; otro monto la cambia', () => {
    const self = page(throwError(() => new Error('red')));
    const key = () =>
      self.ordersService.flowCreditPayment.calls.mostRecent().args[1].idempotency_key;
    self.onPaymentSubmitted(combined);
    const first = key();
    self.onPaymentSubmitted(combined);
    expect(key()).toBe(first);
    self.onPaymentSubmitted({ ...combined, amount: 80000 });
    expect(key()).not.toBe(first);
  });

  it('el cobro de contado no lleva clave de abono ni datos en línea', () => {
    const self = page(of({ payment: {} }), false);
    self.onPaymentSubmitted({ ...combined, wompi: undefined, installmentId: undefined });
    const dto = self.ordersService.flowPayOrder.calls.mostRecent().args[1];
    expect(dto.payments).toHaveSize(2);
    expect('idempotency_key' in dto).toBeFalse();
    expect('amount' in dto).toBeFalse();
    expect(self.ordersService.flowCreditPayment).not.toHaveBeenCalled();
  });

  it('«Verificar pago» recarga la orden solo cuando el estado ya es definitivo', () => {
    const pending = page(of({ state: 'pending' }));
    pending.verifyOnlineAbono(8);
    expect(pending.loadData).not.toHaveBeenCalled();
    expect(pending.verifyingPaymentId()).toBeNull();

    const approved = page(of({ state: 'succeeded' }));
    approved.verifyOnlineAbono(8);
    expect(approved.ordersService.verifyOnlineAbono).toHaveBeenCalledOnceWith(8);
    expect(approved.loadData).toHaveBeenCalled();
  });
});
