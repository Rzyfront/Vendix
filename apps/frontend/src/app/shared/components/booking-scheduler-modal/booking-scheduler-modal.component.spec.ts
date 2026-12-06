import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { BookingSchedulerModalComponent } from './booking-scheduler-modal.component';
import { ToastService } from '../toast/toast.service';

/**
 * QUI-1090 D/E — POS scheduler (`app-booking-scheduler-modal`, opened by the POS when a
 * service is added to the cart). A day-long service is scheduled by start date only; an
 * hourly service with a professional keeps today's behavior.
 */
describe('BookingSchedulerModalComponent — servicios por días desde el POS (QUI-1090)', () => {
  let gets: string[];

  const create = (product: Record<string, unknown>) => {
    gets = [];
    TestBed.configureTestingModule({
      imports: [BookingSchedulerModalComponent],
      providers: [
        {
          provide: HttpClient,
          useValue: {
            get: (url: string) => {
              gets.push(url);
              return of({ data: [] });
            },
          },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    }).overrideComponent(BookingSchedulerModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingSchedulerModalComponent);
    fixture.componentRef.setInput('product', product);
    fixture.detectChanges();
    TestBed.flushEffects();
    return fixture.componentInstance;
  };

  const availabilityCalls = () => gets.filter((url) => url.includes('/store/reservations/availability/'));

  it('un servicio de 2 días en reserva libre se agenda solo con la fecha, sin pedir ni validar hora', () => {
    const c = create({
      id: 12601,
      name: 'Plan 2 días',
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
      service_arrival_time: '06:00',
    });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));

    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isDaysService()).toBeTrue();
    expect(availabilityCalls()).toEqual([]);
    expect(c.isDateTimeConfigured()).toBeTrue();
    expect(c.canAdvanceStep()).toBeTrue();
    expect(c.wizardSteps()[0].label).toBe('Fecha');
    expect(c.arrivalLabel()).toBe('6:00 a. m.');
    // Responsable opcional: sin profesional se puede confirmar.
    expect(c.isProviderConfigured()).toBeTrue();
    expect(c.canConfirm()).toBeTrue();

    c.onFinalConfirm();

    expect(emitted.date).toBe('2030-01-15');
    expect(emitted.timeless).toBeTrue();
    expect(emitted.provider_id).toBeNull();
    expect(emitted.start_time).toBe('06:00');
  });

  it('con profesional y servicio por horas sigue pidiendo hora y consultando la disponibilidad', () => {
    const c = create({
      id: 7,
      name: 'Corte',
      booking_mode: 'provider_required',
      service_duration_minutes: 60,
    });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));

    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isDaysService()).toBeFalse();
    expect(availabilityCalls().length).toBeGreaterThan(0);
    expect(c.wizardSteps()[0].label).toBe('Fecha y Hora');
    expect(c.isProviderConfigured()).toBeFalse();
    expect(c.canConfirm()).toBeFalse();

    c.onSelectTimeSlot('09:00');
    c.setProvider(3);
    c.onFinalConfirm();

    expect(emitted.start_time).toBe('09:00');
    expect(emitted.end_time).toBe('10:00');
    expect(emitted.timeless).toBeUndefined();
    expect(emitted.provider_id).toBe(3);
  });

  it('QUI-1090 P1-2: un servicio de 2 días CON profesional conserva franjas y disponibilidad', () => {
    const c = create({
      id: 31,
      name: 'Tour guiado 2 días',
      booking_mode: 'provider_required',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));

    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isDaysService()).toBeFalse();
    expect(availabilityCalls().length).toBeGreaterThan(0);
    expect(c.wizardSteps()[0].label).toBe('Fecha y Hora');
    expect(c.isDateTimeConfigured()).toBeFalse();

    c.onSelectTimeSlot('08:00');
    c.setProvider(3);
    c.onFinalConfirm();

    expect(emitted.start_time).toBe('08:00');
    expect(emitted.timeless).toBeUndefined();
    expect(emitted.provider_id).toBe(3);
  });

  it('QUI-1090 P1-2: un servicio de 2 días CON estación no se agenda sin hora', () => {
    const c = create({
      id: 32,
      name: 'Cabaña',
      booking_mode: 'free_booking',
      requires_station: true,
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    });

    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isDaysService()).toBeFalse();
    expect(c.isDateTimeConfigured()).toBeFalse();
  });
});

describe('BookingSchedulerModalComponent — paquetes de grupo con personas y cotización (S13)', () => {
  let quoteBodies: any[];
  let plan: Record<string, unknown>;

  const create = (
    product: Record<string, unknown>,
    existingBooking: Record<string, unknown> | null = null,
    inputs: Record<string, unknown> = {},
  ) => {
    quoteBodies = [];
    TestBed.configureTestingModule({
      imports: [BookingSchedulerModalComponent],
      providers: [
        {
          provide: HttpClient,
          useValue: {
            get: (url: string) =>
              url.includes('/store/service-plans/') ? of({ data: plan }) : of({ data: [] }),
            post: (url: string, body: any) => {
              quoteBodies.push({ url, body });
              const pax = body.pax_adults + (body.pax_children ?? 0);
              return of({
                data: {
                  price: 850000 * pax,
                  unit_price: 850000,
                  price_mode: 'per_person',
                  total_pax: pax,
                  return_date: null,
                  label: `${pax} personas × $850.000`,
                },
              });
            },
          },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    }).overrideComponent(BookingSchedulerModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingSchedulerModalComponent);
    fixture.componentRef.setInput('product', product);
    if (existingBooking) fixture.componentRef.setInput('existingBooking', existingBooking);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    TestBed.flushEffects();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    plan = { product_id: 55, plan_min_pax: 2, plan_max_pax: 10, departures: [] };
  });

  const variantProduct = {
    id: 55,
    name: 'Expedición 2 días',
    service_pricing_type: 'package',
    requires_booking: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 2880,
    service_duration_unit: 'day',
  };

  it('la variante por horas de un paquete no es plan (igual que el servidor)', () => {
    const c = create({ ...variantProduct, selected_variant: { id: 1, service_pricing_type: 'per_hour' } });
    expect(c.isPackage()).toBeFalse();
  });

  it('la variante paquete de un paquete sí es plan', () => {
    const c = create({ ...variantProduct, selected_variant: { id: 2, service_pricing_type: 'package' } });
    expect(c.isPackage()).toBeTrue();
  });

  const hourlyPlan = {
    id: 55,
    name: 'Pasa día',
    service_pricing_type: 'package',
    requires_booking: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 240,
    service_duration_unit: 'hour',
  };
  const event = (extra: Record<string, unknown> = {}) => ({
    id: 9,
    product_id: 55,
    departure_date: '2030-01-15',
    departure_time: '06:30',
    status: 'open',
    seats_available: 6,
    ...extra,
  });

  it('PR #1510 r3 P2-3: un evento con hora fija el inicio y el fin (sin franja)', () => {
    plan = { ...plan, plan_departure_mode: 'fixed', departures: [event()] };
    const c = create(hourlyPlan);
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    c.onSelectDate('2030-01-15');
    c.onSelectTimeSlot('10:00');
    c.setDeparture('9');
    TestBed.flushEffects();

    expect(c.eventTime()).toEqual({ start: '06:30', end: '10:30' });
    expect(c.startTime()).toBe('06:30');
    expect(c.endTime()).toBe('10:30');
    expect(c.planDepartureMode()).toBe('fixed');
    c.onFinalConfirm();
    expect(emitted.start_time).toBe('06:30');
    expect(emitted.end_time).toBe('10:30');
    expect(emitted.departure_id).toBe(9);
  });

  it('PR #1510 r3 P2-4/P2-5: re-agendar un plan conserva personas y evento aunque el evento esté lleno, sin cotizar', () => {
    plan = { ...plan, plan_departure_mode: 'fixed', departures: [event({ seats_available: 0 })] };
    const c = create(hourlyPlan, {
      id: 301,
      product_id: 55,
      date: '2030-01-15',
      start_time: '06:30',
      end_time: '10:30',
      pax_adults: 3,
      pax_children: 1,
      departure_id: 9,
    });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    TestBed.flushEffects();

    expect(c.isPlanReschedule()).toBeTrue();
    expect(c.availableDepartures().map((d) => d.id)).toEqual([9]);
    expect(c.departureId()).toBe(9);
    expect(c.isPlanConfigured()).toBeTrue();
    expect(c.isDateTimeConfigured()).toBeTrue();
    expect(quoteBodies).toEqual([]);

    c.onFinalConfirm();
    expect(emitted.booking_id).toBe(301);
    expect(emitted.pax_adults).toBe(3);
    expect(emitted.pax_children).toBe(1);
    expect(emitted.departure_id).toBe(9);
    expect(emitted.quoted_price).toBeUndefined();
  });

  it('una línea del carrito sin reserva guardada sigue pudiendo cambiar personas (no es re-agendar)', () => {
    const c = create(hourlyPlan, { date: '2030-01-15', start_time: '09:00', pax_adults: 2, pax_children: 0 });
    TestBed.flushEffects();

    expect(c.isPlanReschedule()).toBeFalse();
    expect(quoteBodies.length).toBeGreaterThan(0);
  });

  it('un paquete arranca con los adultos en el mínimo del plan y cotiza en el servidor', () => {
    const c = create({
      id: 55,
      name: 'Expedición 2 días',
      service_pricing_type: 'package',
      requires_booking: true,
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    });
    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isPackage()).toBeTrue();
    expect(c.paxAdults()).toBe(2);
    expect(c.paxError()).toBeNull();
    expect(quoteBodies.at(-1).url).toContain('/store/service-plans/55/quote');
    expect(quoteBodies.at(-1).body).toEqual({
      date: '2030-01-15',
      departure_id: undefined,
      pax_adults: 2,
      pax_children: 0,
    });
    expect(c.quote()?.price).toBe(1700000);
    expect(c.isDateTimeConfigured()).toBeTrue();
  });

  it('un paquete sin «Requiere reserva previa» no es plan: no pide personas ni cotiza', () => {
    const c = create({
      id: 55,
      name: 'Paquete 10 clases',
      service_pricing_type: 'package',
      requires_booking: false,
      booking_mode: 'free_booking',
    });
    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();

    expect(c.isPackage()).toBeFalse();
    expect(quoteBodies.length).toBe(0);
  });

  it('fuera del máximo no se puede avanzar y no se cotiza', () => {
    const c = create({
      id: 55,
      service_pricing_type: 'package',
      requires_booking: true,
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    });
    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();
    const before = quoteBodies.length;

    c.setPaxAdults(11);
    TestBed.flushEffects();

    expect(c.paxError()).toBe('El plan admite máximo 10 personas.');
    expect(c.quote()).toBeNull();
    expect(c.canAdvanceStep()).toBeFalse();
    expect(quoteBodies.length).toBe(before);
  });

  it('al confirmar emite personas, precio cotizado y etiqueta; el paquete por horas conserva la hora', () => {
    const c = create({
      id: 55,
      name: 'Pasa día',
      service_pricing_type: 'package',
      requires_booking: true,
      booking_mode: 'free_booking',
      service_duration_minutes: 480,
      service_duration_unit: 'hour',
    });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    c.onSelectDate('2030-01-15');
    c.onSelectTimeSlot('09:00');
    c.setPaxAdults(3);
    c.setPaxChildren(1);
    TestBed.flushEffects();

    expect(c.isDaysService()).toBeFalse();
    expect(c.isDateTimeConfigured()).toBeTrue();
    c.onFinalConfirm();

    expect(emitted.start_time).toBe('09:00');
    expect(emitted.end_time).toBe('17:00');
    expect(emitted.pax_adults).toBe(3);
    expect(emitted.pax_children).toBe(1);
    expect(emitted.quoted_price).toBe(3400000);
    expect(emitted.quoted_label).toBe('4 personas × $850.000');
  });

  /** QUI-1165: the agenda (host with `priceEditable`) edits the package price; the POS does not. */
  const groupPackage = {
    id: 55,
    name: 'Pasa día',
    service_pricing_type: 'package',
    requires_booking: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 480,
    service_duration_unit: 'hour',
    allow_pos_price_override: true,
  };
  const scheduleGroup = (c: BookingSchedulerModalComponent) => {
    c.onSelectDate('2030-01-15');
    c.onSelectTimeSlot('09:00');
    c.setPaxAdults(3);
    c.setPaxChildren(1);
    TestBed.flushEffects();
  };

  it('QUI-1165: con edición permitida por la agenda, el precio editado del paquete viaja al confirmar', () => {
    const c = create(groupPackage, null, { priceEditable: true });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    scheduleGroup(c);

    expect(c.canEditPrice()).toBeTrue();
    expect(c.quotedFinalPrice()).toBe(3400000);
    c.onPriceEdit({ final_unit_price: 3000000, price_override_reason: 'Grupo frecuente' });
    c.onFinalConfirm();

    expect(emitted.final_unit_price).toBe(3000000);
    expect(emitted.price_override_reason).toBe('Grupo frecuente');
    expect(emitted.pax_adults).toBe(3);
    expect(emitted.pax_children).toBe(1);
  });

  it('QUI-1165: sin edición el paquete confirma sin precio, aunque la agenda la permita', () => {
    const c = create(groupPackage, null, { priceEditable: true });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    scheduleGroup(c);

    c.onFinalConfirm();

    expect('final_unit_price' in emitted).toBeFalse();
    expect('price_override_reason' in emitted).toBeFalse();
  });

  it('QUI-1165: cambiar las personas recotiza y descarta la edición hecha sobre el precio anterior', () => {
    const c = create(groupPackage, null, { priceEditable: true });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    scheduleGroup(c);
    c.onPriceEdit({ final_unit_price: 3000000 });

    c.setPaxAdults(4);
    TestBed.flushEffects();

    expect(c.priceEdit()).toBeNull();
    c.onFinalConfirm();
    expect('final_unit_price' in emitted).toBeFalse();
  });

  it('no regresión POS: sin priceEditable no se ofrece editar y nunca viaja un precio', () => {
    const c = create(groupPackage);
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    scheduleGroup(c);

    expect(c.canEditPrice()).toBeFalse();
    c.onPriceEdit({ final_unit_price: 1 });
    c.onFinalConfirm();

    expect('final_unit_price' in emitted).toBeFalse();
    expect(emitted.quoted_price).toBe(3400000);
  });

  it('un servicio que no es paquete no pide personas ni cotiza', () => {
    const c = create({ id: 7, name: 'Corte', booking_mode: 'free_booking', service_duration_minutes: 60 });
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));
    c.onSelectDate('2030-01-15');
    c.onSelectTimeSlot('09:00');
    TestBed.flushEffects();

    expect(c.isPackage()).toBeFalse();
    expect(quoteBodies).toEqual([]);
    c.onFinalConfirm();
    expect(emitted.pax_adults).toBeUndefined();
    expect(emitted.quoted_price).toBeUndefined();
  });
});

/**
 * QUI-1155 (PR #1667 r2 P1-1) — POS and «Reagendar» use this modal. A 12 h service that
 * starts at 15:00 ends at 03:00 of the next day, and a 2-day one ends at the same clock
 * time: `end <= start` must not keep «Siguiente» disabled.
 */
describe('BookingSchedulerModalComponent — servicios que cruzan la medianoche (QUI-1155)', () => {
  const slot = (start: string, end: string) => ({
    date: '2030-01-19',
    start_time: start,
    end_time: end,
    total_available: 1,
    available_providers: [{ id: 3, name: 'Guía' }],
  });

  const create = (
    product: Record<string, unknown>,
    slots: Array<Record<string, unknown>>,
    existingBooking: Record<string, unknown> | null = null,
    productVariantId: number | null = null,
  ) => {
    TestBed.configureTestingModule({
      imports: [BookingSchedulerModalComponent],
      providers: [
        {
          provide: HttpClient,
          useValue: {
            get: (url: string) =>
              of({ data: url.includes('/store/reservations/availability/') ? slots : [] }),
          },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    }).overrideComponent(BookingSchedulerModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingSchedulerModalComponent);
    fixture.componentRef.setInput('product', product);
    if (productVariantId) fixture.componentRef.setInput('productVariantId', productVariantId);
    if (existingBooking) fixture.componentRef.setInput('existingBooking', existingBooking);
    fixture.detectChanges();
    TestBed.flushEffects();
    return fixture.componentInstance;
  };

  const tour12h = {
    id: 1155,
    name: 'Tour nocturno 12 h',
    booking_mode: 'provider_required',
    service_duration_minutes: 720,
  };

  it('12 h con profesional: elegir 15:00 deja el fin en 03:00 y habilita «Siguiente»', () => {
    const c = create(tour12h, [slot('13:00', '01:00'), slot('15:00', '03:00')]);
    let emitted: any = null;
    c.scheduled.subscribe((payload) => (emitted = payload));

    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();
    c.onSelectTimeSlot('15:00');

    expect(c.endTime()).toBe('03:00');
    expect(c.isTimeSelected()).toBeTrue();
    expect(c.isDateTimeConfigured()).toBeTrue();
    expect(c.canAdvanceStep()).toBeTrue();

    c.setProvider(3);
    c.onFinalConfirm();

    expect(emitted.date).toBe('2030-01-19');
    expect(emitted.start_time).toBe('15:00');
    expect(emitted.end_time).toBe('03:00');
    expect(emitted.provider_id).toBe(3);
  });

  it('2 días con profesional: elegir 09:00 (fin 09:00 dos días después) habilita «Siguiente»', () => {
    const c = create(
      {
        id: 1123,
        name: 'Tour 2 días',
        booking_mode: 'provider_required',
        service_duration_minutes: 2880,
        service_duration_unit: 'day',
      },
      [slot('09:00', '09:00')],
    );

    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();
    // The untouched default (08:00 → 08:00) is not an offered entry: a time is still asked.
    expect(c.isDateTimeConfigured()).toBeFalse();

    c.onSelectTimeSlot('09:00');

    expect(c.endTime()).toBe('09:00');
    expect(c.isDateTimeConfigured()).toBeTrue();
    expect(c.canAdvanceStep()).toBeTrue();
  });

  it('reagendar una cita de 12 h que ya cruza la medianoche conserva su hora como elegida', () => {
    const c = create(tour12h, [], {
      id: 77,
      product_id: 1155,
      date: '2030-01-19',
      start_time: '15:00',
      end_time: '03:00',
    });

    expect(c.startTime()).toBe('15:00');
    expect(c.endTime()).toBe('03:00');
    expect(c.isDateTimeConfigured()).toBeTrue();
  });

  it('un cruce de medianoche que el servidor no ofreció sigue bloqueando el paso', () => {
    const c = create(tour12h, [slot('13:00', '01:00')]);
    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();

    c.startTime.set('15:00');
    c.endTime.set('03:00');

    expect(c.isTimeSelected()).toBeFalse();
    expect(c.canAdvanceStep()).toBeFalse();
  });

  it('no regresión: en un servicio de 60 min un fin antes del inicio sigue sin contar como hora elegida', () => {
    const c = create(
      { id: 7, name: 'Corte', booking_mode: 'provider_required', service_duration_minutes: 60 },
      [slot('10:00', '11:00')],
    );
    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();

    c.onSelectTimeSlot('10:00');
    expect(c.endTime()).toBe('11:00');
    expect(c.isTimeSelected()).toBeTrue();

    c.endTime.set('09:00');
    expect(c.isTimeSelected()).toBeFalse();
  });

  // QUI-1155 pulido (punto 2): the clamped default of a 12 h service (08:00) is usually past.
  it('12 h en reserva libre: al abrir no queda una hora preseleccionada ni «100% Completo»', () => {
    const c = create({ ...tour12h, booking_mode: 'free_booking' }, [slot('15:00', '03:00')]);
    c.goToToday();
    TestBed.flushEffects();

    expect(c.startTime()).toBe('');
    expect(c.isTimeSelected()).toBeFalse();
    expect(c.step1ProgressPercent()).toBe(50);
    expect(c.canAdvanceStep()).toBeFalse();
  });

  it('no regresión: un servicio de 60 min sigue abriendo con una hora preseleccionada', () => {
    const c = create({ id: 7, name: 'Corte', booking_mode: 'free_booking', service_duration_minutes: 60 }, []);
    c.goToToday();
    expect(c.startTime()).toMatch(/^\d{2}:\d{2}$/);
    expect(c.endTime()).toMatch(/^\d{2}:\d{2}$/);
  });

  // QUI-1155 pulido (punto 3): the end day is visible, like the panel.
  it('dice el día de fin cuando la entrada termina otro día, y nada si termina el mismo día', () => {
    const c = create(tour12h, [slot('07:00', '19:00'), slot('15:00', '03:00')]);
    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();

    expect(c.endDayLabel('15:00', '03:00')).toBe('termina el dom 3:00 a. m.');
    expect(c.endDayLabel('07:00', '19:00')).toBeNull();
  });

  // QUI-1155 pulido (punto 4): the variant duration rules the end and the label.
  it('una variante de 6 h de un servicio de 12 h termina a las 6 h y se rotula «6h»', () => {
    const c = create(
      { ...tour12h, product_variants: [{ id: 5, service_duration_minutes: 360 }] },
      [slot('07:00', '13:00')],
      null,
      5,
    );
    c.onSelectDate('2030-01-19');
    TestBed.flushEffects();
    c.onSelectTimeSlot('07:00');

    expect(c.durationMinutes()).toBe(360);
    expect(c.formattedDuration()).toBe('6h');
    expect(c.endTime()).toBe('13:00');
  });

  it('no regresión: sin variante (o variante sin duración propia) manda la duración del servicio', () => {
    const c = create(
      { ...tour12h, product_variants: [{ id: 6, service_duration_minutes: null }] },
      [slot('07:00', '19:00')],
      null,
      6,
    );
    expect(c.durationMinutes()).toBe(720);
    expect(c.formattedDuration()).toBe('12h');
  });
});

/**
 * QUI-1100 — «Reprogramar» from the reservations list and a POS line with a saved
 * booking use this modal: the booking does not occupy its own time, which shows as
 * «Actual». A new cart line asks availability exactly as before.
 */
describe('BookingSchedulerModalComponent — reprogramar conserva el horario actual (QUI-1100)', () => {
  let availabilityParams: Array<Record<string, string>>;

  const create = (existingBooking: Record<string, unknown> | null) => {
    availabilityParams = [];
    TestBed.configureTestingModule({
      imports: [BookingSchedulerModalComponent],
      providers: [
        {
          provide: HttpClient,
          useValue: {
            get: (url: string, opts?: { params?: Record<string, string> }) => {
              if (url.includes('/store/reservations/availability/')) {
                availabilityParams.push({ ...(opts?.params ?? {}) });
                return of({
                  data: [
                    { date: '2030-01-14', start_time: '08:00', end_time: '09:00', total_available: 1, available_providers: [{ id: 5, name: 'Ana' }] },
                    { date: '2030-01-14', start_time: '10:00', end_time: '11:00', total_available: 1, available_providers: [{ id: 5, name: 'Ana' }] },
                  ],
                });
              }
              return of({ data: [] });
            },
          },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    }).overrideComponent(BookingSchedulerModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingSchedulerModalComponent);
    fixture.componentRef.setInput('product', { id: 10, name: 'Corte', booking_mode: 'provider_required', service_duration_minutes: 60 });
    if (existingBooking) fixture.componentRef.setInput('existingBooking', existingBooking);
    fixture.detectChanges();
    TestBed.flushEffects();
    return fixture.componentInstance;
  };

  const saved = {
    id: 77,
    product_id: 10,
    provider_id: 5,
    date: '2030-01-14T00:00:00.000Z',
    start_time: '08:00',
    end_time: '09:00',
  };

  it('«Reprogramar» de la lista pide la disponibilidad sin la propia reserva y marca su hora como «Actual»', () => {
    const c = create(saved);

    expect(availabilityParams.at(-1)).toEqual(
      jasmine.objectContaining({ date_from: '2030-01-14', date_to: '2030-01-14', exclude_booking_id: '77' }),
    );
    expect(c.availableTimeSlots().map((s) => s.start)).toEqual(['08:00', '10:00']);
    expect(c.isCurrentTimeSlot('08:00')).toBeTrue();
    expect(c.isCurrentTimeSlot('10:00')).toBeFalse();

    c.onSelectDate('2030-01-15');
    TestBed.flushEffects();
    expect(c.isCurrentTimeSlot('08:00')).toBeFalse();
  });

  it('una línea del POS con reserva guardada (booking_id) también la excluye', () => {
    create({ booking_id: 81, product_id: 10, date: '2030-01-14', start_time: '10:00', end_time: '11:00' });

    expect(availabilityParams.at(-1)!['exclude_booking_id']).toBe('81');
  });

  it('no regresión: una línea nueva del POS (sin reserva guardada) no envía exclude_booking_id ni marca «Actual»', () => {
    const c = create({ booking_id: 0, product_id: 10, date: '2030-01-14', start_time: '08:00', end_time: '09:00' });

    expect(availabilityParams.length).toBeGreaterThan(0);
    expect(availabilityParams.every((p) => !('exclude_booking_id' in p))).toBeTrue();
    expect(c.isCurrentTimeSlot('08:00')).toBeFalse();
  });

  it('no regresión: agendar sin reserva previa tampoco envía exclude_booking_id', () => {
    const c = create(null);
    c.onSelectDate('2030-01-14');
    TestBed.flushEffects();

    expect(availabilityParams.length).toBeGreaterThan(0);
    expect(availabilityParams.every((p) => !('exclude_booking_id' in p))).toBeTrue();
  });
});
