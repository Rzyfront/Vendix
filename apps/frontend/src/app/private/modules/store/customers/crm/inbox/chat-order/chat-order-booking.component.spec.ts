import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';
import { BookingSchedulerModalComponent } from '../../../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ReservationsService } from '../../../../reservations/services/reservations.service';
import { ChatOrderBookingComponent } from './chat-order-booking.component';
import { ChatBookingForm, emptyBooking } from './chat-order-booking.utils';

const SERVICE = {
  id: 10, name: 'Reserva de mesa', product_type: 'service', requires_booking: true,
  booking_mode: 'free_booking', service_duration_minutes: 90, product_variants: [],
};
const OPTIONS = { services: [SERVICE], tables: [{ id: 1, name: 'Mesa 5', zone: 'Salón', capacity: 2 }] };
const slot = (start_time: string) => ({
  date: '2026-12-25', start_time, end_time: start_time, available_providers: [], total_available: 1,
});

describe('ChatOrderBookingComponent (QUI-1516)', () => {
  let fixture: ComponentFixture<ChatOrderBookingComponent>;
  let availability: jasmine.Spy;
  let form: ChatBookingForm;
  let customers: number[];
  let busy: boolean[];

  const all = (id: string) =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      await fixture.whenStable();
    }
  }

  async function open(change: Partial<ChatBookingForm> = {}, options: object = OPTIONS): Promise<void> {
    form = { ...emptyBooking(), product_id: 10, date: '2026-12-25', time: '20:00', people: 4, ...change };
    customers = [];
    busy = [];
    TestBed.configureTestingModule({
      imports: [ChatOrderBookingComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 0, currencyFormatStyle: () => 'dot_comma' },
        },
        { provide: ReservationsService, useValue: { getAvailability: availability } },
      ],
    });
    TestBed.overrideComponent(ChatOrderBookingComponent, {
      remove: { imports: [BookingSchedulerModalComponent] },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ChatOrderBookingComponent);
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('options', options);
    fixture.componentRef.setInput('today', '2026-12-23');
    fixture.componentInstance.formChange.subscribe((next) => {
      form = next;
      fixture.componentRef.setInput('form', next);
    });
    fixture.componentInstance.customerPicked.subscribe((id) => customers.push(id));
    fixture.componentInstance.busyChange.subscribe((value) => busy.push(value));
    await settle();
  }

  beforeEach(() => {
    availability = jasmine.createSpy('getAvailability').and.returnValue(of([slot('19:00'), slot('20:30')]));
  });

  it('shows the free hours of the agenda and one tap corrects the hour', async () => {
    await open();
    expect(availability).toHaveBeenCalledOnceWith(10, '2026-12-25', '2026-12-25', undefined, undefined);
    expect(all('booking-busy')[0].textContent).toContain('no aparece libre');
    expect(busy.at(-1)).toBeTrue();
    all('booking-hour')[1].click();
    await settle();
    expect(form.time).toBe('20:30');
    expect(all('booking-busy').length).toBe(0);
    expect(busy.at(-1)).toBeFalse();
    expect(availability).toHaveBeenCalledTimes(1);
  });

  it('without the free hours the reservation is still filled by hand', async () => {
    availability.and.returnValue(throwError(() => ({ status: 403 })));
    await open();
    expect(all('booking-hour').length).toBe(0);
    expect(all('booking-busy').length).toBe(0);
    expect(all('booking-time').length).toBe(1);
  });

  it('warns about a small table and that it stays reserved from now', async () => {
    await open({ table_id: 1 });
    expect(all('booking-table-notice')[0].textContent).toContain('es para 2 personas');
    expect(all('booking-table-notice')[0].textContent).toContain('desde ya');
  });

  it('the calendar opens with what was read and gives back what was chosen', async () => {
    await open({ note: 'cumpleaños' });
    all('booking-calendar')[0].querySelector('button')!.click();
    await settle();
    const calendar = fixture.debugElement.query(By.css('app-booking-scheduler-modal'));
    expect(calendar.properties['existingBooking']).toEqual(
      jasmine.objectContaining({ date: '2026-12-25', start_time: '20:00', notes: 'cumpleaños' }),
    );
    calendar.triggerEventHandler('scheduled', {
      date: '2026-12-26', start_time: '19:00', end_time: '20:30', provider_id: 3, customer_id: 9,
    });
    await settle();
    expect([form.date, form.time, form.scheduled?.provider_id]).toEqual(['2026-12-26', '19:00', 3]);
    expect(customers).toEqual([9]);
    expect(fixture.debugElement.query(By.css('app-booking-scheduler-modal'))).toBeNull();
  });

  it('a service with stations is only chosen in the calendar', async () => {
    await open({}, { ...OPTIONS, services: [{ ...SERVICE, requires_station: true }] });
    expect(all('booking-date').length).toBe(0);
    expect(all('booking-scheduled')[0].textContent).toContain('el cliente pidió');
    expect(availability).not.toHaveBeenCalled();
  });
});
