import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { Booking } from '../../../interfaces/reservation.interface';
import { CalendarDayViewComponent } from './calendar-day-view.component';

// QUI-971: same layout rule as the week view — a booking starting inside a
// taller same-hour stack is pushed below it instead of covering it.
const DAY = '2026-11-17';

const booking = (id: number, start: string, end: string): Booking =>
  ({
    id,
    status: 'confirmed',
    date: DAY,
    start_time: start,
    end_time: end,
    customer: { first_name: `Cliente ${id}`, last_name: '' },
    provider: { display_name: `Pro ${id}` },
    product: { name: 'Corte' },
  }) as unknown as Booking;

function rect(el: Element | null): DOMRect {
  expect(el).withContext('element should render').not.toBeNull();
  return (el as Element).getBoundingClientRect();
}

describe('CalendarDayViewComponent (QUI-971 stack layout)', () => {
  afterEach(() => document.querySelectorAll('app-calendar-day-view').forEach((n) => n.remove()));

  it('keeps the "+N más" toggle and every row uncovered by a 10:30 booking', () => {
    TestBed.configureTestingModule({
      providers: [{ provide: StoreSettingsFacade, useValue: { pos: () => null } }],
    });
    const fixture = TestBed.createComponent(CalendarDayViewComponent);
    fixture.componentRef.setInput('bookings', [
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00'),
    ]);
    fixture.componentRef.setInput('currentDate', new Date(2026, 10, 17));
    fixture.componentRef.setInput('slotMinutes', 30);
    const el = fixture.nativeElement as HTMLElement;
    el.style.display = 'block';
    el.style.width = '900px';
    document.body.appendChild(el);
    fixture.detectChanges();

    const rows = el.querySelectorAll('.booking-stack .stack-row');
    const more = el.querySelector('.booking-stack .stack-more') as HTMLButtonElement;
    expect(rows.length).toBe(4);
    expect(more.textContent?.trim()).toBe('+1 más');
    const lateTop = rect(el.querySelector('.booking-block')).top;
    expect(lateTop).toBeGreaterThanOrEqual(rect(more).bottom);
    expect(lateTop).toBeGreaterThanOrEqual(rect(rows[3]).bottom);

    more.click();
    fixture.detectChanges();
    const toggle = el.querySelector('.booking-stack .stack-more');
    expect(el.querySelectorAll('.booking-stack .stack-row').length).toBe(5);
    expect(rect(el.querySelector('.booking-block')).top).toBeGreaterThanOrEqual(rect(toggle).bottom);
  });
});
