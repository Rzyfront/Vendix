import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { BookingDetailModalComponent } from './booking-detail-modal.component';
import { ReservationsService } from '../../services/reservations.service';
import { DataCollectionSubmissionsService } from '../../../data-collection/services/data-collection-submissions.service';
import { ServicePlansService } from '../../../products/services/service-plans.service';
import { ProductsService } from '../../../products/services/products.service';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { Booking, BookingStatus } from '../../interfaces/reservation.interface';

/**
 * Hotfix agenda por industria: las acciones del modal de detalle siguen las
 * industrias activas de la tienda. «Check-in» es de hotelería; las acciones
 * del ciclo de la reserva (confirmar, cancelar, no asistió, reagendar,
 * iniciar, completar) siguen visibles en una tienda de servicios.
 */
describe('BookingDetailModalComponent — acciones según la industria de la tienda', () => {
  let checkIn: jasmine.Spy;

  const booking = (status: BookingStatus): Booking =>
    ({
      id: 91,
      booking_number: 'R-91',
      product_id: 10,
      status,
      date: '2026-12-12',
      start_time: '10:00',
      end_time: '11:00',
      product: { id: 10, name: 'Corte', requires_station: false },
      active_session_id: null,
    }) as unknown as Booking;

  const render = (industries: string[], status: BookingStatus) => {
    checkIn = jasmine.createSpy('checkInReservation').and.returnValue(of(booking('arriving')));
    TestBed.configureTestingModule({
      imports: [BookingDetailModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ReservationsService,
          useValue: { getReservation: () => of(booking(status)), getProvidersForService: () => of([]), checkInReservation: checkIn },
        },
        { provide: DataCollectionSubmissionsService, useValue: { getByBooking: () => of(null) } },
        { provide: ServicePlansService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined, warning: () => undefined } },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v), loadCurrency: () => Promise.resolve() } },
        { provide: MenuFilterService, useValue: { canSeeKey: () => ({ allowed: true }) } },
        {
          provide: AuthFacade,
          useValue: { userPermissions: signal(['store:reservations:read']), userRoles: signal([]), storeIndustries: signal(industries) },
        },
      ],
    });
    TestBed.overrideComponent(BookingDetailModalComponent, { set: { schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(BookingDetailModalComponent);
    fixture.componentRef.setInput('booking', booking(status));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    return { c: fixture.componentInstance, text };
  };

  it('no muestra «Check-in» en una tienda sin hotelería (retail, restaurant, service)', () => {
    const { c, text } = render(['retail', 'restaurant', 'service'], 'confirmed');
    expect(c.canCheckIn()).toBeFalse();
    expect(text).not.toContain('Check-in');
  });

  it('no registra el check-in aunque se invoque la acción sin hotelería', () => {
    const { c } = render(['service'], 'confirmed');
    c.checkIn();
    expect(checkIn).not.toHaveBeenCalled();
  });

  it('no muestra «Check-in» en una tienda sin industrias (por defecto retail)', () => {
    const { text } = render([], 'confirmed');
    expect(text).not.toContain('Check-in');
  });

  it('muestra «Check-in» en una tienda con hotelería y lo registra', () => {
    const { c, text } = render(['hospitality'], 'confirmed');
    expect(text).toContain('Check-in');
    c.checkIn();
    expect(checkIn).toHaveBeenCalledOnceWith(91);
  });

  it('muestra «Check-in» cuando hotelería es una de varias industrias', () => {
    const { text } = render(['service', 'hospitality'], 'confirmed');
    expect(text).toContain('Check-in');
  });

  it('una tienda de servicios conserva Cancelar, No asistió, Reagendar e Iniciar en una reserva confirmada', () => {
    const { text } = render(['service'], 'confirmed');
    for (const label of ['Cancelar', 'No asistió', 'Reagendar', 'Iniciar']) {
      expect(text).withContext(label).toContain(label);
    }
  });

  it('una tienda de servicios conserva Confirmar y Reagendar en una reserva pendiente', () => {
    const { text } = render(['service'], 'pending');
    expect(text).toContain('Confirmar');
    expect(text).toContain('Reagendar');
  });

  it('una tienda de servicios conserva Llamar a la silla e Iniciar con el cliente en sala', () => {
    const { text } = render(['service'], 'arriving');
    expect(text).toContain('Llamar a la silla');
    expect(text).toContain('Iniciar');
    expect(text).not.toContain('Check-in');
  });

  it('una tienda de servicios conserva Completar con la reserva en curso', () => {
    const { text } = render(['service'], 'in_progress');
    expect(text).toContain('Completar');
  });
});
