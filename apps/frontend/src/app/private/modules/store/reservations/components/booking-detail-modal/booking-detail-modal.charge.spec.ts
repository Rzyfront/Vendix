import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { BookingDetailModalComponent } from './booking-detail-modal.component';
import { ReservationsService } from '../../services/reservations.service';
import { DataCollectionSubmissionsService } from '../../../data-collection/services/data-collection-submissions.service';
import { ServicePlansService } from '../../../products/services/service-plans.service';
import { ProductsService } from '../../../products/services/products.service';
import { ToastService } from '../../../../../../shared/components';
import { Booking, BookingDeposit, BookingPrepay } from '../../interfaces/reservation.interface';

/**
 * QUI-1166 — the station's deposit can be registered in person from the booking and when «Iniciar» is refused:
 * a rental minimum with «Registrar pago» (from the minimum up to the whole rental), a $0-rental deposit with
 * «Registrar anticipo».
 */
describe('BookingDetailModalComponent — anticipo de estación en persona (QUI-1166)', () => {
  const stationBooking = (extra: Partial<Booking> = {}): Booking =>
    ({
      id: 77,
      booking_number: 'R-77',
      product_id: 10,
      station_id: 3,
      status: 'pending',
      date: '2026-12-12',
      start_time: '19:00',
      end_time: '21:00',
      product: { id: 10, name: 'Cancha', requires_station: true },
      ...extra,
    }) as unknown as Booking;

  let sessionPost: jasmine.Spy;

  const create = (b: Booking) => {
    sessionPost = jasmine.createSpy('post').and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [BookingDetailModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: sessionPost } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ReservationsService,
          useValue: { getReservation: () => of(b), getProvidersForService: () => of([]) },
        },
        { provide: DataCollectionSubmissionsService, useValue: { getByBooking: () => of(null) } },
        { provide: ServicePlansService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined, warning: () => undefined } },
      ],
    }).overrideComponent(BookingDetailModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingDetailModalComponent);
    fixture.componentRef.setInput('booking', b);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  const rental = (over: Partial<BookingPrepay> = {}): BookingPrepay => ({
    paid_amount: 0,
    order_total: 400000,
    remaining: 200000,
    min_amount: 200000,
    payable_max: 400000,
    pending_request: null,
    ...over,
  });

  it('alquiler sin pagar: ofrece «Registrar pago»; con el mínimo pagado lo sigue ofreciendo por el saldo', () => {
    const unpaid = create(stationBooking({ prepay: rental() } as Partial<Booking>));
    expect(unpaid.canRegisterPrepay()).toBeTrue();
    expect(unpaid.canRegisterDeposit()).toBeFalse();

    TestBed.resetTestingModule();
    const minimumPaid = create(stationBooking({ prepay: rental({ paid_amount: 200000, remaining: 0, payable_max: 200000 }) } as Partial<Booking>));
    expect(minimumPaid.canRegisterPrepay()).toBeTrue();

    TestBed.resetTestingModule();
    const fullyPaid = create(stationBooking({ prepay: rental({ paid_amount: 400000, remaining: 0, payable_max: 0 }) } as Partial<Booking>));
    expect(fullyPaid.canRegisterPrepay()).toBeFalse();
  });

  it('alquiler $0 con anticipo exigido y sin recibir: ofrece «Registrar anticipo»', () => {
    const deposit: BookingDeposit = { required: 300000, received: 0, balance: 0, pending_request: null, decision_due_at: null };
    const c = create(stationBooking({ deposit } as Partial<Booking>));
    expect(c.canRegisterDeposit()).toBeTrue();
    expect(c.canRegisterPrepay()).toBeFalse();

    TestBed.resetTestingModule();
    const received = create(stationBooking({ deposit: { ...deposit, received: 300000, balance: 300000 } } as Partial<Booking>));
    expect(received.canRegisterDeposit()).toBeFalse();
  });

  it('«Iniciar» rechazado por falta de anticipo abre el cobro correspondiente', () => {
    const c = create(stationBooking({ prepay: rental() } as Partial<Booking>));
    sessionPost.and.returnValue(throwError(() => ({ error: { error_code: 'STATION_BOOKING_021', message: 'Falta el anticipo' } })));
    c.startBooking();
    expect(c.registerPaymentOpen()).toBeTrue();
    expect(c.registerKind()).toBe('prepay');

    TestBed.resetTestingModule();
    const deposit: BookingDeposit = { required: 300000, received: 0, balance: 0, pending_request: null, decision_due_at: null };
    const consumable = create(stationBooking({ deposit } as Partial<Booking>));
    sessionPost.and.returnValue(throwError(() => ({ error: { error_code: 'SERVICE_DEPOSIT_008', message: 'Falta el anticipo' } })));
    consumable.startBooking();
    expect(consumable.registerPaymentOpen()).toBeTrue();
    expect(consumable.registerKind()).toBe('deposit');
  });

  it('r3 P1-1: confirmada sin pago y «En sala»: ofrece «Registrar pago» y «Iniciar» rechazado por el 021 lo abre', () => {
    const c = create(stationBooking({ status: 'arriving', prepay: rental() } as Partial<Booking>));
    expect(c.canRegisterPrepay()).toBeTrue();
    sessionPost.and.returnValue(throwError(() => ({ error: { error_code: 'STATION_BOOKING_021', message: 'Falta el anticipo' } })));
    c.startBooking();
    expect(c.registerPaymentOpen()).toBeTrue();
    expect(c.registerKind()).toBe('prepay');
  });

  it('no regresión: atendiendo, en curso, cancelada o no asistió no ofrecen «Registrar pago»', () => {
    for (const status of ['attending', 'in_progress', 'cancelled', 'no_show'] as const) {
      TestBed.resetTestingModule();
      const c = create(stationBooking({ status, prepay: rental() } as Partial<Booking>));
      expect(c.canRegisterPrepay()).withContext(status).toBeFalse();
    }
  });

  it('no regresión: otro error de «Iniciar» y una reserva sin cobro no abren nada', () => {
    const c = create(stationBooking());
    expect(c.canRegisterPrepay()).toBeFalse();
    expect(c.canRegisterDeposit()).toBeFalse();
    sessionPost.and.returnValue(throwError(() => ({ error: { error_code: 'STATION_006', message: 'Otra cosa' } })));
    c.startBooking();
    expect(c.registerPaymentOpen()).toBeFalse();
  });

  describe('leyenda del anticipo (QUI-1283)', () => {
    const terms = { policy: 'required', leftover_policy: 'refund_or_credit', accumulates_consumption: true } as const;
    const deposit: BookingDeposit = { required: 50000, received: 0, balance: 0, pending_request: null, decision_due_at: null, terms };

    it('anticipo consumible: nombre, monto y sentido; con enlace abierto, el valor del enlace', () => {
      const c = create(stationBooking({ deposit } as Partial<Booking>));
      expect(c.depositLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo consumible', amount: 50000, purpose: 'para reservar' }));
      expect(c.prepayLegend()).toBeNull();

      TestBed.resetTestingModule();
      const pending_request = { payment_request_id: 1, amount: 60000, status: 'pending', expires_at: null };
      expect(create(stationBooking({ deposit: { ...deposit, pending_request } } as Partial<Booking>)).depositLegend()!.amount).toBe(60000);
    });

    it('anticipo opcional: nunca obligatorio', () => {
      const c = create(stationBooking({ deposit: { ...deposit, terms: { ...terms, policy: 'optional' } } } as Partial<Booking>));
      expect(c.depositLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo opcional', purpose: '' }));
    });

    it('reserva con precio: habla de saldo solo si queda', () => {
      const c = create(stationBooking({ prepay: rental() } as Partial<Booking>));
      expect(c.prepayLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo obligatorio', amount: 200000 }));
      expect(c.prepayLegend()!.text).toContain('el saldo lo paga después');

      TestBed.resetTestingModule();
      const paid = create(stationBooking({ prepay: rental({ paid_amount: 400000, remaining: 0, payable_max: 0 }) } as Partial<Booking>));
      expect(paid.prepayLegend()!.text).not.toContain('saldo');
    });

    it('sin anticipo o con la reserva cerrada no hay leyenda', () => {
      expect(create(stationBooking()).depositLegend()).toBeNull();
      TestBed.resetTestingModule();
      expect(create(stationBooking({ status: 'cancelled', deposit } as Partial<Booking>)).depositLegend()).toBeNull();
    });
  });
});
