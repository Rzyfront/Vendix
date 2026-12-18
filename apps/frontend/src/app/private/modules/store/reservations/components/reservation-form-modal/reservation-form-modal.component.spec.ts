import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { ReservationFormModalComponent } from './reservation-form-modal.component';
import { ReservationsService } from '../../services/reservations.service';
import { ServiceStationsService } from '../service-stations/service-stations.service';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import type { ServicePlan } from '../../../products/services/service-plans.service';

describe('ReservationFormModalComponent — station + schedule rules', () => {
  const stations: any[] = [
    { id: 1, name: 'Cancha 1', status: 'active', services: [{ product_id: 9 }], providers: [] },
    { id: 2, name: 'Cancha 2', status: 'active', services: [{ product_id: 9 }], providers: [] },
  ];
  let availability: jasmine.Spy;

  const create = () => {
    availability = jasmine.createSpy('getAvailability').and.returnValue(of([]));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: ReservationsService, useValue: { getAvailability: () => of([]), getCalendar: () => of({}) } },
        { provide: ServiceStationsService, useValue: { getAvailability: availability, list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const component = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    component.selectedService.set({ id: 9, requires_station: true });
    component.selectedDate.set('2026-11-12');
    component.stations.set(stations);
    return component;
  };

  it('keeps the time when the same station is picked again (S18)', () => {
    const c = create();
    c.selectStation(1);
    c.startTime.set('19:00');
    c.endTime.set('20:00');
    c.currentStep.set(c.confirmStep());

    c.selectStation(1);

    expect(c.startTime()).toBe('19:00');
    expect(c.endTime()).toBe('20:00');
    expect(c.currentStep()).toBe(c.confirmStep());
  });

  it('clears the time and returns to the time step when another station is picked (S18)', () => {
    const c = create();
    c.selectStation(1);
    c.startTime.set('19:00');
    c.endTime.set('20:00');
    c.currentStep.set(c.confirmStep());

    c.selectStation(2);

    expect(c.startTime()).toBe('');
    expect(c.currentStep()).toBe(c.slotStep());
    expect(availability).toHaveBeenCalled();
    expect(availability.calls.mostRecent().args[5]).toBe(2);
  });

  it('says a booked hour is reserved, not outside business hours (S19)', () => {
    const c = create();
    c.rawSlotsByDate.set({
      '2026-11-12': [
        { date: '2026-11-12', start_time: '19:00', end_time: '20:00', available_providers: [], total_available: 0, is_booked: true },
      ],
    });
    expect(c.validateTimeAgainstProviderSchedule('2026-11-12', '19:00', '20:00')).toBe('Ese horario ya está reservado');
  });

  it('keeps "fuera del horario de atención" for an hour with no slot (S19)', () => {
    const c = create();
    c.freeSlotsByDate.set({ '2026-11-12': [{ start: '08:00', end: '09:00' }] });
    c.rawSlotsByDate.set({
      '2026-11-12': [
        { date: '2026-11-12', start_time: '08:00', end_time: '09:00', available_providers: [], total_available: 1 },
      ],
    });
    expect(c.validateTimeAgainstProviderSchedule('2026-11-12', '23:00', '23:30')).toContain('fuera del horario de atención');
  });
});

/**
 * QUI-1090 P1-2 — panel reservation form. Only a service booked by date (2 days, free
 * booking, no station) skips the time step; with a provider or a station a 2-day service
 * keeps the time step and the slot check, as before QUI-1090.
 */
describe('ReservationFormModalComponent — servicios por días según el modo (QUI-1090 P1-2)', () => {
  const create = (service: Record<string, unknown>) => {
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: ReservationsService, useValue: { getAvailability: () => of([]), getCalendar: () => of({}) } },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const component = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    component.selectedService.set({ id: 9, service_duration_minutes: 2880, service_duration_unit: 'day', ...service });
    component.isFreeBooking.set(service['booking_mode'] === 'free_booking');
    return component;
  };

  it('reserva libre × 2 días: solo fecha, sin paso de horario', () => {
    const c = create({ booking_mode: 'free_booking', requires_station: false });
    expect(c.isDaysService()).toBeTrue();
    expect(c.slotStep()).toBe(-1);
  });

  it('profesional × 2 días: conserva profesional y horario', () => {
    const c = create({ booking_mode: 'provider_required', requires_station: false });
    expect(c.isDaysService()).toBeFalse();
    expect(c.providerStep()).toBe(1);
    expect(c.slotStep()).toBe(2);
  });

  it('profesional × 2 días: «Reservar ahora» va por el camino de horas (fija la hora actual)', () => {
    const c = create({ booking_mode: 'provider_required', requires_station: false });
    c.goDirectBooking();
    expect(c.startTime()).toMatch(/^\d{2}:\d{2}$/);
  });

  it('estación × 2 días: conserva el horario', () => {
    const c = create({ booking_mode: 'free_booking', requires_station: true });
    expect(c.isDaysService()).toBeFalse();
    expect(c.slotStep()).toBe(1);
  });
});

describe('ReservationFormModalComponent — reserva libre con prestador opcional (QUI-1090 r3 P2-1)', () => {
  let availability: jasmine.Spy;
  let providerSchedule: jasmine.Spy;

  const create = (bookingMode: string) => {
    availability = jasmine.createSpy('getAvailability').and.returnValue(of([]));
    providerSchedule = jasmine.createSpy('getProviderSchedule').and.returnValue(of([]));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: { getAvailability: availability, getCalendar: () => of({}), getProviderSchedule: providerSchedule },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const component = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    component.selectedService.set({ id: 9, requires_station: false, booking_mode: bookingMode });
    component.isFreeBooking.set(bookingMode === 'free_booking');
    component.selectedDate.set('2026-11-12');
    component.providers.set([{ id: 4, display_name: 'Ana' }]);
    return component;
  };

  it('reserva libre: elegir prestador no filtra horarios ni carga su horario', () => {
    const c = create('free_booking');
    c.onFreeProviderChange('4');
    c.loadAvailableSlots();

    expect(c.selectedProvider()?.id).toBe(4);
    expect(providerSchedule).not.toHaveBeenCalled();
    expect(availability).toHaveBeenCalledWith(9, '2026-11-12', '2026-11-12', undefined, undefined);
  });

  it('con prestador obligatorio: sigue filtrando por el prestador', () => {
    const c = create('provider_required');
    c.selectProvider({ id: 4 });
    c.loadAvailableSlots();

    expect(providerSchedule).toHaveBeenCalledWith(4);
    expect(availability).toHaveBeenCalledWith(9, '2026-11-12', '2026-11-12', 4, undefined);
  });
});

/**
 * QUI-1155 r1 — services of 12 h or more in the panel reservation form: day grid rows, the
 * provider block check, and the entries the availability returned as booked (a booking of
 * the next day that the span crosses; «Cualquiera» with an earlier booking).
 */
describe('ReservationFormModalComponent — servicios de 12 h o más (QUI-1155 r1)', () => {
  const SAT = '2027-01-09';
  let availability: jasmine.Spy;
  const slot = (start: string, end: string, free: boolean) => ({
    date: SAT,
    start_time: start,
    end_time: end,
    available_providers: [],
    total_available: free ? 1 : 0,
    is_booked: !free,
  });
  const splitShift = [
    { day_of_week: 6, start_time: '07:00', end_time: '12:00' },
    { day_of_week: 6, start_time: '14:00', end_time: '19:00' },
  ];

  const create = (service: Record<string, unknown>, initialProduct: unknown = null) => {
    availability = jasmine.createSpy('getAvailability').and.returnValue(of([]));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: ReservationsService, useValue: { getAvailability: availability, getCalendar: () => of({}) } },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(ReservationFormModalComponent);
    if (initialProduct) fixture.componentRef.setInput('initialProduct', initialProduct);
    const component = fixture.componentInstance;
    component.selectedService.set({ id: 9, requires_station: false, booking_mode: 'provider_required', ...service });
    component.selectedDate.set(SAT);
    return component;
  };

  // QUI-1123 r3/r4: every service, 60 min included, uses the 30 min entry rows; a shorter
  // one keeps rows of its own duration (15 and 20 min, as before).
  for (const [minutes, rows] of [[720, 30], [2880, 30], [60, 30], [30, 30], [15, 15], [20, 20]] as const) {
    it(`P1-1: ${minutes} min → filas de ${rows} min en la grilla del día`, () => {
      expect(create({ service_duration_minutes: minutes }).calendarSlotMinutes()).toBe(rows);
    });
  }

  it('P1-1: el almuerzo del profesional se pinta en filas de 30 min para 12 h', () => {
    const c = create({ service_duration_minutes: 720 });
    c.providerScheduleBlocks.set(splitShift);
    const lunch = c.unavailableSlots().filter((s) => s.start >= '12:00' && s.end <= '14:00');
    expect(lunch.map((s) => s.start)).toEqual(['12:00', '12:30', '13:00', '13:30']);
  });

  it('P1-2: con profesional, la entrada de 12 h debe caer dentro de su bloque', () => {
    const c = create({ service_duration_minutes: 720 });
    c.providerScheduleBlocks.set(splitShift);
    expect(c.validateTimeAgainstProviderSchedule(SAT, '15:00', '03:00')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '18:30', '06:30')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '12:30', '00:30')).toContain('almuerzo');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '19:00', '07:00')).toContain('fuera del horario del proveedor');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '20:00', '08:00')).toContain('fuera del horario del proveedor');
  });

  it('P1-2: un servicio de 1 h sigue exigiendo terminar dentro del bloque', () => {
    const c = create({ service_duration_minutes: 60 });
    c.providerScheduleBlocks.set(splitShift);
    expect(c.validateTimeAgainstProviderSchedule(SAT, '10:00', '11:00')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '11:30', '12:30')).toContain('fuera del horario del proveedor');
  });

  it('P1-3: la entrada que cruza la cita del día siguiente no se pinta «Disponible» ni se acepta', () => {
    const c = create({ service_duration_minutes: 720 });
    availability.and.returnValue(of([slot('13:00', '01:00', true), slot('15:00', '03:00', false)]));
    c.loadAvailableSlots();
    expect(c.dayFreeSlots()).toEqual([{ start: '13:00', end: '13:30' }]);
    c.providerScheduleBlocks.set([{ day_of_week: 6, start_time: '07:00', end_time: '19:00' }]);
    expect(c.validateTimeAgainstProviderSchedule(SAT, '13:00', '01:00')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '15:00', '03:00')).toBe('Ese horario ya está reservado');
  });

  it('P1-3 «Cualquiera»: una cita temprana no bloquea las entradas libres; la nocturna ocupada sí se reporta', () => {
    const c = create({ service_duration_minutes: 720 });
    availability.and.returnValue(
      of([slot('07:00', '19:00', false), slot('08:30', '20:30', false), slot('09:00', '21:00', true), slot('15:00', '03:00', false)]),
    );
    c.loadAvailableSlots();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '09:00', '21:00')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '19:00')).toBe('Ese horario ya está reservado');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '15:00', '03:00')).toBe('Ese horario ya está reservado');
  });

  it('S19 nocturno corto «Cualquiera»: la franja ocupada 22:00–02:00 se reporta reservada', () => {
    // QUI-1123 r2: 4 h enters every 30 min, so the availability lists each entry.
    const c = create({ service_duration_minutes: 240 });
    availability.and.returnValue(
      of([slot('18:00', '22:00', true), slot('22:00', '02:00', false), slot('23:00', '03:00', false)]),
    );
    c.loadAvailableSlots();
    expect(c.validateTimeAgainstProviderSchedule(SAT, '23:00', '03:00')).toBe('Ese horario ya está reservado');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '18:00', '22:00')).toBeNull();
  });

  describe('PR #1667 r3 P1-B: profesional de «24 horas» y de turno nocturno', () => {
    const fullDay = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day_of_week: d, start_time: '00:00', end_time: '00:00' }));
    // Friday and Saturday night shifts: Saturday has the Friday spill 00:00–06:00 and its own 18:00–06:00.
    const nightShift = [5, 6].map((d) => ({ day_of_week: d, start_time: '18:00', end_time: '06:00' }));

    it('«24 horas» (00:00–00:00): el tour de 12 h entra a cualquier hora y nada se pinta fuera de horario', () => {
      const c = create({ service_duration_minutes: 720 });
      c.providerScheduleBlocks.set(fullDay);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '15:00', '03:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '19:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '23:30', '11:30')).toBeNull();
      expect(c.unavailableSlots()).toEqual([]);
    });

    it('«24 horas»: un servicio de 1 h que cruza la medianoche sigue dentro del horario', () => {
      const c = create({ service_duration_minutes: 60 });
      c.providerScheduleBlocks.set(fullDay);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '10:00', '11:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '23:30', '00:30')).toBeNull();
    });

    it('turno nocturno 18:00–06:00: acepta la noche y la madrugada, rechaza el día', () => {
      const c = create({ service_duration_minutes: 720 });
      c.providerScheduleBlocks.set(nightShift);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '22:00', '10:00')).toBeNull();
      // After midnight, from Friday's shift.
      expect(c.validateTimeAgainstProviderSchedule(SAT, '02:00', '14:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '19:00')).toContain('fuera del horario del proveedor');
      // The day view paints red only between 07:00 and 18:00.
      const red = c.unavailableSlots().map((s) => s.start);
      expect(red[0]).toBe('07:00');
      expect(red[red.length - 1]).toBe('17:30');
    });

    it('turno nocturno: un servicio de 1 h de 23:00 a 00:00 cabe; uno de 05:30 a 06:30 no', () => {
      const c = create({ service_duration_minutes: 60 });
      c.providerScheduleBlocks.set(nightShift);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '23:00', '00:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '05:00', '06:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '05:30', '06:30')).toContain('fuera del horario del proveedor');
    });
  });

  it('QUI-1123: 2 días — la entrada ocupada (fin a la misma hora dos días después) se reporta y la libre pasa', () => {
    const c = create({ service_duration_minutes: 2880, service_duration_unit: 'day' });
    availability.and.returnValue(of([slot('07:00', '07:00', false), slot('07:30', '07:30', true)]));
    c.loadAvailableSlots();
    expect(c.calendarSlotMinutes()).toBe(30);
    expect(c.dayFreeSlots()).toEqual([{ start: '07:30', end: '08:00' }]);
    expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '07:00')).toBe('Ese horario ya está reservado');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '07:30', '07:30')).toBeNull();
    c.providerScheduleBlocks.set(splitShift);
    expect(c.validateTimeAgainstProviderSchedule(SAT, '12:30', '12:30')).toContain('almuerzo');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '20:00', '20:00')).toContain('fuera del horario del proveedor');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '07:00')).toBe('Ese horario ya está reservado');
    expect(c.validateTimeAgainstProviderSchedule(SAT, '15:00', '15:00')).toBeNull();
  });

  describe('QUI-1123 r2 (Rafael): entrada cada 30 min; con profesional respeta su horario', () => {
    const workday = [{ day_of_week: 6, start_time: '07:00', end_time: '18:00' }];
    /** One TestBed per component: several in one test need a reset in between. */
    const fresh = (service: Record<string, unknown>) => {
      TestBed.resetTestingModule();
      return create(service);
    };

    it('tour de 10 h con profesional de 07:00 a 18:00: filas de 30 min y solo entradas que terminan en su horario', () => {
      const c = create({ service_duration_minutes: 600 });
      c.providerScheduleBlocks.set(workday);
      expect(c.usesEntryStep()).toBeTrue();
      expect(c.isLongService()).toBeFalse();
      expect(c.calendarSlotMinutes()).toBe(30);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '07:00', '17:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '07:30', '17:30')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:00', '18:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:30', '18:30')).toContain('fuera del horario del proveedor');
    });

    it('servicio de 2 h: «Cualquiera» reporta reservada la entrada que choca con una cita y la libre pasa', () => {
      const c = create({ service_duration_minutes: 120 });
      availability.and.returnValue(
        of([slot('08:00', '10:00', false), slot('08:30', '10:30', false), slot('10:00', '12:00', true), slot('10:30', '12:30', true)]),
      );
      c.loadAvailableSlots();
      expect(c.dayFreeSlots()).toEqual([
        { start: '10:00', end: '10:30' },
        { start: '10:30', end: '11:00' },
      ]);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:30', '10:30')).toBe('Ese horario ya está reservado');
      c.providerScheduleBlocks.set(workday);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '10:30', '12:30')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '16:30', '18:30')).toContain('fuera del horario del proveedor');
    });

    // QUI-1123 r3 (Rafael): every service enters every 30 min; the buffer never changes the grid.
    it('r3: todo servicio usa el paso de 30 min (30 y 60 min incluidos) y el buffer no cambia la rejilla', () => {
      for (const service of [
        { service_duration_minutes: 30 },
        { service_duration_minutes: 60 },
        { service_duration_minutes: 45, buffer_minutes: 15 },
        { service_duration_minutes: 60, buffer_minutes: 15 },
        { service_duration_minutes: 90 },
      ]) {
        const c = fresh(service);
        expect(c.usesEntryStep()).withContext(JSON.stringify(service)).toBeTrue();
        expect(c.calendarSlotMinutes()).withContext(JSON.stringify(service)).toBe(30);
      }
    });

    it('r3: servicio de 60 min — «Cualquiera» reporta reservada la entrada que cruza una cita y la libre pasa', () => {
      const c = create({ service_duration_minutes: 60 });
      availability.and.returnValue(
        of([slot('08:00', '09:00', true), slot('08:30', '09:30', false), slot('09:00', '10:00', false), slot('10:00', '11:00', true)]),
      );
      c.loadAvailableSlots();
      expect(c.dayFreeSlots()).toEqual([
        { start: '08:00', end: '08:30' },
        { start: '10:00', end: '10:30' },
      ]);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:30', '09:30')).toBe('Ese horario ya está reservado');
      c.providerScheduleBlocks.set(workday);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:00', '09:00')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '17:30', '18:30')).toContain('fuera del horario del proveedor');
    });

    // QUI-1123 r4 (additive): the backend returns the grid of the service plus the 30 min
    // entries; each entry window ends at the next entry, so the painted windows never overlap.
    it('r4: servicio de 20 min — conserva 08:20 y 08:40, suma 08:30 y las ventanas no se solapan', () => {
      const c = create({ service_duration_minutes: 20 });
      availability.and.returnValue(
        of([slot('08:00', '08:20', true), slot('08:20', '08:40', true), slot('08:30', '08:50', false), slot('08:40', '09:00', true)]),
      );
      c.loadAvailableSlots();
      expect(c.calendarSlotMinutes()).toBe(20);
      expect(c.dayFreeSlots()).toEqual([
        { start: '08:00', end: '08:20' },
        { start: '08:20', end: '08:30' },
        { start: '08:40', end: '09:00' },
      ]);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:30', '08:50')).toBe('Ese horario ya está reservado');
      c.providerScheduleBlocks.set(workday);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:20', '08:40')).toBeNull();
      expect(c.validateTimeAgainstProviderSchedule(SAT, '08:40', '09:00')).toBeNull();
    });

    it('r4: 60 min + 15 de buffer — 09:15 de develop se pinta y se acepta junto a las medias horas', () => {
      const c = create({ service_duration_minutes: 60, buffer_minutes: 15 });
      availability.and.returnValue(
        of([slot('09:00', '10:00', false), slot('09:15', '10:15', true), slot('09:30', '10:30', true), slot('10:00', '11:00', true)]),
      );
      c.loadAvailableSlots();
      expect(c.calendarSlotMinutes()).toBe(30);
      expect(c.dayFreeSlots()).toEqual([
        { start: '09:15', end: '09:30' },
        { start: '09:30', end: '10:00' },
        { start: '10:00', end: '10:30' },
      ]);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '09:00', '10:00')).toBe('Ese horario ya está reservado');
      c.providerScheduleBlocks.set(workday);
      expect(c.validateTimeAgainstProviderSchedule(SAT, '09:15', '10:15')).toBeNull();
    });

    it('paquete de agenda libre entra cada 30 min; el de agenda fija solo a la hora de su salida', () => {
      const pkg = { service_duration_minutes: 480, service_duration_unit: 'hour', service_pricing_type: 'package' };
      const free = create(pkg);
      free.planDetail.set({ is_plan: true, plan_departure_mode: 'on_demand', departures: [] } as unknown as ServicePlan);
      expect(free.isPlan()).toBeTrue();
      expect(free.planBooksByDate()).toBeFalse();
      expect(free.usesEntryStep()).toBeTrue();
      expect(free.calendarSlotMinutes()).toBe(30);

      const fixed = fresh(pkg);
      fixed.planDetail.set({
        is_plan: true,
        plan_departure_mode: 'fixed',
        departures: [{ id: 2, status: 'open', seats_available: 5, departure_date: SAT, departure_time: '07:30' }],
      } as unknown as ServicePlan);
      fixed.planDepartureId.set(2);
      expect(fixed.planBooksByDate()).toBeTrue();
      expect(fixed.usesEntryStep()).toBeFalse();
    });
  });

  it('P2-3: manda la duración de la variante elegida (variante de 12 h de un servicio de 1 h)', () => {
    const c = create(
      { service_duration_minutes: 60 },
      { id: 9, service_duration_minutes: 60, selected_variant: { id: 3, service_duration_minutes: 720 } },
    );
    expect(c.isLongService()).toBeTrue();
    expect(c.calendarSlotMinutes()).toBe(30);
  });
});

/**
 * QUI-1157 pulido — «Nueva reserva» with a professional chosen: their bookings in ANY
 * service are drawn on the time step and tapping over one is rejected on the spot,
 * instead of «El horario solicitado no está disponible» only when confirming.
 */
describe('ReservationFormModalComponent — profesional ocupado en otro servicio (QUI-1157)', () => {
  const DAY = '2026-12-10'; // Thursday
  let calendar: jasmine.Spy;
  const booking = (id: number, productId: number, providerId: number, extra: Record<string, unknown> = {}) => ({
    id,
    product_id: productId,
    provider_id: providerId,
    date: DAY,
    start_time: '15:00',
    end_time: '16:00',
    status: 'confirmed',
    ...extra,
  });
  const dayBookings = [
    booking(1, 9, 3),
    booking(2, 5, 7),
    booking(3, 5, 7, { status: 'cancelled' }),
    booking(4, 5, 7, { order: { id: 1, order_number: 'O-1', state: 'cancelled' } }),
    booking(5, 5, 8),
  ];

  const create = (bookingMode = 'provider_required') => {
    calendar = jasmine.createSpy('getCalendar').and.returnValue(of({ [DAY]: dayBookings }));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: {
            getAvailability: () => of([]),
            getCalendar: calendar,
            getProviderSchedule: () => of([{ day_of_week: 4, start_time: '08:00', end_time: '18:00' }]),
          },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const component = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    component.selectedService.set({ id: 9, requires_station: false, booking_mode: bookingMode, service_duration_minutes: 60 });
    component.isFreeBooking.set(bookingMode === 'free_booking');
    component.selectedDate.set(DAY);
    return component;
  };

  it('con profesional elegido, dibuja sus citas de otros servicios además de las del servicio', () => {
    const c = create();
    c.selectProvider({ id: 7, display_name: 'María Gómez' });
    c.loadAvailableSlots();

    expect(calendar).toHaveBeenCalledWith(DAY, DAY);
    // This service's booking (1) and María's occupying booking in another service (2);
    // her cancelled booking, the one of a cancelled order and another professional's are not added.
    expect(c.dayBookings().map((b) => b.id)).toEqual([1, 2]);
  });

  it('sin profesional («Cualquiera») el calendario sigue filtrado por el servicio (sin regresión)', () => {
    const c = create();
    c.loadAvailableSlots();

    expect(calendar).toHaveBeenCalledWith(DAY, DAY, 9);
  });

  it('tocar una hora en que el profesional ya tiene cita en otro servicio dice «Ocupado» al instante', () => {
    const c = create();
    c.selectProvider({ id: 7, display_name: 'María Gómez' });
    c.loadAvailableSlots();

    const busy = 'Ocupado: María Gómez ya tiene una cita a esa hora. Elige otra hora.';
    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).toBe(busy);
    expect(c.validateTimeAgainstProviderSchedule(DAY, '14:30', '15:30')).toBe(busy);
    // Back-to-back times stay free, inside her schedule.
    expect(c.validateTimeAgainstProviderSchedule(DAY, '16:00', '17:00')).toBeNull();
    expect(c.validateTimeAgainstProviderSchedule(DAY, '14:00', '15:00')).toBeNull();
  });

  it('con «Agendar sin verificar disponibilidad» activo acepta la hora ocupada (escape existente)', () => {
    const c = create();
    c.selectProvider({ id: 7, display_name: 'María Gómez' });
    c.loadAvailableSlots();
    c.skipAvailabilityCheck.set(true);

    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).toBeNull();
  });

  it('una cita cancelada o de una orden cancelada no ocupa al profesional', () => {
    const c = create();
    c.selectProvider({ id: 7, display_name: 'María Gómez' });
    c.bookingsByDate.set({ [DAY]: [dayBookings[2], dayBookings[3]] as any });

    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).toBeNull();
  });

  it('reserva libre (tours) no se bloquea por las citas del guía (sin regresión)', () => {
    const c = create('free_booking');
    c.selectedProvider.set({ id: 7, display_name: 'María Gómez' });
    c.bookingsByDate.set({ [DAY]: dayBookings as any });

    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).not.toContain('Ocupado');
  });
});

// QUI-1123 r5 (additive): with a chosen professional, an entry the availability returned as
// booked blocks only a service of 12 h or more (develop's rule). A shorter service is checked
// against the professional's agenda, which «Agendar sin verificar disponibilidad» skips.
describe('ReservationFormModalComponent — hora ocupada con profesional elegido (QUI-1123 r5)', () => {
  const DAY = '2026-12-10'; // Thursday
  const maria = { id: 7, display_name: 'María Gómez' };
  const slot = (start: string, end: string, free: boolean) => ({
    date: DAY,
    start_time: start,
    end_time: end,
    available_providers: free ? [maria] : [],
    total_available: free ? 1 : 0,
    is_booked: !free,
  });
  const booking = (start: string, end: string) => ({
    id: 1,
    product_id: 9,
    provider_id: maria.id,
    date: DAY,
    start_time: start,
    end_time: end,
    status: 'confirmed',
  });

  const create = (service: Record<string, unknown>, slots: unknown[], bookings: unknown[]) => {
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: {
            getAvailability: () => of(slots),
            getCalendar: () => of({ [DAY]: bookings }),
            getProviderSchedule: () => of([{ day_of_week: 4, start_time: '08:00', end_time: '18:00' }]),
          },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const c = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    c.selectedService.set({ id: 9, requires_station: false, booking_mode: 'provider_required', ...service });
    c.selectedDate.set(DAY);
    c.selectProvider(maria);
    c.loadAvailableSlots();
    return c;
  };

  it('«Corte» de 60 min: con «Agendar sin verificar disponibilidad» acepta la hora ocupada de 15:00', () => {
    const c = create(
      { service_duration_minutes: 60 },
      [slot('14:00', '15:00', true), slot('14:30', '15:30', false), slot('15:00', '16:00', false), slot('15:30', '16:30', false), slot('16:00', '17:00', true)],
      [booking('15:00', '16:00')],
    );
    expect(c.providerScheduleBlocks().length).toBe(1);
    expect(c.dayFreeSlots().map((s) => s.start)).not.toContain('15:00');
    // Without the escape the clash with María's appointment is still reported.
    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).toBe(
      'Ocupado: María Gómez ya tiene una cita a esa hora. Elige otra hora.',
    );

    c.skipAvailabilityCheck.set(true);
    expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '16:00')).toBeNull();
  });

  it('«Corte» de 60 min: 9:45 escrita a mano tras una cita que termina 9:40 no se bloquea', () => {
    const c = create(
      { service_duration_minutes: 60 },
      [slot('08:00', '09:00', false), slot('08:30', '09:30', false), slot('09:00', '10:00', false), slot('09:30', '10:30', false), slot('10:00', '11:00', true)],
      [booking('08:00', '09:40')],
    );
    expect(c.validateTimeAgainstProviderSchedule(DAY, '09:45', '10:45')).toBeNull();
    // A real clash with her appointment is still caught.
    expect(c.validateTimeAgainstProviderSchedule(DAY, '09:30', '10:30')).toBe(
      'Ocupado: María Gómez ya tiene una cita a esa hora. Elige otra hora.',
    );
    expect(c.validateTimeAgainstProviderSchedule(DAY, '10:00', '11:00')).toBeNull();
  });

  // No regression: the overnight clash of a long service has no booking on this day's
  // calendar, so the booked entry keeps blocking it.
  for (const service of [
    { service_duration_minutes: 720 },
    { service_duration_minutes: 2880, service_duration_unit: 'day' },
  ]) {
    it(`${service.service_duration_minutes} min (12 h o varios días): la entrada ocupada sigue bloqueando`, () => {
      const c = create(service, [slot('14:30', '14:30', true), slot('15:00', '15:00', false), slot('15:30', '15:30', true)], []);
      expect(c.isLongService()).toBeTrue();
      expect(c.validateTimeAgainstProviderSchedule(DAY, '15:00', '15:00')).toBe('Ese horario ya está reservado');
      expect(c.validateTimeAgainstProviderSchedule(DAY, '15:30', '15:30')).toBeNull();
    });
  }
});

// QUI-1123 r1: a service of N days ends N x 24 h after its entry (read-only end), except a
// station rental priced by time (`station_rate`), which keeps its editable end date (P1-1).
describe('ReservationFormModalComponent — fecha fin de servicios por días (QUI-1123 r1)', () => {
  const DAY = '2099-09-01';
  let createReservation: jasmine.Spy;

  const create = (service: Record<string, unknown>) => {
    createReservation = jasmine.createSpy('createReservation').and.returnValue(of({ id: 1 }));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: { getAvailability: () => of([]), getCalendar: () => of({}), createReservation },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined, success: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const c = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    c.selectedService.set({ id: 9, name: 'Servicio', ...service });
    c.selectedCustomer.set({ id: 1 });
    c.selectedDate.set(DAY);
    c.startTime.set('10:00');
    c.endTime.set('10:00');
    return c;
  };
  const sentDto = () => createReservation.calls.mostRecent().args[0];

  it('station_rate: la fecha fin sigue editable y viaja la elegida (bloque de 1 día alquilado 3 días)', () => {
    const c = create({
      requires_station: true,
      booking_mode: 'free_booking',
      rental_pricing_mode: 'station_rate',
      service_duration_minutes: 1440,
      service_duration_unit: 'day',
    });
    c.selectedStation.set({ id: 5 } as any);
    expect(c.isStationRate()).toBeTrue();
    expect(c.endFromDuration()).toBeFalse();
    expect(c.endDate()).toBe(''); // nothing picked yet: the backend derives it

    c.stationEndDate.set('2099-08-31');
    expect(c.canGoNext()).toBeFalse(); // before the start date

    c.stationEndDate.set('2099-09-04');
    expect(c.canGoNext()).toBeTrue();
    expect(c.endDayHint()).toContain('termina el');
    c.submit();
    expect(sentDto()).toEqual(jasmine.objectContaining({ station_id: 5, end_date: '2099-09-04', end_time: '10:00' }));
  });

  it('servicio fijo de 2 días: fecha y hora fin calculadas (D+2 a la hora de entrada), solo lectura', () => {
    const c = create({
      requires_station: false,
      booking_mode: 'provider_required',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    });
    expect(c.isStationRate()).toBeFalse();
    expect(c.endFromDuration()).toBeTrue();
    expect(c.endDate()).toBe('2099-09-03');
    expect(c.computedEndTime()).toBe('10:00');

    // The read-only "Hora fin" follows a start typed by hand (inside the professional's hours).
    c.providerScheduleBlocks.set(
      [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ day_of_week, start_time: '07:00', end_time: '19:00' })),
    );
    c.onStartTimeChange('15:30');
    expect(c.endTime()).toBe('15:30');
    expect(c.computedEndTime()).toBe('15:30');
    c.submit();
    expect(sentDto()).toEqual(jasmine.objectContaining({ start_time: '15:30', end_time: '15:30', end_date: '2099-09-03' }));
  });

  it('servicios de horas no cambian: la hora fin sigue editable y no se manda fecha fin', () => {
    const c = create({ requires_station: false, booking_mode: 'provider_required', service_duration_minutes: 60 });
    expect(c.endFromDuration()).toBeFalse();
    c.endTime.set('11:00');
    c.submit();
    expect(sentDto().end_time).toBe('11:00');
    expect(sentDto().end_date).toBeUndefined();
  });
});

// QUI-1123 pulido: «Agendar sin verificar disponibilidad» / «Reservar ahora» keeps its
// permission to overlap, but with a professional it first says who the booking collides with.
describe('ReservationFormModalComponent — aviso de choque al agendar sin verificar (QUI-1123 pulido)', () => {
  const DAY = '2099-09-01';
  const JUAN_BUSY = {
    provider_name: 'Juan',
    conflicts: [{ id: 3, booking_number: 'B-3', date: DAY, end_date: null, start_time: '10:00', end_time: '11:00', customer_name: 'Ana Ruiz', service_name: 'Corte' }],
  };
  let createReservation: jasmine.Spy;
  let getProviderConflictsAt: jasmine.Spy;
  let confirm: jasmine.Spy;

  const create = (conflicts: unknown, confirmed = true) => {
    createReservation = jasmine.createSpy('createReservation').and.returnValue(of({ id: 1 }));
    getProviderConflictsAt = jasmine.createSpy('getProviderConflictsAt').and.returnValue(of(conflicts));
    confirm = jasmine.createSpy('confirm').and.returnValue(Promise.resolve(confirmed));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: { getAvailability: () => of([]), getCalendar: () => of({}), createReservation, getProviderConflictsAt },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined, success: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: DialogService, useValue: { confirm } },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const c = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    c.selectedService.set({ id: 9, name: 'Corte', booking_mode: 'provider_required', service_duration_minutes: 60 });
    c.selectedCustomer.set({ id: 1 });
    c.selectedDate.set(DAY);
    c.startTime.set('10:30');
    c.endTime.set('11:30');
    c.selectedProvider.set({ id: 7, display_name: 'Juan' });
    return c;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it('con choque avisa quién y qué cita choca, y al confirmar guarda igual', async () => {
    const c = create(JUAN_BUSY);
    c.skipAvailabilityCheck.set(true);
    c.submit();
    await settle();
    expect(getProviderConflictsAt).toHaveBeenCalledWith(9, 7, DAY, '10:30', '11:30', undefined);
    expect(confirm).toHaveBeenCalledWith(
      jasmine.objectContaining({
        message: 'Juan ya tiene una cita de 10:00 a. m. a 11:00 a. m. con Ana Ruiz; se guardará igual.',
        confirmText: 'Guardar igual',
      }),
    );
    expect(createReservation).toHaveBeenCalledTimes(1);
    expect(createReservation.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ provider_id: 7, skip_availability_check: true }));
  });

  it('si la persona vuelve atrás no se guarda nada', async () => {
    const c = create(JUAN_BUSY, false);
    c.skipAvailabilityCheck.set(true);
    c.submit();
    await settle();
    expect(confirm).toHaveBeenCalled();
    expect(createReservation).not.toHaveBeenCalled();
    expect(c.submitting()).toBeFalse();
  });

  it('sin choque no hay aviso y se guarda como hoy', async () => {
    const c = create({ provider_name: 'Juan', conflicts: [] });
    c.skipAvailabilityCheck.set(true);
    c.submit();
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(createReservation).toHaveBeenCalledTimes(1);
  });

  it('no regresión: verificando disponibilidad no consulta choques ni pregunta (guarda directo)', () => {
    const c = create(JUAN_BUSY);
    c.submit();
    expect(getProviderConflictsAt).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(createReservation).toHaveBeenCalledTimes(1);
  });
});

/**
 * QUI-1166 — the deposit of a station with a rental price is the minimum payment of that rental: the agenda
 * charges it on the booking's order («Cobrar ahora» between the minimum and the whole rental, or a payment link),
 * never as a consumable deposit (the backend answers STATION_BOOKING_022 to that). A $0 rental keeps the deposit panel.
 */
describe('ReservationFormModalComponent — anticipo de estación (QUI-1166)', () => {
  let quote: jasmine.Spy;

  const create = (station: Record<string, unknown>, charge: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    quote = jasmine.createSpy('getRentalQuote').and.returnValue(of({ amount: 400000, charge, ...extra }));
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: ReservationsService, useValue: { getAvailability: () => of([]), getCalendar: () => of({}) } },
        {
          provide: ServiceStationsService,
          useValue: { getAvailability: () => of([]), list: () => of({ data: [] }), getRentalQuote: quote },
        },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const c = TestBed.createComponent(ReservationFormModalComponent).componentInstance;
    c.selectedService.set({ id: 9, requires_station: true });
    c.selectedDate.set('2026-12-12');
    c.startTime.set('19:00');
    c.selectedStation.set({ id: 3, name: 'Cancha', capacity: 1, ...station } as any);
    TestBed.tick();
    return c;
  };

  it('alquiler $400.000 + anticipo $200.000: cobra del mínimo al total, sin panel de anticipo consumible', () => {
    const c = create({ deposit_policy: 'required', deposit_amount: 200000 }, { mode: 'rental', min_amount: 200000, max_amount: 400000 });
    expect(quote).toHaveBeenCalledWith(3, { product_id: 9, variant_id: null, date: '2026-12-12', start_time: '19:00' });
    expect(c.rentalCharge()).toEqual({ mode: 'rental', min_amount: 200000, max_amount: 400000 } as any);
    // QUI-1283: the deposit is part of the value of the booking.
    expect(c.stationChargeLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo obligatorio', amount: 200000 }));
    expect(c.stationCharges()).toBeTrue();
    expect(c.depositInvalid()).toBeFalse();
    expect(c.prepayAmount()).toBe(200000);
    expect(c.rentalSendsLink()).toBeTrue();

    c.chargeNow.set(true);
    c.prepayMethodId.set(5);
    c.prepayAmount.set(150000);
    expect(c.chargeNowInvalid()).toBeTrue();
    c.prepayAmount.set(450000);
    expect(c.chargeNowInvalid()).toBeTrue();
    c.prepayAmount.set(300000);
    expect(c.chargeNowInvalid()).toBeFalse();
    expect(c.rentalSendsLink()).toBeFalse();
  });

  it('alquiler $0 + anticipo: sigue el panel de anticipo consumible como antes', () => {
    const c = create({ deposit_policy: 'required', deposit_amount: 300000 }, { mode: 'consumable', min_amount: 300000, max_amount: null });
    expect(c.rentalCharge()).toBeNull();
    expect(c.stationCharges()).toBeFalse();
    c.depositMode.set('link');
    c.depositAmount.set(100000);
    expect(c.depositInvalid()).toBeTrue();
    c.depositAmount.set(300000);
    expect(c.depositInvalid()).toBeFalse();
    // QUI-1283: the station rules were not read here: name and amount, no promise.
    expect(c.stationChargeLegend()).toEqual({ title: 'Anticipo obligatorio', amount: 300000, purpose: 'para reservar', text: '' });
    c.selectedStation.update((station) => ({ ...station, leftover_policy: 'minimum_spend', accumulates_consumption: true }) as any);
    TestBed.tick();
    expect(c.stationChargeLegend()).toEqual(jasmine.objectContaining({ title: 'Consumo mínimo', amount: 300000 }));
  });

  it('«Cobrar ahora» exige registrar el anticipo en el modal de cobro, con su método y cuenta (QUI-1195)', () => {
    const c = create({ deposit_policy: 'required', deposit_amount: 300000 }, { mode: 'consumable', min_amount: 300000, max_amount: null });
    c.depositMode.set('desk');
    expect(c.depositInvalid()).toBeTrue();
    c.onDepositRegistered({ amount: 100000, method: 'bank_transfer', store_payment_method_id: 7, bank_account_id: 12, request_id: 'r1' });
    expect(c.depositModalOpen()).toBeFalse();
    expect(c.depositInvalid()).toBeTrue();
    c.onDepositRegistered({ amount: 300000, method: 'bank_transfer', store_payment_method_id: 7, bank_account_id: 12, request_id: 'r2' });
    expect(c.depositInvalid()).toBeFalse();
    expect(c.depositPayment()?.bank_account_id).toBe(12);
  });

  it('r12 P3-1: cambiar de estación descarta el anticipo registrado para la anterior', () => {
    const c = create({ deposit_policy: 'required', deposit_amount: 300000 }, { mode: 'consumable', min_amount: 300000, max_amount: null });
    c.depositMode.set('desk');
    c.onDepositRegistered({ amount: 300000, method: 'bank_transfer', store_payment_method_id: 7, bank_account_id: 12, request_id: 'r1' });
    expect(c.depositPayment()).not.toBeNull();
    c.selectedStation.set({ id: 4, name: 'Cancha 2', capacity: 1, deposit_policy: 'required', deposit_amount: 300000 } as any);
    TestBed.tick();
    expect(c.depositPayment()).toBeNull();
    c.depositMode.set('desk');
    expect(c.depositInvalid()).toBeTrue();
  });

  describe('anticipo opcional por porcentaje (QUI-1283)', () => {
    const percent = { deposit_policy: 'optional', deposit_amount: null, deposit_amount_mode: 'percent', deposit_percent: 30, leftover_policy: 'refund_or_credit', accumulates_consumption: true };
    const none = { mode: 'none', min_amount: 0, max_amount: null };

    it('muestra en pesos el mínimo que cotiza el servidor, sin tocar modo, montos ni validación', () => {
      const c = create(percent, none, { optional_deposit_minimum: 30000 });
      expect(quote).toHaveBeenCalledTimes(1);
      expect(c.stationChargeLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo opcional', amount: 30000, purpose: '' }));

      // The quote only explains: everything the form decides stays as without it.
      expect(c.stationQuote()).toBeNull();
      expect(c.depositMode()).toBe('none');
      expect(c.depositAmount()).toBe(0);
      expect(c.depositMinimum()).toBe(0);
      expect(c.prepayAmount()).toBeNull();
      expect(c.stationCharges()).toBeFalse();
      expect(c.depositInvalid()).toBeFalse();
      c.depositMode.set('link');
      expect(c.depositAmount()).toBe(0);
      expect(c.depositInvalid()).toBeTrue();
      c.depositAmount.set(10000);
      expect(c.depositInvalid()).toBeFalse();
      expect(c.stationChargeLegend()!.amount).toBe(30000);
    });

    it('sin monto calculado sigue diciendo «opcional», sin cifra', () => {
      const c = create(percent, none);
      expect(c.stationChargeLegend()).toEqual(jasmine.objectContaining({ title: 'Anticipo opcional', amount: null }));
    });
  });

  it('no regresión: una estación sin anticipo ni cobro no se cotiza ni cambia el formulario', () => {
    const c = create({ deposit_policy: 'none', booking_prepay_mode: 'none' }, { mode: 'none', min_amount: 0, max_amount: null });
    expect(quote).not.toHaveBeenCalled();
    expect(c.rentalCharge()).toBeNull();
    expect(c.stationCharges()).toBeFalse();
    expect(c.depositInvalid()).toBeFalse();
  });
});
