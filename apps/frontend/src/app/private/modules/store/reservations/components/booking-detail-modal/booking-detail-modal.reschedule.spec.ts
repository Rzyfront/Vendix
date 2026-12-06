import { TestBed } from '@angular/core/testing';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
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

  it('QUI-1123 pulido: a 2-day tour reads its return day and days; a 1 h booking stays as today', () => {
    const tour = { ...booking({ id: 6, display_name: 'Laura', is_active: true }), end_date: '2026-12-12T00:00:00.000Z', end_time: '09:00' } as Booking;
    expect(create(tour, [laura], {}).multiDaySpan()).toEqual({
      range: '10 dic 9:00 a. m. → 12 dic 9:00 a. m.',
      duration: '2 días',
      end: '12 dic 9:00 a. m.',
    });
    TestBed.resetTestingModule();
    expect(create(booking({ id: 6, display_name: 'Laura', is_active: true }), [laura], {}).multiDaySpan()).toBeNull();
  });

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

  /**
   * Ticket B (agenda híbrida): as a receptionist rescheduling a hybrid booking
   * without a professional, I see the free hours of the service (no professional
   * filter) and I may pick a professional, whose agenda is then used.
   */
  const hybridWithoutProvider = (): Booking =>
    ({
      ...booking({ id: 0 }),
      provider_id: null,
      provider: null,
      product: { id: 10, name: 'Masaje', booking_mode: 'hybrid' },
    }) as unknown as Booking;

  it('Ticket B: a hybrid booking without professional offers «Sin profesional» and the professionals', () => {
    const c = create(hybridWithoutProvider(), [ana, laura], { 5: [day('2026-12-10', { available_slot_count: 2 })] });

    expect(c.isHybrid()).toBeTrue();
    expect(c.showProviderPicker()).toBeTrue();
    expect(c.rescheduleProviderId()).toBeNull();
    // Without a professional the dates are not read from anyone's agenda.
    expect(providerDates).not.toHaveBeenCalled();
    expect(c.dates().length).toBeGreaterThan(0);
  });

  it('Ticket B: picking a professional in a hybrid booking reads their agenda and sends them', () => {
    const c = create(hybridWithoutProvider(), [ana, laura], { 5: [day('2026-12-10', { available_slot_count: 2 })] });

    c.selectRescheduleProvider(5);
    expect(providerDates).toHaveBeenCalledWith(5, jasmine.any(String), jasmine.any(String), 10, 99);
    c.selectSlot(c.slots()[0]);
    c.submitReschedule();
    expect(reschedule.calls.mostRecent().args[1].provider_id).toBe(5);

    c.selectRescheduleProvider(null);
    expect(c.rescheduleProviderId()).toBeNull();
  });
});

/**
 * QUI-1100 — «Reagendar» from the booking detail: the booking's own day stays
 * selectable and its current time shows as «Actual»; picking it again is not a
 * reschedule; a refusal shows the server's reason.
 */
describe('BookingDetailModalComponent — reschedule keeps the current time (QUI-1100)', () => {
  const ana = { id: 5, display_name: 'Ana', is_active: true } as ServiceProvider;

  const iso = (offsetDays: number): string => {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const day = (date: string, extra: Partial<ProviderDateInfo> = {}): ProviderDateInfo => ({
    date,
    day_of_week: 1,
    has_schedule: true,
    booking_count: 0,
    bookings: [],
    ...extra,
  });
  const slotOn = (date: string, start: string, end: string) => ({
    date,
    start_time: start,
    end_time: end,
    available_providers: [],
    total_available: 1,
  });
  const booking = (date: string): Booking =>
    ({
      id: 99,
      product_id: 10,
      provider_id: 5,
      provider: ana,
      status: 'confirmed',
      date: `${date}T00:00:00.000Z`,
      start_time: '08:00',
      end_time: '09:00',
      product: { id: 10, name: 'Tour', booking_mode: 'provider_required' },
    }) as unknown as Booking;

  let providerDates: jasmine.Spy;
  let availability: jasmine.Spy;
  let reschedule: jasmine.Spy;
  let toast: { success: jasmine.Spy; error: jasmine.Spy; info: jasmine.Spy; warning: jasmine.Spy };

  const create = (b: Booking, dates: ProviderDateInfo[], rescheduleResult = of({}) as any) => {
    providerDates = jasmine.createSpy('getProviderDates').and.returnValue(of(dates));
    availability = jasmine
      .createSpy('getAvailability')
      .and.callFake((_p: number, date: string) =>
        of([slotOn(date, '08:00', '09:00'), slotOn(date, '10:00', '11:00')]),
      );
    reschedule = jasmine.createSpy('rescheduleReservation').and.returnValue(rescheduleResult);
    toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
      warning: jasmine.createSpy('warning'),
    };
    TestBed.configureTestingModule({
      imports: [BookingDetailModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ReservationsService,
          useValue: {
            getProviderDates: providerDates,
            getProvidersForService: () => of([ana]),
            getAvailability: availability,
            getReservation: () => of(null),
            rescheduleReservation: reschedule,
          },
        },
        { provide: DataCollectionSubmissionsService, useValue: { getByBooking: () => of(null) } },
        { provide: ServicePlansService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ToastService, useValue: toast },
      ],
    }).overrideComponent(BookingDetailModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingDetailModalComponent);
    fixture.componentRef.setInput('booking', b);
    fixture.detectChanges();
    const c = fixture.componentInstance;
    c.startReschedule();
    return c;
  };

  it('asks the day counts without the booking itself and opens on its own day with the time marked «Actual»', () => {
    const own = iso(5);
    const c = create(booking(own), [day(iso(2), { available_slot_count: 3 }), day(own, { available_slot_count: 1 })]);

    expect(providerDates.calls.mostRecent().args[4]).toBe(99);
    expect(c.selectedDate()).toBe(own);
    expect(availability.calls.mostRecent().args[6]).toBe(99);
    const [current, other] = c.slots();
    expect(c.isCurrentSlot(current)).toBeTrue();
    expect(c.isCurrentSlot(other)).toBeFalse();
  });

  it('a booking after the 30-day window still offers its own day', () => {
    const own = iso(45);
    const c = create(booking(own), [day(iso(2), { available_slot_count: 3 })]);

    expect(c.dates().map((d) => d.date)).toEqual([iso(2), own]);
    expect(c.selectedDate()).toBe(own);
    expect(c.providerIssue()).toBeNull();
  });

  it('picking the current time again does not call the server', () => {
    const own = iso(5);
    const c = create(booking(own), [day(own, { available_slot_count: 2 })]);

    c.selectSlot(c.slots().find((s) => s.start_time === '08:00')!);
    c.submitReschedule();

    expect(reschedule).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith('La reserva ya está en ese horario. No se hicieron cambios.');
    expect(c.rescheduling()).toBeFalse();
  });

  it('another time still reschedules (regression)', () => {
    const own = iso(5);
    const c = create(booking(own), [day(own, { available_slot_count: 2 })]);

    c.selectSlot(c.slots().find((s) => s.start_time === '10:00')!);
    c.submitReschedule();

    expect(reschedule).toHaveBeenCalledWith(99, { date: own, start_time: '10:00', end_time: '11:00' });
    expect(toast.success).toHaveBeenCalledWith('Reserva reagendada exitosamente');
  });

  it('a refused reschedule shows the reason the server gave', () => {
    const own = iso(5);
    const refused = throwError(
      () =>
        new HttpErrorResponse({
          status: 400,
          error: { message: 'El profesional seleccionado no está disponible en ese horario' },
        }),
    );
    const c = create(booking(own), [day(own, { available_slot_count: 2 })], refused);

    c.selectSlot(c.slots().find((s) => s.start_time === '10:00')!);
    c.submitReschedule();

    expect(toast.error).toHaveBeenCalledWith('El profesional seleccionado no está disponible en ese horario');
  });
});
