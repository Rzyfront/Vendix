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
import { Booking, ProviderDateInfo, ServiceProvider } from '../../interfaces/reservation.interface';

/** QUI-972 — reschedule when the current professional cannot take the booking. */
describe('BookingDetailModalComponent — reschedule provider fallback (QUI-972)', () => {
  const ana = { id: 5, display_name: 'Ana', is_active: true } as ServiceProvider;
  const laura = { id: 6, display_name: 'Laura', is_active: true } as ServiceProvider;

  const day = (date: string, extra: Partial<ProviderDateInfo> = {}): ProviderDateInfo => ({
    date,
    day_of_week: 1,
    has_schedule: true,
    booking_count: 0,
    bookings: [],
    ...extra,
  });

  const booking = (provider: Partial<Booking['provider']> & { id: number }): Booking =>
    ({
      id: 99,
      product_id: 10,
      provider_id: provider.id,
      provider,
      status: 'confirmed',
      date: '2026-12-10',
      start_time: '09:00',
      end_time: '10:00',
      product: { id: 10, name: 'Corte', booking_mode: 'provider_required' },
    }) as unknown as Booking;

  let providerDates: jasmine.Spy;
  let reschedule: jasmine.Spy;

  const create = (b: Booking, providers: ServiceProvider[], datesByProvider: Record<number, ProviderDateInfo[]>) => {
    providerDates = jasmine
      .createSpy('getProviderDates')
      .and.callFake((providerId: number) => of(datesByProvider[providerId] ?? []));
    reschedule = jasmine.createSpy('rescheduleReservation').and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [BookingDetailModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ReservationsService,
          useValue: {
            getProviderDates: providerDates,
            getProvidersForService: () => of(providers),
            getAvailability: () =>
              of([{ date: '2026-12-10', start_time: '11:00', end_time: '12:00', available_providers: [], total_available: 1 }]),
            getReservation: () => of(null),
            rescheduleReservation: reschedule,
          },
        },
        { provide: DataCollectionSubmissionsService, useValue: { getByBooking: () => of(null) } },
        { provide: ServicePlansService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined, warning: () => undefined } },
      ],
    }).overrideComponent(BookingDetailModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingDetailModalComponent);
    fixture.componentRef.setInput('booking', b);
    fixture.detectChanges();
    const c = fixture.componentInstance;
    c.startReschedule();
    return c;
  };

  it('H1: an inactive professional with one other active professional shows the notice AND the picker', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: false }), [laura], {});

    expect(c.providerIssue()).toBe('inactive');
    expect(c.providerIssueMessage()).toBe('Ana está inactivo');
    expect(c.showProviderPicker()).toBeTrue();
    expect(c.alternativeProviders().map((p) => p.id)).toEqual([6]);
    expect(providerDates).not.toHaveBeenCalled();
  });

  it('H2: blocks without usable slots for the service say so and offer another professional', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: true }), [ana, laura], {
      5: [day('2026-12-07', { available_slot_count: 0 }), day('2026-12-08', { available_slot_count: 0 })],
    });

    expect(c.providerIssue()).toBe('no_slots');
    expect(c.providerIssueMessage()).toBe(
      'Ana no tiene horarios disponibles para este servicio en los próximos 30 días',
    );
    expect(c.dates()).toEqual([]);
    expect(c.showProviderPicker()).toBeTrue();
  });

  it('keeps "no tiene horario configurado" when there are no blocks at all', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: true }), [ana, laura], {
      5: [day('2026-12-07', { has_schedule: false, available_slot_count: 0 })],
    });

    expect(c.providerIssue()).toBe('no_schedule');
    expect(c.providerIssueMessage()).toBe('Ana no tiene horario configurado');
  });

  it('tells what to do when no other professional exists', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: true }), [ana], {
      5: [day('2026-12-07', { has_schedule: false, available_slot_count: 0 })],
    });

    expect(c.showProviderPicker()).toBeFalse();
    expect(c.providerIssueHint()).toContain('Configura su horario en Reservas → Configuración de horarios');
  });

  it('H3: after switching, the picker stays with the target named and the user can switch back', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: true }), [ana, laura], {
      5: [day('2026-12-07', { available_slot_count: 0 })],
      6: [day('2026-12-10', { available_slot_count: 3 }), day('2026-12-11', { available_slot_count: 0 })],
    });

    c.selectRescheduleProvider(6);

    expect(c.providerIssue()).toBeNull();
    expect(c.switchedProvider()).toBeTrue();
    expect(c.showProviderPicker()).toBeTrue();
    expect(c.rescheduleProviderName()).toBe('Laura');
    expect(c.dates().map((d) => d.date)).toEqual(['2026-12-10']);

    c.selectRescheduleProvider(5);
    expect(c.providerIssue()).toBe('no_slots');
    expect(c.showProviderPicker()).toBeTrue();
  });

  it('a professional with free slots keeps the normal flow and reschedules without provider_id', () => {
    const c = create(booking({ id: 5, display_name: 'Ana', is_active: true }), [ana, laura], {
      5: [day('2026-12-10', { available_slot_count: 2 })],
    });

    expect(c.providerIssue()).toBeNull();
    expect(c.showProviderPicker()).toBeFalse();
    expect(c.selectedDate()).toBe('2026-12-10');

    c.selectSlot(c.slots()[0]);
    c.submitReschedule();
    expect(reschedule).toHaveBeenCalled();
    expect(reschedule.calls.mostRecent().args[1].provider_id).toBeUndefined();
  });
});
