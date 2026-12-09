import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { TodayReservationsPanelComponent } from './today-reservations-panel.component';
import { ReservationsService } from '../../services/reservations.service';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { Booking, BookingStatus } from '../../interfaces/reservation.interface';

/** Hotfix agenda por industria: «Registrar» (check-in) del panel Hoy solo con hotelería. */
describe('TodayReservationsPanelComponent — check-in según la industria', () => {
  let checkIn: jasmine.Spy;

  const booking = (status: BookingStatus): Booking =>
    ({ id: 5, booking_number: 'R-5', status, date: '2026-12-09', start_time: '10:00', end_time: '11:00' }) as unknown as Booking;

  const create = (industries: string[]) => {
    checkIn = jasmine.createSpy('checkInReservation').and.returnValue(of(booking('arriving')));
    TestBed.configureTestingModule({
      imports: [TodayReservationsPanelComponent],
      providers: [
        { provide: ReservationsService, useValue: { checkInReservation: checkIn } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        { provide: AuthFacade, useValue: { storeIndustries: signal(industries) } },
      ],
    }).overrideComponent(TodayReservationsPanelComponent, { set: { template: '' } });
    return TestBed.createComponent(TodayReservationsPanelComponent).componentInstance;
  };

  it('no ofrece «Registrar» en una tienda sin hotelería ni lo envía', () => {
    const c = create(['retail', 'restaurant', 'service']);
    expect(c.canCheckIn(booking('confirmed'))).toBeFalse();
    c.quickCheckIn(booking('confirmed'), new Event('click'));
    expect(checkIn).not.toHaveBeenCalled();
  });

  it('ofrece «Registrar» en una tienda con hotelería', () => {
    const c = create(['hospitality']);
    expect(c.canCheckIn(booking('confirmed'))).toBeTrue();
    c.quickCheckIn(booking('confirmed'), new Event('click'));
    expect(checkIn).toHaveBeenCalledOnceWith(5);
  });

  it('una tienda de servicios conserva Iniciar y Completar', () => {
    const c = create(['service']);
    expect(c.canStart(booking('arriving'))).toBeTrue();
    expect(c.canComplete(booking('in_progress'))).toBeTrue();
  });
});
