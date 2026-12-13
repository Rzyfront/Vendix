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
import { Booking } from '../../interfaces/reservation.interface';

/** QUI-1190 — «Ir a la estación» from the booking detail when its station attention is open. */
describe('BookingDetailModalComponent — Ir a la estación (QUI-1190)', () => {
  let navigate: jasmine.Spy;
  let stationsVisible = true;
  beforeEach(() => (stationsVisible = true));

  const booking = (extra: Partial<Booking> = {}): Booking =>
    ({
      id: 77,
      booking_number: 'R-77',
      product_id: 10,
      station_id: 3,
      status: 'in_progress',
      date: '2026-12-12',
      start_time: '19:00',
      end_time: '21:00',
      product: { id: 10, name: 'Cancha', requires_station: true },
      ...extra,
    }) as unknown as Booking;

  const create = (listed: Booking, detail: Booking, permissions: string[] = ['store:reservations:read'], roles: string[] = [], realTemplate = false) => {
    navigate = jasmine.createSpy('navigate').and.returnValue(Promise.resolve(true));
    TestBed.configureTestingModule({
      imports: [BookingDetailModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: Router, useValue: { navigate } },
        { provide: ReservationsService, useValue: { getReservation: () => of(detail), getProvidersForService: () => of([]) } },
        { provide: DataCollectionSubmissionsService, useValue: { getByBooking: () => of(null) } },
        { provide: ServicePlansService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined, warning: () => undefined } },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v), loadCurrency: () => Promise.resolve() } },
        { provide: MenuFilterService, useValue: { canSeeKey: (key: string) => ({ allowed: key === 'orders_service_stations' && stationsVisible }) } },
        { provide: AuthFacade, useValue: { userPermissions: signal(permissions), userRoles: signal(roles), storeIndustries: signal(['service']) } },
      ],
    });
    if (realTemplate) {
      TestBed.overrideComponent(BookingDetailModalComponent, { set: { schemas: [NO_ERRORS_SCHEMA] } });
    } else {
      TestBed.overrideComponent(BookingDetailModalComponent, { set: { template: '' } });
    }
    const fixture = TestBed.createComponent(BookingDetailModalComponent);
    fixture.componentRef.setInput('booking', listed);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return { fixture, c: fixture.componentInstance };
  };

  it('shows the action when the detail carries an open session and opens that attention, closing the modal', () => {
    const { c } = create(booking(), booking({ active_session_id: 412 }));
    let closed = 0;
    c.closed.subscribe(() => closed++);
    expect(c.showStationAccess()).toBeTrue();
    c.goToStation();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/services/stations/session', 412]);
    expect(closed).toBe(1);
  });

  it('is hidden when the booking has no open session (not started, closed or charged)', () => {
    const { c } = create(booking(), booking({ active_session_id: null }));
    expect(c.showStationAccess()).toBeFalse();
    c.goToStation();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('is hidden for a user who cannot enter the stations module', () => {
    const { c } = create(booking(), booking({ active_session_id: 412 }), ['store:orders:read']);
    expect(c.showStationAccess()).toBeFalse();
  });

  it('is hidden when panel_ui hides the stations module even with the permission', () => {
    stationsVisible = false;
    const { c } = create(booking(), booking({ active_session_id: 412 }));
    expect(c.showStationAccess()).toBeFalse();
  });

  it('shows a non-actionable status instead of «Iniciar» when the session is open and the user cannot see the station', () => {
    stationsVisible = false;
    const { fixture } = create(booking({ status: 'confirmed' }), booking({ status: 'confirmed', active_session_id: 412 }), ['store:reservations:read'], [], true);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).not.toContain('Iniciar');
    expect(el.textContent).not.toContain('Ir a la estación');
    expect(el.querySelector('[data-testid="station-in-progress-note"]')?.textContent).toContain('En atención en la estación');
  });

  it('super admin always sees it', () => {
    const { c } = create(booking(), booking({ active_session_id: 412 }), [], ['super_admin']);
    expect(c.showStationAccess()).toBeTrue();
  });

  it('is hidden once the booking is finished', () => {
    const { c } = create(booking({ status: 'completed' }), booking({ status: 'completed', active_session_id: 412 }));
    expect(c.showStationAccess()).toBeFalse();
  });

  it('renders «Ir a la estación» in the footer and replaces «Iniciar» so the attention is not started twice', () => {
    const { fixture } = create(booking({ status: 'confirmed' }), booking({ status: 'confirmed', active_session_id: 412 }), ['store:reservations:read'], [], true);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Ir a la estación');
    expect(text).not.toContain('Iniciar');
    const button = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="go-to-station"]') as HTMLButtonElement;
    button.click();
    expect(navigate).toHaveBeenCalledWith(['/admin/services/stations/session', 412]);
  });

  it('keeps «Iniciar» and hides the new action while there is no open session', () => {
    const { fixture } = create(booking({ status: 'confirmed' }), booking({ status: 'confirmed', active_session_id: null }), ['store:reservations:read'], [], true);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Iniciar');
    expect(text).not.toContain('Ir a la estación');
  });
});
