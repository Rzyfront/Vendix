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
