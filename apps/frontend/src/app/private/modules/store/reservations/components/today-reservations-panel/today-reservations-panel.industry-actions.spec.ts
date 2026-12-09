import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { TodayReservationsPanelComponent } from './today-reservations-panel.component';
import { ReservationsService } from '../../services/reservations.service';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { Booking, BookingStatus } from '../../interfaces/reservation.interface';

/** Hotfix agenda por industria: «Registrar» (llegada) del panel Hoy solo con servicios u hotelería. */
describe('TodayReservationsPanelComponent — check-in según la industria', () => {
  let checkIn: jasmine.Spy;

  let toastError: jasmine.Spy;
  let start: jasmine.Spy;

  const booking = (status: BookingStatus, extra: Partial<Booking> = {}): Booking =>
    ({
      id: 5,
      booking_number: 'R-5',
      status,
      product_id: 10,
      product: { id: 10, name: 'Corte' },
      date: '2026-12-09',
      start_time: '10:00',
      end_time: '11:00',
      ...extra,
    }) as unknown as Booking;

  const create = (industries: string[]) => {
    checkIn = jasmine.createSpy('checkInReservation').and.returnValue(of(booking('arriving')));
    toastError = jasmine.createSpy('error');
    start = jasmine.createSpy('startReservation').and.returnValue(of(booking('in_progress')));
    TestBed.configureTestingModule({
      imports: [TodayReservationsPanelComponent],
      providers: [
        { provide: ReservationsService, useValue: { checkInReservation: checkIn, startReservation: start } },
        { provide: ToastService, useValue: { success: () => undefined, error: toastError } },
        { provide: AuthFacade, useValue: { storeIndustries: signal(industries) } },
      ],
    }).overrideComponent(TodayReservationsPanelComponent, { set: { template: '' } });
    return TestBed.createComponent(TodayReservationsPanelComponent).componentInstance;
  };

  it('no ofrece «Registrar» en una tienda sin servicios ni hotelería ni lo envía', () => {
    const c = create(['retail', 'restaurant']);
    expect(c.canCheckIn(booking('confirmed'))).toBeFalse();
    c.quickCheckIn(booking('confirmed'), new Event('click'));
    expect(checkIn).not.toHaveBeenCalled();
  });

  it('una tienda de servicios (tienda 106) conserva «Registrar» llegada a la cola', () => {
    const c = create(['retail', 'restaurant', 'service']);
    expect(c.canCheckIn(booking('confirmed'))).toBeTrue();
    expect(c.canStart(booking('confirmed'))).toBeFalse();
    c.quickCheckIn(booking('confirmed'), new Event('click'));
    expect(checkIn).toHaveBeenCalledOnceWith(5);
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

  it('sin paso de llegada, la reserva confirmada se inicia directo desde el panel', () => {
    const c = create(['retail']);
    expect(c.canStart(booking('confirmed'))).toBeTrue();
    c.quickStart(booking('confirmed'), new Event('click'));
    expect(start).toHaveBeenCalledOnceWith(5);
  });

  it('sin paso de llegada, las reservas de estación, de consulta o con atención abierta no se inician desde el panel', () => {
    const c = create(['retail']);
    expect(c.canStart(booking('confirmed', { product: { id: 10, name: 'Cancha', requires_station: true } }))).toBeFalse();
    expect(c.canStart(booking('confirmed', { product_id: null, product: null }))).toBeFalse();
    expect(c.canStart(booking('confirmed', { product: { id: 10, name: 'Consulta', is_consultation: true } }))).toBeFalse();
    expect(c.canStart(booking('confirmed', { active_session_id: 9 }))).toBeFalse();
  });

  it('con hotelería la reserva confirmada sigue pasando por «Registrar» antes de «Iniciar»', () => {
    const c = create(['hospitality']);
    expect(c.canStart(booking('confirmed'))).toBeFalse();
    expect(c.canStart(booking('arriving'))).toBeTrue();
  });

  it('muestra el motivo cuando la API rechaza la llegada por industria', () => {
    const c = create(['service']);
    checkIn.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 403,
        error: { error_code: 'BOOKING_ARRIVAL_INDUSTRY_001', message: 'La industria de la tienda no permite registrar la llegada de una reserva (requiere Servicios u Hotelería)' },
      })),
    );
    c.quickCheckIn(booking('confirmed'), new Event('click'));
    expect(toastError).toHaveBeenCalledOnceWith(
      'La industria de la tienda no permite registrar la llegada de una reserva (requiere Servicios u Hotelería)',
    );
  });

  it('muestra el motivo cuando la API rechaza el inicio directo con código', () => {
    const c = create(['retail']);
    start.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 403, error: { error_code: 'STATION_INDUSTRY_001', message: 'x' } })),
    );
    c.quickStart(booking('confirmed'), new Event('click'));
    expect(toastError).toHaveBeenCalledOnceWith(
      'No disponible en tu industria. Estaciones de servicio aplica solo a tiendas de servicios.',
    );
  });
});
