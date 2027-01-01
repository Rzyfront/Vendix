import { HttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { RegisterPrepayDialogComponent } from './register-prepay-dialog.component';
import { ReservationsService } from '../../../services/reservations.service';
import { ConsultationsService } from '../../../../consultations/services/consultations.service';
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
  const setup = (posted: object, booking$ = of({ data: { id: 77, order_id: 88 } })) => {
    const ticket = jasmine.createSpyObj('ticket', { afterCharge: Promise.resolve(), offer: undefined });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: HttpClient,
          useValue: { get: () => booking$, post: () => of({ data: posted }), patch: () => of({ data: posted }) },
        },
        { provide: SaleTicketAutoPrintService, useValue: ticket },
      ],
    });
    return { service: TestBed.inject(ReservationsService), ticket };
  };
  const pay = { store_payment_method_id: 4 } as never;
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it('«Registrar pago» pide el ticket de la orden cobrada; el anticipo no', () => {
    const { service, ticket } = setup({ order_id: 88 }, throwError(() => new Error('no se relee')));
    service.registerBookingDeposit(77, {} as never).subscribe();
    expect(ticket.afterCharge).not.toHaveBeenCalled();
    service.registerPrepayPayment(77, pay).subscribe();
    expect(ticket.afterCharge).toHaveBeenCalledOnceWith(88, {});
  });

  it('antes de la visita el cobro no factura: el ticket no espera la factura', () => {
    const { service, ticket } = setup({ order_id: 88, invoice: false });
    service.registerPrepayPayment(77, pay).subscribe();
    expect(ticket.afterCharge).toHaveBeenCalledOnceWith(88, { invoice: false });
  });

  it('«Completar» pide el ticket solo si el anticipo pagó la orden', () => {
    const paid = setup({ id: 77, order_id: 88, deposit_order_id: 88 });
    paid.service.completeReservation(77).subscribe();
    expect(paid.ticket.afterCharge).toHaveBeenCalledOnceWith(88);

    TestBed.resetTestingModule();
    const other = setup({ id: 77, order_id: 88 });
    other.service.completeReservation(77).subscribe();
    expect(other.ticket.afterCharge).not.toHaveBeenCalled();
  });

  it('completar la consulta también', () => {
    const { ticket } = setup({ deposit_order_id: 88 });
    TestBed.inject(ConsultationsService).complete(77).subscribe();
    expect(ticket.afterCharge).toHaveBeenCalledOnceWith(88);
  });

  it('un cobro repetido responde sin la orden: se relee la reserva', async () => {
    const { service, ticket } = setup({});
    service.registerPrepayPayment(77, pay).subscribe();
    await settle();
    expect(ticket.afterCharge).toHaveBeenCalledOnceWith(88);
    expect(ticket.offer).not.toHaveBeenCalled();
  });

  it('si tampoco se puede releer la reserva, avisa con opción de reimprimir', async () => {
    const { service, ticket } = setup({}, throwError(() => new Error('sin red')));
    service.registerPrepayPayment(77, pay).subscribe();
    await settle();
    expect(ticket.afterCharge).not.toHaveBeenCalled();
    expect(ticket.offer).toHaveBeenCalledTimes(1);
  });
});
