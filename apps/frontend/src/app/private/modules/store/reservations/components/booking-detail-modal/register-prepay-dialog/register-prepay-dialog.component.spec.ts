import { HttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { RegisterPrepayDialogComponent } from './register-prepay-dialog.component';
import { ReservationsService } from '../../../services/reservations.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { PaymentMethodsService } from '../../../../settings/payments/services/payment-methods.service';
import { ToastService } from '../../../../../../../shared/components';
import { BookingPrepay } from '../../../interfaces/reservation.interface';

/**
 * QUI-1166 — «Registrar pago» takes from the minimum still missing up to what the order owes of the rental;
 * `kind="deposit"` is «Registrar anticipo» (consumable deposit of a $0 rental, no cap).
 */
describe('RegisterPrepayDialogComponent — rango del anticipo (QUI-1166)', () => {
  let prepayPayment: jasmine.Spy;
  let depositPayment: jasmine.Spy;

  const create = (inputs: Record<string, unknown>) => {
    prepayPayment = jasmine.createSpy('registerPrepayPayment').and.returnValue(of({ paid_amount: 0, fully_paid: false }));
    depositPayment = jasmine.createSpy('registerBookingDeposit').and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [RegisterPrepayDialogComponent],
      providers: [
        { provide: ReservationsService, useValue: { registerPrepayPayment: prepayPayment, registerBookingDeposit: depositPayment } },
        {
          provide: PaymentMethodsService,
          useValue: {
            getStorePaymentMethods: () =>
              of({ data: [{ id: 4, display_name: 'Efectivo', system_payment_method: { type: 'cash' } }] }),
          },
        },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
      ],
    }).overrideComponent(RegisterPrepayDialogComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(RegisterPrepayDialogComponent);
    fixture.componentRef.setInput('bookingId', 77);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    const c = fixture.componentInstance;
    c.onOpen();
    return c;
  };

  const prepay = (over: Partial<BookingPrepay> = {}): BookingPrepay => ({
    paid_amount: 0,
    order_total: 400000,
    remaining: 200000,
    min_amount: 200000,
    payable_max: 400000,
    pending_request: null,
    ...over,
  });

  it('pago del alquiler: acepta del mínimo al total y envía el valor elegido', () => {
    const c = create({ prepay: prepay() });
    expect(c.amount()).toBe(200000);
    c.amount.set(150000);
    expect(c.canSubmit()).toBeFalse();
    c.amount.set(450000);
    expect(c.canSubmit()).toBeFalse();
    c.amount.set(300000);
    expect(c.canSubmit()).toBeTrue();

    c.submit();
    expect(prepayPayment).toHaveBeenCalledWith(77, jasmine.objectContaining({ store_payment_method_id: 4, amount: 300000 }));
    expect(depositPayment).not.toHaveBeenCalled();
  });

  it('mínimo ya pagado: propone el saldo del alquiler', () => {
    const c = create({ prepay: prepay({ paid_amount: 200000, remaining: 0, payable_max: 200000 }) });
    expect(c.amount()).toBe(200000);
    expect(c.canSubmit()).toBeTrue();
  });

  it('no regresión: un cobro sin `payable_max` (respuesta anterior) sigue topado en lo pendiente', () => {
    const c = create({ prepay: { paid_amount: 0, order_total: 100000, remaining: 50000, pending_request: null } });
    c.amount.set(60000);
    expect(c.canSubmit()).toBeFalse();
    c.amount.set(50000);
    expect(c.canSubmit()).toBeTrue();
  });

  it('«Registrar anticipo»: exige lo que falta del anticipo, sin tope, y usa el endpoint del anticipo', () => {
    const c = create({ kind: 'deposit', deposit: { required: 300000, received: 100000, balance: 100000, pending_request: null, decision_due_at: null } });
    expect(c.remaining()).toBe(200000);
    expect(c.amount()).toBe(200000);

    // The shared payment modal validates and emits the registered deposit, bank account included.
    c.submitDeposit({ amount: 500000, method: 'bank_transfer', store_payment_method_id: 4, bank_account_id: 9, request_id: 'req-1' });
    expect(depositPayment).toHaveBeenCalledWith(77, {
      amount: 500000,
      method: 'bank_transfer',
      store_payment_method_id: 4,
      bank_account_id: 9,
      request_id: 'req-1',
    });
    expect(prepayPayment).not.toHaveBeenCalled();
  });
});

describe('ReservationsService — ticket al registrar el pago de una reserva', () => {
  it('«Registrar pago» pide el ticket de la orden de la reserva; el anticipo no', () => {
    const ticket = jasmine.createSpy('afterCharge');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: HttpClient,
          useValue: { get: () => of({ data: { id: 77, order_id: 88 } }), post: () => of({ data: {} }) },
        },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: ticket } },
      ],
    });
    const service = TestBed.inject(ReservationsService);
    service.registerBookingDeposit(77, {} as never).subscribe();
    expect(ticket).not.toHaveBeenCalled();
    service.registerPrepayPayment(77, { store_payment_method_id: 4 } as never).subscribe();
    expect(ticket).toHaveBeenCalledOnceWith(88);
  });
});
